#!/usr/bin/env python3
"""
Public Telegram channel/group source adapter (`t.me/<slug>/<id>?embed=1`).
Uses Python 3 stdlib only.
"""

from __future__ import annotations

import html as html_lib
import re
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

PHOTO_RE = re.compile(
    r'class="(tgme_widget_message_photo_wrap|tgme_widget_message_video_thumb)[^"]*"[^>]*style="[^"]*background-image:url\([\'\"]?(https://cdn\d*\.telesco\.pe/file/[^\'\")]+)[\'\"]?\)'
)
VIDEO_SRC_RE = re.compile(r'<video[^>]*src="(https://cdn\d*\.telesco\.pe/file/[^"]+)"')
TEXT_DIV_RE = re.compile(r'<div class="tgme_widget_message_text[^"]*"[^>]*>(.*?)</div>', re.S)
DATETIME_RE = re.compile(r'datetime="([^"]+)"')


def html_to_plain_text(raw_html: str) -> str:
    s = re.sub(r"<br\s*/?>", "\n", raw_html)
    s = re.sub(r"</p>|</div>|</li>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = html_lib.unescape(s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def fetch_embed(mid: int, group_slug: str = "JerryapartmentinDANANG", retries: int = 2) -> dict:
    """Fetch public Telegram ?embed=1 page. Returns status ('ok', 'empty', 'error'), date, text, media."""
    url = f"https://t.me/{group_slug}/{mid}?embed=1"
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=10) as r:
                html = r.read().decode("utf-8", errors="ignore")
            m_txt = TEXT_DIV_RE.search(html)
            plain = html_to_plain_text(m_txt.group(1)) if m_txt else ""

            media = []
            seen = set()
            for m in PHOTO_RE.finditer(html):
                u = m.group(2)
                if u not in seen:
                    seen.add(u)
                    media.append({"u": u, "v": "video" in m.group(1)})
            vids = VIDEO_SRC_RE.findall(html)
            vid_idx = 0
            for entry in media:
                if entry["v"] and vid_idx < len(vids):
                    entry["mp4"] = vids[vid_idx]
                    vid_idx += 1

            m_dt = DATETIME_RE.search(html)
            date_str = m_dt.group(1)[:10] if m_dt else ""

            if not plain and not media:
                return {"status": "empty", "id": mid}
            return {"status": "ok", "id": mid, "date": date_str, "text": plain, "media": media}
        except Exception:
            if attempt < retries:
                time.sleep(0.5 * (attempt + 1))
    return {"status": "error", "id": mid}


def fetch_embeds_batch(mids: list[int], group_slug: str = "JerryapartmentinDANANG", max_workers: int = 16) -> dict[int, dict]:
    if not mids:
        return {}
    with ThreadPoolExecutor(max_workers=min(max_workers, len(mids))) as ex:
        results = list(ex.map(lambda mid: fetch_embed(mid, group_slug=group_slug), mids))
    return {r["id"]: r for r in results}


def scan_new_telegram_posts(
    last_scanned_id: int,
    group_slug: str = "JerryapartmentinDANANG",
    consecutive_empty_stop: int = 60,
) -> tuple[list[dict], int]:
    """Scan forward after `last_scanned_id` and return (raw_ok_posts, highest_seen_id)."""
    raw_posts: list[dict] = []
    cur_id = last_scanned_id + 1
    empty_streak = 0
    highest_seen_id = last_scanned_id

    while empty_streak < consecutive_empty_stop:
        batch_ids = list(range(cur_id, cur_id + 12))
        with ThreadPoolExecutor(max_workers=8) as ex:
            batch_res = list(ex.map(lambda mid: fetch_embed(mid, group_slug=group_slug), batch_ids))
        for res in batch_res:
            mid = res["id"]
            if res["status"] == "ok":
                empty_streak = 0
                highest_seen_id = max(highest_seen_id, mid)
                raw_posts.append(res)
            elif res["status"] == "empty":
                empty_streak += 1
        cur_id += 12

    return raw_posts, highest_seen_id
