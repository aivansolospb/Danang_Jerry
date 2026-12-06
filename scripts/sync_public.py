#!/usr/bin/env python3
"""
Multi-source sync orchestrator for Da Nang Rentals CRM.
Supports Telegram (@JerryapartmentinDANANG), Google Sheets CSV, and future adapters,
with optional Groq LLM structured parsing (`GROQ_API_KEY`).

Modes:
  1. Fast incremental sync (new Telegram posts + optional Google Sheets):
     python3 scripts/sync_public.py --fast
  2. Full daily audit (check Telegram deletions/edits/photos + new posts):
     python3 scripts/sync_public.py --full
  3. Upgrade older listings with Groq LLM (e.g. 25 newest regex-parsed items):
     python3 scripts/sync_public.py --reparse-limit 25
  4. Seed from Telegram Desktop export:
     python3 scripts/sync_public.py --seed-export "ChatExport_2026-12-05 (1)/result.json"
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from listing_parser import (  # noqa: E402
    GROUP_SLUG,
    build_listing_record,
    build_listings_batch_from_sources,
    deduplicate_listings,
    is_listing_text,
    norm_street,
)
from sources.google_sheets import fetch_google_sheet_items  # noqa: E402
from sources.telegram_group import fetch_embeds_batch, scan_new_telegram_posts  # noqa: E402

ROOT_DIR = os.path.dirname(SCRIPT_DIR)
DATA_DIR = os.path.join(ROOT_DIR, "data")
LISTINGS_PATH = os.path.join(DATA_DIR, "listings.json")
GEOCACHE_PATH = os.path.join(DATA_DIR, "geocode_cache.json")
STATE_PATH = os.path.join(DATA_DIR, "sync_state.json")

FULL_AUDIT_INTERVAL_SEC = 23 * 3600


def load_json(path: str, default):
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    return default


def save_json(path: str, payload) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)


def flatten_tg_text(t) -> str:
    if isinstance(t, str):
        return t
    if isinstance(t, list):
        return "".join(p if isinstance(p, str) else p.get("text", "") for p in t)
    return ""


def _parse_iso_ts(val: str | None) -> float:
    if not val:
        return 0.0
    try:
        return datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def worker_fetch_listings(worker_url: str, sync_secret: str) -> list[dict] | None:
    url = worker_url.rstrip("/") + "/internal/listings"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "DanangMapSync/1.0",
            "X-Sync-Secret": sync_secret,
        },
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        data = json.loads(r.read().decode("utf-8"))
        return data.get("listings")


def worker_push_listings(worker_url: str, sync_secret: str, listings: list[dict]) -> None:
    url = worker_url.rstrip("/") + "/internal/listings"
    body = json.dumps({"listings": listings}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "User-Agent": "DanangMapSync/1.0",
            "Content-Type": "application/json",
            "X-Sync-Secret": sync_secret,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            res = json.loads(r.read().decode("utf-8"))
            print(f"Pushed {res.get('count', len(listings))} listings to Cloudflare Worker KV.")
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="ignore")
        raise SystemExit(f"Worker push failed: HTTP {e.code} -> {err_body}")


def worker_push_sync_report(worker_url: str, sync_secret: str, report: dict) -> None:
    if not worker_url or not sync_secret:
        return
    try:
        req = urllib.request.Request(
            f"{worker_url.rstrip('/')}/internal/sync-log",
            data=json.dumps(report).encode("utf-8"),
            method="POST",
            headers={
                "X-Sync-Secret": sync_secret,
                "Content-Type": "application/json",
                "User-Agent": "DanangMapSync/1.0",
            },
        )
        with urllib.request.urlopen(req, timeout=15) as r:
            r.read()
    except Exception as exc:
        print(f"Sync log report skipped ({exc})")


def seed_from_export(export_path: str, use_llm: bool = False) -> None:
    export_data = load_json(export_path, {})
    existing = {x["id"]: x for x in load_json(LISTINGS_PATH, [])}
    geocache = load_json(GEOCACHE_PATH, {"maps": {}, "streets": {}})

    for x in existing.values():
        if x.get("lat") and x.get("lng") and (x["lat"], x["lng"]) != (16.054, 108.238):
            mk = (x.get("maps") or "").split("?")[0]
            if mk:
                geocache.setdefault("maps", {})[mk] = [x["lat"], x["lng"]]
            st = norm_street(x.get("location", ""))
            if st and len(st) > 3:
                geocache.setdefault("streets", {}).setdefault(st, [x["lat"], x["lng"]])

    candidates = []
    max_msg_id = 0
    for msg in export_data.get("messages", []):
        mid = msg.get("id", 0)
        max_msg_id = max(max_msg_id, mid)
        txt = flatten_tg_text(msg.get("text")).strip()
        if not is_listing_text(txt):
            continue
        candidates.append((mid, str(msg.get("date", ""))[:10], txt))

    print(f"Export text candidates: {len(candidates)}, max_msg_id: {max_msg_id}")

    records = []
    for mid, date_str, txt in candidates:
        prev = existing.get(mid)
        rec = build_listing_record(
            mid,
            date_str,
            txt,
            prev.get("media", []) if prev else [],
            geocache,
            prev=prev,
            use_llm=use_llm,
        )
        if rec:
            records.append(rec)

    deduped = deduplicate_listings(records)
    print(f"Deduplicated: {len(records)} -> {len(deduped)} unique listings")

    embeds = fetch_embeds_batch([r["id"] for r in deduped], group_slug=GROUP_SLUG)
    refreshed = 0
    for rec in deduped:
        emb = embeds.get(rec["id"])
        if emb and emb["status"] == "ok" and emb.get("media"):
            rec["media"] = emb["media"]
            refreshed += 1

    save_json(LISTINGS_PATH, deduped)
    save_json(GEOCACHE_PATH, geocache)
    save_json(STATE_PATH, {
        "last_scanned_id": max_msg_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })
    print(f"Saved {len(deduped)} unique listings ({refreshed} refreshed embeds) to {LISTINGS_PATH}")


def _is_telegram_item(item: dict) -> bool:
    uid = str(item.get("uid") or "")
    return uid.startswith("j_") or not uid


def _sync_google_sheets(
    sheets_url: str,
    existing_gs: list[dict],
    geocache: dict,
    use_llm: bool,
) -> tuple[list[dict], bool]:
    """Fetch & parse Google Sheets rows, preserving manual edits on unchanged rows."""
    try:
        raw_rows = fetch_google_sheet_items(sheets_url)
    except Exception as exc:
        print(f"Google Sheets sync skipped ({exc}); keeping existing {len(existing_gs)} sheet rows.")
        return existing_gs, False

    prev_by_uid = {str(x.get("uid")): x for x in existing_gs}
    next_gs: list[dict] = []
    to_parse: list[dict] = []
    changed = False

    for raw in raw_rows:
        uid = str(raw["uid"])
        prev = prev_by_uid.get(uid)
        if prev and prev.get("text") == raw.get("text") and prev.get("media") == raw.get("media"):
            next_gs.append(prev)
        else:
            to_parse.append(raw)

    if to_parse:
        parsed_rows = build_listings_batch_from_sources(
            to_parse,
            geocache=geocache,
            prev_by_uid=prev_by_uid,
            use_llm=use_llm,
            batch_size=10,
        )
        next_gs.extend(parsed_rows)
        changed = True

    if len(next_gs) != len(existing_gs) or {x.get("uid") for x in next_gs} != set(prev_by_uid.keys()):
        changed = True

    print(f"Google Sheets: {len(raw_rows)} rows -> {len(next_gs)} active (changed={changed}).")
    return next_gs, changed


def incremental_sync(
    worker_url: str = "",
    sync_secret: str = "",
    force_full: bool = False,
    force_fast: bool = False,
    use_llm: bool = True,
    reparse_limit: int = 0,
    sheets_url: str = "",
) -> None:
    listings = None
    if worker_url and sync_secret:
        try:
            listings = worker_fetch_listings(worker_url, sync_secret)
            print(f"Fetched {len(listings or [])} listings from Cloudflare Worker KV.")
        except Exception as exc:
            print(f"Worker fetch skipped ({exc}); using local listings.json if present.")
    if listings is None:
        listings = load_json(LISTINGS_PATH, [])

    geocache = load_json(GEOCACHE_PATH, {"maps": {}, "streets": {}})
    sync_state = load_json(STATE_PATH, {})

    tg_items = [x for x in listings if _is_telegram_item(x)]
    gs_items = [x for x in listings if str(x.get("uid") or "").startswith("gs_")]
    other_items = [x for x in listings if not _is_telegram_item(x) and not str(x.get("uid") or "").startswith("gs_")]

    last_scanned_id = sync_state.get("last_scanned_id") or max((x.get("id", 0) for x in tg_items), default=0)
    last_full_audit_ts = _parse_iso_ts(sync_state.get("last_full_audit_at"))
    now_ts = datetime.now(timezone.utc).timestamp()

    if force_full:
        do_full_audit = True
    elif force_fast:
        do_full_audit = False
    else:
        do_full_audit = (now_ts - last_full_audit_ts) >= FULL_AUDIT_INTERVAL_SEC

    print(
        f"Starting {'full' if do_full_audit else 'fast'} sync: "
        f"tg={len(tg_items)}, sheets={len(gs_items)}, last_scanned_id={last_scanned_id}, llm={use_llm}"
    )

    kept_tg: list[dict] = []
    removed = 0
    error_count = 0
    changed_existing = False

    # 1. Telegram existing posts audit (only on daily full audit)
    if do_full_audit and tg_items:
        existing_embeds = fetch_embeds_batch([x["id"] for x in tg_items], group_slug=GROUP_SLUG)
        empty_count = sum(1 for e in existing_embeds.values() if e["status"] == "empty")
        error_count = sum(1 for e in existing_embeds.values() if e["status"] == "error")
        allow_delete = (empty_count / len(tg_items)) < 0.30
        if not allow_delete and empty_count > 0:
            print(f"WARNING: {empty_count}/{len(tg_items)} returned empty; skipping deletion safeguard.")

        for item in tg_items:
            emb = existing_embeds.get(item["id"])
            if not emb or emb["status"] == "error":
                kept_tg.append(item)
                continue
            if emb["status"] == "empty":
                if allow_delete:
                    removed += 1
                    continue
                kept_tg.append(item)
                continue

            txt = emb["text"] or item.get("text", "")
            media = emb["media"] if emb.get("media") else item.get("media", [])
            if media != item.get("media", []):
                changed_existing = True
            if emb["text"] and emb["text"] != item.get("text"):
                updated = build_listing_record(
                    item["id"],
                    emb["date"] or item["date"],
                    txt,
                    media,
                    geocache,
                    prev=item,
                    use_llm=use_llm,
                )
                if updated:
                    kept_tg.append(updated)
                else:
                    removed += 1
                changed_existing = True
            else:
                item["media"] = media
                kept_tg.append(item)
    else:
        kept_tg = list(tg_items)

    # 2. Scan forward for new Telegram posts after last_scanned_id (batched through Groq)
    raw_new_tg, highest_seen_id = scan_new_telegram_posts(last_scanned_id, group_slug=GROUP_SLUG)
    existing_tg_uids = {str(x.get("uid")) for x in kept_tg}
    raw_new_sources = []
    for res in raw_new_tg:
        txt = res.get("text", "")
        if not is_listing_text(txt):
            continue
        mid = res["id"]
        uid = f"j_{mid}"
        if uid in existing_tg_uids:
            continue
        tg_url = f"https://t.me/{GROUP_SLUG}/{mid}"
        raw_new_sources.append({
            "uid": uid,
            "id": mid,
            "source": f"@{GROUP_SLUG}",
            "source_url": tg_url,
            "date": res["date"] or datetime.now(timezone.utc).strftime("%Y-%m-%d"),
            "text": txt,
            "media": res.get("media", []),
        })
    new_items = build_listings_batch_from_sources(
        raw_new_sources,
        geocache=geocache,
        use_llm=use_llm,
        batch_size=10,
    )

    # 3. Optional incremental Groq backfill (--reparse-limit N) for older regex-parsed records
    reparsed = 0
    if use_llm and reparse_limit > 0:
        kept_tg.sort(key=lambda x: (x.get("date", ""), x.get("id", 0)), reverse=True)
        candidates = [it for it in kept_tg if it.get("parsed_by") != "groq" and it.get("text")][:reparse_limit]
        if candidates:
            raw_cands = [
                {
                    "uid": it.get("uid") or f"j_{it['id']}",
                    "id": it["id"],
                    "source": it.get("source") or f"@{GROUP_SLUG}",
                    "source_url": it.get("tg_url") or f"https://t.me/{GROUP_SLUG}/{it['id']}",
                    "date": it.get("date", ""),
                    "text": it["text"],
                    "media": it.get("media", []),
                }
                for it in candidates
            ]
            prev_map = {str(it.get("uid") or f"j_{it['id']}"): it for it in candidates}
            up_list = build_listings_batch_from_sources(
                raw_cands,
                geocache=geocache,
                prev_by_uid=prev_map,
                use_llm=True,
                batch_size=10,
            )
            up_by_uid = {u["uid"]: u for u in up_list}
            cand_uids = set(prev_map.keys())
            new_kept = []
            for item in kept_tg:
                u_key = str(item.get("uid") or f"j_{item['id']}")
                if u_key in cand_uids:
                    if u_key in up_by_uid:
                        new_kept.append(up_by_uid[u_key])
                        reparsed += 1
                    else:
                        removed += 1
                    changed_existing = True
                else:
                    new_kept.append(item)
            kept_tg = new_kept
            print(f"Reparsed {reparsed} older listings with Groq LLM.")

    # 4. Optional Google Sheets sync
    sheets_changed = False
    if sheets_url:
        gs_items, sheets_changed = _sync_google_sheets(sheets_url, gs_items, geocache, use_llm=use_llm)

    has_listing_changes = bool(new_items) or removed > 0 or changed_existing or sheets_changed
    has_cursor_advance = highest_seen_id > last_scanned_id

    if not has_listing_changes and not has_cursor_advance and not do_full_audit:
        print(f"No new posts (last_scanned_id={last_scanned_id}). Skipped KV push & state write.")
        worker_push_sync_report(worker_url, sync_secret, {
            "ts": datetime.now(timezone.utc).isoformat(),
            "mode": "fast",
            "added": 0,
            "removed": 0,
            "changed": False,
            "sheets_changed": False,
            "total": len(listings),
            "last_scanned_id": last_scanned_id,
            "llm_enabled": use_llm and bool(os.environ.get("GROQ_API_KEY", "").strip()),
            "errors": error_count,
        })
        return

    all_sources = [*new_items, *kept_tg, *gs_items, *other_items]
    combined = deduplicate_listings(all_sources) if has_listing_changes else listings

    if has_listing_changes:
        if worker_url and sync_secret:
            worker_push_listings(worker_url, sync_secret, combined)
        else:
            save_json(LISTINGS_PATH, combined)
        save_json(GEOCACHE_PATH, geocache)
    elif not (worker_url and sync_secret):
        save_json(GEOCACHE_PATH, geocache)

    now_iso = datetime.now(timezone.utc).isoformat()
    next_state = {
        "last_scanned_id": highest_seen_id,
        "updated_at": now_iso if (has_listing_changes or has_cursor_advance) else sync_state.get("updated_at", now_iso),
        "last_full_audit_at": now_iso if do_full_audit else sync_state.get("last_full_audit_at", ""),
    }
    save_json(STATE_PATH, next_state)
    worker_push_sync_report(worker_url, sync_secret, {
        "ts": now_iso,
        "mode": "full" if do_full_audit else "fast",
        "added": len(new_items),
        "removed": removed,
        "changed": changed_existing,
        "sheets_changed": sheets_changed,
        "total": len(combined),
        "last_scanned_id": highest_seen_id,
        "llm_enabled": use_llm and bool(os.environ.get("GROQ_API_KEY", "").strip()),
        "errors": error_count,
    })
    print(
        f"Sync complete ({'full' if do_full_audit else 'fast'}): "
        f"+{len(new_items)} new, -{removed} deleted, changed={changed_existing}, "
        f"sheets_changed={sheets_changed} -> {len(combined)} unique listings "
        f"(last_scanned_id={highest_seen_id}, errors={error_count})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Multi-source Da Nang rental listings sync & Groq parser")
    parser.add_argument("--seed-export", help="Path to Telegram Desktop result.json export to seed database")
    parser.add_argument("--worker-url", default=os.environ.get("SYNC_WORKER_URL", ""), help="Cloudflare Worker base URL")
    parser.add_argument("--push-only", action="store_true", help="Upload local data/listings.json directly to Worker KV")
    parser.add_argument("--full", action="store_true", help="Force full audit of existing Telegram listings")
    parser.add_argument("--fast", action="store_true", help="Only scan new posts after last_scanned_id")
    parser.add_argument("--no-llm", action="store_true", help="Disable Groq LLM parsing (use regex only)")
    parser.add_argument("--reparse-limit", type=int, default=0, help="Upgrade N older regex-parsed listings with Groq LLM")
    parser.add_argument(
        "--sheets-url",
        default=os.environ.get("GOOGLE_SHEETS_CSV_URL", ""),
        help="Optional Google Sheets CSV or share URL to sync alongside Telegram",
    )
    args = parser.parse_args()

    sync_secret = os.environ.get("SYNC_SECRET", "")

    if args.push_only:
        if not args.worker_url or not sync_secret:
            raise SystemExit("Error: --worker-url (or SYNC_WORKER_URL) and SYNC_SECRET are required for --push-only")
        local = load_json(LISTINGS_PATH, [])
        worker_push_listings(args.worker_url, sync_secret, local)
        return

    if args.seed_export:
        seed_from_export(args.seed_export, use_llm=not args.no_llm)
    else:
        incremental_sync(
            worker_url=args.worker_url,
            sync_secret=sync_secret,
            force_full=args.full,
            force_fast=args.fast,
            use_llm=not args.no_llm,
            reparse_limit=args.reparse_limit,
            sheets_url=args.sheets_url,
        )


if __name__ == "__main__":
    main()
