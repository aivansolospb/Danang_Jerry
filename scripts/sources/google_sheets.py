#!/usr/bin/env python3
"""
Google Sheets CSV source adapter for Da Nang Rentals CRM.

Works with zero external dependencies using any Google Sheet shared via:
  - "File -> Share -> Publish to web -> CSV", OR
  - Standard Google Sheets URL ("Anyone with the link can view"):
    automatically converts `/edit#gid=...` to `/export?format=csv&gid=...`.

Each row emits a RawSourceItem dict ready for `listing_parser.build_listing_from_source()`.
"""

from __future__ import annotations

import csv
import hashlib
import io
import re
import urllib.parse
import urllib.request
from datetime import datetime, timezone

COLUMN_ALIASES = {
    "id": {"id", "uid", "row_id", "code", "stt", "#"},
    "location": {"location", "address", "street", "building", "адрес", "локация", "улица", "жк", "địa chỉ", "tòa nhà"},
    "district": {"district", "area_name", "район", "quận", "khu vực"},
    "room_type": {"type", "room_type", "rooms", "тип", "комнаты", "спальни", "loại", "phòng"},
    "price": {"price", "rent", "price_vnd", "price_m", "цена", "стоимость", "giá", "giá thuê"},
    "min_term": {"term", "min_term", "lease", "lease_term", "срок", "мин. срок", "hợp đồng", "thời hạn"},
    "area_m2": {"area", "area_m2", "sqm", "m2", "площадь", "diện tích"},
    "contact": {"phone", "contact", "tel", "zalo", "телефон", "контакт", "sđt", "đt", "liên hệ"},
    "maps": {"maps", "map", "google_maps", "maps_url", "pin", "карта", "ссылка", "bản đồ"},
    "status": {"status", "availability", "статус", "trạng thái"},
    "available_until": {"available_until", "free_until", "свободно до", "trống đến"},
    "rented_until": {"rented_until", "occupied_until", "сдано до", "занято до", "thuê đến"},
    "photos": {"photo", "photos", "image", "images", "media", "фото", "ảnh", "hình ảnh"},
    "link": {"link", "url", "tg", "tg_url", "post", "пост", "nguồn"},
    "date": {"date", "posted", "created_at", "дата", "ngày"},
    "description": {"description", "desc", "text", "notes", "note", "comment", "описание", "текст", "заметка", "mô tả", "ghi chú"},
}


def normalize_sheets_csv_url(url: str) -> str:
    url = (url or "").strip()
    if not url:
        return ""
    if "output=csv" in url or "format=csv" in url:
        return url
    m = re.search(r"docs\.google\.com/spreadsheets/d/([a-zA-Z0-9_-]+)", url)
    if m:
        sheet_id = m.group(1)
        mg = re.search(r"gid=(\d+)", url)
        gid = mg.group(1) if mg else "0"
        return f"https://docs.google.com/spreadsheets/d/{sheet_id}/export?format=csv&gid={gid}"
    return url


def _map_header(col: str) -> str | None:
    norm = re.sub(r"\s+", " ", (col or "").strip().lower())
    for canonical, aliases in COLUMN_ALIASES.items():
        if norm in aliases:
            return canonical
    return None


def _parse_sheet_price_vnd(val: str) -> int | None:
    if not val:
        return None
    s = str(val).strip().lower()
    m_full = re.search(r"(\d{1,2})[.,](\d{3})[.,](\d{3})", s)
    if m_full:
        return int(m_full.group(1) + m_full.group(2) + m_full.group(3))
    m_num = re.search(r"(\d+(?:[.,]\d+)?)", s)
    if not m_num:
        return None
    n = float(m_num.group(1).replace(",", "."))
    if n < 200:  # likely millions (e.g. 8.5 -> 8,500,000)
        return int(round(n * 1_000_000))
    return int(round(n))


def _parse_sheet_status(val: str) -> str | None:
    if not val:
        return None
    low = str(val).strip().lower()
    if any(k in low for k in ("rented", "occupied", "taken", "сдан", "занят", "đã thuê")):
        return "rented"
    if any(k in low for k in ("until", "до ", "đến")):
        return "available_until"
    if any(k in low for k in ("avail", "free", "open", "свобод", "trống")):
        return "available"
    return None


def parse_google_sheet_csv(csv_text: str, source_name: str = "Google Sheets") -> list[dict]:
    reader = csv.DictReader(io.StringIO(csv_text))
    if not reader.fieldnames:
        return []

    col_map = {orig: _map_header(orig) for orig in reader.fieldnames}
    today_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    items: list[dict] = []

    for row_idx, row in enumerate(reader, start=2):
        mapped: dict[str, str] = {}
        extra_parts: list[str] = []
        for orig, val in row.items():
            v = str(val or "").strip()
            if not v:
                continue
            canon = col_map.get(orig)
            if canon:
                mapped[canon] = f"{mapped[canon]}\n{v}" if canon in mapped else v
            else:
                extra_parts.append(f"{orig}: {v}")

        if not mapped and not extra_parts:
            continue
        if not (mapped.get("location") or mapped.get("description") or mapped.get("maps") or mapped.get("price")):
            continue

        raw_id = mapped.get("id") or f"{mapped.get('location', '')}|{mapped.get('price', '')}|{row_idx}"
        digest = hashlib.sha1(raw_id.encode("utf-8")).hexdigest()[:10]
        uid = f"gs_{digest}"
        num_id = int(digest[:7], 16)

        # Assemble clean descriptive text so Groq + Regex can parse any unstructured cells
        text_lines = []
        for key, label in (
            ("room_type", "Type"),
            ("location", "Location"),
            ("district", "District"),
            ("price", "Price"),
            ("area_m2", "Area"),
            ("min_term", "Lease Term"),
            ("maps", "Maps"),
            ("contact", "Contact"),
            ("status", "Status"),
            ("description", "Details"),
        ):
            if mapped.get(key):
                text_lines.append(f"{label}: {mapped[key]}")
        text_lines.extend(extra_parts)
        combined_text = "\n".join(text_lines).strip()

        media = []
        if mapped.get("photos"):
            for u in re.findall(r"https?://[^\s,;]+", mapped["photos"]):
                media.append({"u": u, "v": False})

        hints: dict = {}
        if mapped.get("location"):
            hints["location"] = mapped["location"]
        if mapped.get("district"):
            hints["district"] = mapped["district"]
        if mapped.get("room_type"):
            hints["room_type"] = mapped["room_type"]
        if mapped.get("maps"):
            hints["maps"] = mapped["maps"]
        if mapped.get("contact"):
            hints["contact"] = mapped["contact"]
        pv = _parse_sheet_price_vnd(mapped.get("price", ""))
        if pv:
            hints["price_vnd"] = pv
        st = _parse_sheet_status(mapped.get("status", ""))
        if st:
            hints["status"] = st
        if mapped.get("available_until"):
            hints["available_until"] = mapped["available_until"][:10]
        if mapped.get("rented_until"):
            hints["rented_until"] = mapped["rented_until"][:10]

        items.append({
            "uid": uid,
            "id": num_id,
            "source": source_name,
            "source_url": mapped.get("link") or mapped.get("maps") or "",
            "date": (mapped.get("date") or today_iso)[:10],
            "text": combined_text,
            "media": media,
            "hints": hints,
        })

    return items


def fetch_google_sheet_items(sheet_url: str, source_name: str = "Google Sheets") -> list[dict]:
    csv_url = normalize_sheets_csv_url(sheet_url)
    if not csv_url:
        return []
    req = urllib.request.Request(csv_url, headers={"User-Agent": "DanangMapSync/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        csv_text = resp.read().decode("utf-8", errors="replace")
    return parse_google_sheet_csv(csv_text, source_name=source_name)
