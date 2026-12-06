#!/usr/bin/env python3
"""
Public Telegram group sync & parser for Da Nang Rentals CRM (@JerryapartmentinDANANG).
Uses zero external dependencies (Python 3 stdlib only).

Modes:
  1. Seed from a Telegram Desktop export:
     python3 scripts/sync_public.py --seed-export "ChatExport_2026-12-05 (1)/result.json"
  2. Incremental public sync (check deletions, refresh media, fetch new posts):
     python3 scripts/sync_public.py
"""

from __future__ import annotations

import argparse
import html as html_lib
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
LISTINGS_PATH = os.path.join(DATA_DIR, "listings.json")
GEOCACHE_PATH = os.path.join(DATA_DIR, "geocode_cache.json")
STATE_PATH = os.path.join(DATA_DIR, "sync_state.json")

GROUP_SLUG = "JerryapartmentinDANANG"
CONSECUTIVE_EMPTY_STOP = 60
MAX_WORKERS = 16

PHONE_RE = re.compile(r"(?<![\d])((?:\+?84\s?|0)(?:[35789]|236)(?:[\s.\-]*\d){7,8})(?!\d)")
PHOTO_RE = re.compile(
    r'class="(tgme_widget_message_photo_wrap|tgme_widget_message_video_thumb)[^"]*"[^>]*style="[^"]*background-image:url\([\'\"]?(https://cdn\d*\.telesco\.pe/file/[^\'\")]+)[\'\"]?\)'
)
VIDEO_SRC_RE = re.compile(r'<video[^>]*src="(https://cdn\d*\.telesco\.pe/file/[^"]+)"')
TEXT_DIV_RE = re.compile(r'<div class="tgme_widget_message_text[^"]*"[^>]*>(.*?)</div>', re.S)
DATETIME_RE = re.compile(r'datetime="([^"]+)"')

DISTRICT_COORDS = {
    "Mỹ An / An Thượng": (16.0498, 108.2442),
    "Ngũ Hành Sơn": (16.0320, 108.2485),
    "Sơn Trà": (16.0715, 108.2375),
    "Hải Châu": (16.0595, 108.2155),
    "Hòa Xuân": (16.0095, 108.2215),
    "FPT City": (15.9755, 108.2575),
    "Thanh Khê": (16.0655, 108.1885),
    "Cẩm Lệ": (16.0175, 108.1985),
    "Liên Chiểu": (16.0745, 108.1535),
}

DISTRICT_PATTERNS = [
    ("Mỹ An / An Thượng", re.compile(r"\b(m[yỹ]\s*an|an\s*th[uư][oợ]ng|an\s*thuong|my\s*an)\b", re.I)),
    ("Ngũ Hành Sơn", re.compile(r"\b(ng[uũ]\s*h[aà]nh\s*s[oơ]n|ngu\s*hanh\s*son|khue\s*my|khu[eê]\s*m[yỹ]|hoa\s*quy|h[oò]a\s*qu[yý]|nhs)\b", re.I)),
    ("Sơn Trà", re.compile(r"\b(s[oơ]n\s*tr[aà]|son\s*tra|an\s*h[aả]i|an\s*m[yỹ]|m[aâ]n\s*th[aá]i|n[aạ]i\s*hi[eê]n|ph[uư][oớ]c\s*m[yỹ])\b", re.I)),
    ("Hải Châu", re.compile(r"\b(h[aả]i\s*ch[aâ]u|hai\s*chau|hia\s*chau|th[aạ]ch\s*thang|h[oò]a\s*c[uư][oờ]ng|hoa\s*cuong|thu[aậ]n\s*ph[uư][oớ]c)\b", re.I)),
    ("Hòa Xuân", re.compile(r"\b(h[oò]a\s*xu[aâ]n|hoa\s*xuan|nam\s*h[oò]a\s*xu[aâ]n)\b", re.I)),
    ("FPT City", re.compile(r"\b(fpt\s*city|fpt)\b", re.I)),
    ("Thanh Khê", re.compile(r"\b(thanh\s*kh[eê]|thanh\s*khe)\b", re.I)),
    ("Cẩm Lệ", re.compile(r"\b(c[aẩ]m\s*l[eệ]|cam\s*le)\b", re.I)),
    ("Liên Chiểu", re.compile(r"\b(li[eê]n\s*chi[eể]u|lien\s*chieu|h[oò]a\s*kh[aá]nh|hoa\s*khanh)\b", re.I)),
]

FEATURE_RULES = [
    ("pool", re.compile(r"\b(pool|swimming\s*pool|hồ bơi|bể bơi|бассейн)\b", re.I)),
    ("gym", re.compile(r"\b(gym|fitness|phòng tập|спортзал|тренажер\w*)\b", re.I)),
    ("bbq", re.compile(r"\b(bbq|barbecue|nướng|барбекю)\b", re.I)),
    ("balcony", re.compile(r"\b(balcony|ban công|балкон)\b", re.I)),
    ("bathtub", re.compile(r"\b(bathtub|bath\s*tub|bồn tắm|ванна)\b", re.I)),
    ("washer", re.compile(r"\b(washing\s*machine|washer|máy giặt|стиральн\w*)\b", re.I)),
    ("dryer", re.compile(r"\b(dryer|máy sấy|сушил\w*)\b", re.I)),
    ("elevator", re.compile(r"\b(elevator|lift|thang máy|лифт)\b", re.I)),
    ("cleaning", re.compile(r"(clean(?:ing)?\s*(?:service|included)|housekeeping|dọn\s*phòng|уборк\w*)", re.I)),
    ("sea_view", re.compile(r"(sea\s*view|ocean\s*view|beach\s*view|view\s*biển|вид\s*на\s*море)", re.I)),
    ("river_view", re.compile(r"(river\s*view|view\s*sông|вид\s*на\s*реку)", re.I)),
    ("rooftop", re.compile(r"\b(rooftop|terrace|sân thượng|терраса)\b", re.I)),
    ("workspace", re.compile(r"\b(workspace|co-?working|work\s*space|рабоч\w*\s*(?:зона|стол))\b", re.I)),
    ("parking", re.compile(r"\b(parking|garage|bãi\s*đậu|парковк\w*|гараж)\b", re.I)),
    ("sauna", re.compile(r"\b(sauna|steam|xông hơi|сауна)\b", re.I)),
]
PET_YES_RE = re.compile(r"(pet[\s\-]*friendly|pets?\s*(?:are\s*)?(?:ok|allowed|welcome)|allow\s*pet|cho\s*thú\s*cưng|можно\s*с\s*(?:животн|питомц))", re.I)
NO_PET_RE = re.compile(r"(no\s*pets?|not\s*allow\s*pet|không\s*thú\s*cưng|без\s*животн)", re.I)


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


def html_to_plain_text(raw_html: str) -> str:
    s = re.sub(r"<br\s*/?>", "\n", raw_html)
    s = re.sub(r"</p>|</div>|</li>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = html_lib.unescape(s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def is_listing_text(txt: str) -> bool:
    return bool(
        txt
        and re.search(
            r"(rent|price|room\s*type|type:|location:|address:|maps\.app\.goo\.gl|\bvnd\b|\bmilion\b|\bmillion\b|\d+\s*m\b)",
            txt,
            re.I,
        )
    )


def strip_accents(s: str) -> str:
    s = (s or "").replace("đ", "d").replace("Đ", "D")
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


def norm_address_key(loc: str) -> str:
    s = strip_accents((loc or "").split(",")[0].split("–")[0].split("-")[0]).strip().lower()
    s = re.sub(r"\b(street|st|road|rd|lane|alley|duong|khu|ward|district|da nang|vietnam)\b", "", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_street(loc: str) -> str:
    s = norm_address_key(loc)
    # Strip leading house number (e.g. "16 my da dong 12" -> "my da dong 12")
    s_no_num = re.sub(r"^\d+[a-z]?(?:/\d+)?\s+", "", s).strip()
    return s_no_num or s


def detect_district(loc: str, text: str) -> str:
    hay = f"{loc or ''} {text or ''}"
    for name, pat in DISTRICT_PATTERNS:
        if pat.search(hay):
            return name
    return ""


def parse_room_type(txt: str) -> str:
    m_type = re.search(r"(?:Room\s*Type|Type)\s*:\s*([^\n]+)", txt, re.I)
    m_rooms = re.search(r"Rooms\s*:\s*([^\n]+)", txt, re.I)
    parts = [p for p in [m_type.group(1) if m_type else "", m_rooms.group(1) if m_rooms else "", txt[:200]] if p]
    low = " ".join(parts).lower()
    if "penthouse" in low:
        return "Penthouse"
    if "duplex" in low:
        return "Duplex"
    if re.search(r"\b(house|villa|nhà|biệt thự)\b", low):
        return "House/Villa"
    if re.search(r"\b3\s*(?:br|bed|bedroom|pn)\b", low):
        return "3BR"
    if re.search(r"\b2\s*(?:br|bed|bedroom|pn)\b", low):
        return "2BR"
    if re.search(r"\b1\s*(?:br|bed|bedroom|pn)\b", low):
        return "1BR"
    if "studio" in low:
        return "Studio"
    return "Other"


def parse_price(txt: str) -> tuple[int, float, float]:
    m_line = re.search(r"(?:Rent|Rental\s*Price|Price)\s*:\s*([^\n]+)", txt, re.I)
    seg = m_line.group(1) if m_line else txt
    nums_full = re.findall(r"(\d{1,2})[.,](\d{3})[.,](\d{3})", seg)
    if nums_full:
        vals = [int(a + b + c) for a, b, c in nums_full]
        p_min, p_max = min(vals), max(vals)
        return p_min, round(p_min / 1e6, 2), round(p_max / 1e6, 2)
    nums_m = re.findall(r"(\d+(?:[.,]\d+)?)\s*(?:m\b|mil|milion|million|tr|triệu)", seg, re.I)
    if nums_m:
        vals = [float(v.replace(",", ".")) for v in nums_m]
        p_min, p_max = min(vals), max(vals)
        return int(round(p_min * 1e6)), round(p_min, 2), round(p_max, 2)
    return 0, 0.0, 0.0


def parse_min_term(txt: str) -> int | None:
    m = re.search(r"(?:Lease\s*Term|Lease|Contract)\s*:\s*([^\n]+)", txt, re.I)
    seg = m.group(1) if m else txt
    m_num = re.search(r"\b(1|2|3|6|12)\s*(?:-|–|to)?\s*(?:\d+\s*)?(?:month|months|mo|tháng)\b", seg, re.I)
    if m_num:
        return int(m_num.group(1))
    if re.search(r"\b1\s*year\b", seg, re.I):
        return 12
    return None


def parse_area(txt: str) -> int | None:
    m = re.search(r"(\d{2,3})\s*(?:m2|m²|sqm)\b", txt, re.I)
    return int(m.group(1)) if m else None


def parse_location(txt: str) -> str:
    m = re.search(r"(?:Location|Address)\s*:\s*([^\n]+)", txt, re.I)
    if m:
        return m.group(1).strip()
    m_pin = re.search(r"📍\s*([^\n]+)", txt)
    if m_pin and "maps.app" not in m_pin.group(1):
        return m_pin.group(1).strip()
    m_bldg = re.search(r"(?:Building)\s*:\s*([^\n]+)", txt, re.I)
    if m_bldg:
        return m_bldg.group(1).strip()
    m_dist = re.search(r"District\s*:\s*([^\n]+)", txt, re.I)
    if m_dist:
        return m_dist.group(1).strip()
    return "Da Nang"


def extract_features(txt: str) -> list[str]:
    feats = [key for key, pat in FEATURE_RULES if pat.search(txt)]
    if PET_YES_RE.search(txt) and not NO_PET_RE.search(txt):
        feats.append("pet_friendly")
    return feats


def norm_text_core(t: str) -> str:
    lines = [ln for ln in (t or "").splitlines() if not re.match(r"^\s*availability\s*:", ln, re.I)]
    joined = re.sub(r"https?://\S+", "", "\n".join(lines))
    return re.sub(r"[\s\W_]+", " ", joined.lower()).strip()


def fetch_embed(mid: int, retries: int = 2) -> dict:
    """Fetch public Telegram ?embed=1 page. Returns status ('ok', 'empty', 'error'), date, text, media."""
    url = f"https://t.me/{GROUP_SLUG}/{mid}?embed=1"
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


def dist_meters(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 107000)


def validate_coords_for_district(coords: tuple[float, float], district: str) -> bool:
    if not coords:
        return False
    lat, lng = coords
    if not (15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35):
        return False
    if district and district in DISTRICT_COORDS:
        limit = 6500 if district in ("Ngũ Hành Sơn", "Hòa Xuân", "Liên Chiểu", "Cẩm Lệ") else 5000
        if dist_meters(coords, DISTRICT_COORDS[district]) > limit:
            return False
    return True


def nominatim_geocode(query: str, district: str = "") -> tuple[float, float] | None:
    q_full = f"{query}, {district}, Da Nang, Vietnam" if district else f"{query}, Da Nang, Vietnam"
    url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode({
        "q": q_full,
        "format": "json",
        "limit": 1,
        "viewbox": "108.10,15.85,108.35,16.15",
        "bounded": 1,
    })
    req = urllib.request.Request(url, headers={"User-Agent": "DanangMapCRM/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            res = json.loads(r.read().decode("utf-8"))
        if res:
            coords = (round(float(res[0]["lat"]), 6), round(float(res[0]["lon"]), 6))
            if validate_coords_for_district(coords, district):
                return coords
    except Exception:
        pass
    return None


def resolve_urls_via_chrome(url_list: list[str]) -> dict[str, tuple[float, float]]:
    """
    Use headless Chrome + Node CDP to resolve Google Maps JS links (?q=&ftid= or /maps/search/)
    to exact !3d...!4d... pin coordinates. Gracefully returns {} if Chrome/Node is missing.
    """
    if not url_list:
        return {}
    chrome_bin = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
    node_bin = shutil.which("node")
    if not chrome_bin or not node_bin:
        return {}

    user_dir = tempfile.mkdtemp(prefix="danang_gmaps_")
    port = 19333
    proc = None
    resolved: dict[str, tuple[float, float]] = {}

    try:
        proc = subprocess.Popen(
            [
                chrome_bin,
                "--headless",
                "--no-sandbox",
                "--disable-gpu",
                f"--remote-debugging-port={port}",
                f"--user-data-dir={user_dir}",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        time.sleep(2.0)

        node_script = """
const urls = JSON.parse(process.argv[1]);
const port = process.argv[2];
const CONCURRENCY = Math.min(4, urls.length);

for (let i = 1; i < CONCURRENCY; i++) {
  await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
}
const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json())
  .filter((t) => t.type === "page")
  .slice(0, CONCURRENCY);

async function makeTab(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res) => ws.addEventListener("open", res));
  let idSeq = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const d = JSON.parse(ev.data);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) reject(new Error(d.error.message));
      else resolve(d.result);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++idSeq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  return { cdp, ws };
}

const clients = await Promise.all(targets.map((t) => makeTab(t.webSocketDebuggerUrl)));
let nextIdx = 0;
const out = {};

async function worker(c) {
  while (true) {
    const idx = nextIdx++;
    if (idx >= urls.length) break;
    const u = urls[idx];
    try {
      await c.cdp("Page.navigate", { url: u });
      let href = "";
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 350));
        const r = await c.cdp("Runtime.evaluate", { expression: "location.href", returnByValue: true });
        href = r.result?.value || "";
        if (href.includes("!3d") || /@1[56]\\.\\d+,108\\.\\d+/.test(href)) break;
      }
      out[u] = href;
    } catch {
      out[u] = "";
    }
  }
}

await Promise.all(clients.map(worker));
for (const c of clients) c.ws.close();
console.log(JSON.stringify(out));
"""
        res = subprocess.run(
            [node_bin, "--input-type=module", "-e", node_script, json.dumps(url_list), str(port)],
            capture_output=True,
            text=True,
            timeout=max(45, len(url_list) * 6),
        )
        if res.returncode == 0 and res.stdout.strip():
            raw_map = json.loads(res.stdout.strip().splitlines()[-1])
            for orig_url, final_href in raw_map.items():
                # Never trust @camera viewport coords on /maps/search/ — require an explicit !3d!4d pin
                if "/maps/search/" in orig_url and "!3d" not in final_href:
                    continue
                lat, lng, _ = extract_pin_coords_from_url(final_href)
                if lat and lng:
                    resolved[orig_url] = (lat, lng)
    except Exception as exc:
        print(f"Chrome batch resolver skipped/error: {exc}")
    finally:
        if proc:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
        shutil.rmtree(user_dir, ignore_errors=True)

    return resolved


def extract_pin_coords_from_url(url: str) -> tuple[float | None, float | None, str | None]:
    """
    Extract exact PIN coordinates from a Google Maps URL (ignoring camera @lat,lng whenever
    explicit pin tokens like !3d...!4d... or ?q=lat,lng are present).
    """
    if not url:
        return None, None, None

    # 1. Exact place/pin coordinates inside /data=...!3dLAT!4dLNG (use last match if nested)
    m3d_all = re.findall(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)", url)
    if m3d_all:
        lat_s, lng_s = m3d_all[-1]
        lat, lng = round(float(lat_s), 6), round(float(lng_s), 6)
        if 15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35:
            return lat, lng, None

    # 2. Explicit numeric pin in ?q=lat,lng / ?ll=lat,lng / /search/lat,lng
    mq_num = re.search(r"(?:[?&](?:q|ll|query)=|/search/)(-?\d+\.\d+),\s*(-?\d+\.\d+)", url)
    if mq_num:
        lat, lng = round(float(mq_num.group(1)), 6), round(float(mq_num.group(2)), 6)
        if 15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35:
            return lat, lng, None

    # 3. Directions link (?daddr=...) or text address (?q=...&ftid=...)
    md = re.search(r"[?&]daddr=([^&]+)", url)
    if md:
        return None, None, urllib.parse.unquote_plus(md.group(1))
    mq_text = re.search(r"[?&]q=([^&]+)", url)
    if mq_text:
        return None, None, urllib.parse.unquote_plus(mq_text.group(1))

    # 4. Fallback to @lat,lng only when no !3d and no ?q= address exists
    m_at = re.search(r"@(-?\d+\.\d+),(-?\d+\.\d+)", url)
    if m_at:
        lat, lng = round(float(m_at.group(1)), 6), round(float(m_at.group(2)), 6)
        if 15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35:
            return lat, lng, None

    return None, None, None


def resolve_maps_url(maps_url: str) -> tuple[float | None, float | None, str | None, bool]:
    if not maps_url:
        return None, None, None, False
    lat, lng, q_addr = extract_pin_coords_from_url(maps_url)
    if lat and lng:
        return lat, lng, None, False
    try:
        req = urllib.request.Request(maps_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=8) as r:
            final_url = r.geturl()
        is_dir = ("/maps/dir/" in final_url) or ("daddr=" in final_url)
        lat, lng, q_addr = extract_pin_coords_from_url(final_url)
        return lat, lng, q_addr, is_dir
    except Exception:
        pass
    return None, None, q_addr, False


def resolve_coords(loc: str, maps_url: str, district: str, geocache: dict) -> tuple[float, float]:
    maps_map = geocache.setdefault("maps", {})
    addr_map = geocache.setdefault("addresses", {})
    street_map = geocache.setdefault("streets", {})

    maps_key = maps_url.split("?")[0] if maps_url else ""
    if maps_key and maps_key in maps_map:
        return tuple(maps_map[maps_key])

    addr_key = norm_address_key(loc)
    st = norm_street(loc)

    # 1. Try Google Maps link (fast HTTP first, then Chrome JS pin resolver if ?q=&ftid=)
    if maps_url:
        lat, lng, q_addr, is_dir = resolve_maps_url(maps_url)
        if not (lat and lng) and not is_dir:
            chrome_res = resolve_urls_via_chrome([maps_url])
            if maps_url in chrome_res:
                lat, lng = chrome_res[maps_url]
        if lat and lng:
            maps_map[maps_key] = [lat, lng]
            if addr_key and len(addr_key) > 3:
                addr_map.setdefault(addr_key, [lat, lng])
            if st and len(st) > 3:
                street_map.setdefault(st, [lat, lng])
            return lat, lng
        if q_addr:
            search_url = "https://www.google.com/maps/search/" + urllib.parse.quote_plus(f"{q_addr}, Da Nang, Vietnam")
            chrome_res = resolve_urls_via_chrome([search_url])
            if search_url in chrome_res:
                lat, lng = chrome_res[search_url]
                if validate_coords_for_district((lat, lng), district):
                    maps_map[maps_key] = [lat, lng]
                    return lat, lng
            time.sleep(1.0)
            coords = nominatim_geocode(q_addr.split(",")[0], district)
            if coords:
                maps_map[maps_key] = list(coords)
                return coords

    # 2. Check exact cached building/address or normalized street (accent-insensitive)
    if addr_key and addr_key in addr_map:
        return tuple(addr_map[addr_key])
    if st and st in street_map:
        return tuple(street_map[st])

    # 3. For text-only addresses without a Maps link, try Google Maps Search in Chrome -> then bounded Nominatim
    if addr_key and len(addr_key) > 3:
        clean_q = f"{loc.split(',')[0].strip()}, {district + ', ' if district else ''}Da Nang, Vietnam"
        search_url = "https://www.google.com/maps/search/" + urllib.parse.quote_plus(clean_q)
        chrome_res = resolve_urls_via_chrome([search_url])
        if search_url in chrome_res:
            coords = chrome_res[search_url]
            if validate_coords_for_district(coords, district):
                addr_map[addr_key] = list(coords)
                if st and len(st) > 3:
                    street_map.setdefault(st, list(coords))
                return coords
        time.sleep(1.0)
        coords = nominatim_geocode(loc.split(",")[0].strip(), district)
        if coords:
            addr_map[addr_key] = list(coords)
            if st and len(st) > 3:
                street_map.setdefault(st, list(coords))
            return coords

    if district in DISTRICT_COORDS:
        return DISTRICT_COORDS[district]
    return (16.054, 108.238)


def build_listing_record(mid: int, date_str: str, txt: str, media: list, geocache: dict, prev: dict | None = None) -> dict:
    loc = parse_location(txt)
    mm = re.search(r"https?://(?:maps\.app\.goo\.gl|goo\.gl/maps|www\.google\.com/maps)[^\s\n]+", txt)
    maps_url = mm.group(0) if mm else ""
    district = detect_district(loc, txt)

    # Reuse existing coordinates if location & maps didn't change
    if prev and prev.get("lat") and prev.get("lng") and prev.get("maps", "").split("?")[0] == maps_url.split("?")[0] and prev.get("location") == loc:
        lat, lng = prev["lat"], prev["lng"]
    else:
        lat, lng = resolve_coords(loc, maps_url, district, geocache)

    room_type = parse_room_type(txt)
    price_vnd, price_m, max_price_m = parse_price(txt)
    min_term = parse_min_term(txt)
    area_m2 = parse_area(txt) or (prev.get("area_m2") if prev else None)
    mp = PHONE_RE.search(txt)
    contact = re.sub(r"\s+", "", mp.group(1)) if mp else ""
    tg_url = f"https://t.me/{GROUP_SLUG}/{mid}"

    auto_feats = extract_features(txt)
    prev_feats = prev.get("features", []) if prev else []
    merged_feats = list(dict.fromkeys([*auto_feats, *prev_feats]))

    return {
        "uid": f"j_{mid}",
        "id": mid,
        "source": f"@{GROUP_SLUG}",
        "tg_url": tg_url,
        "tg_link": tg_url,
        "date": date_str,
        "room_type": room_type,
        "location": loc,
        "district": district,
        "maps": maps_url,
        "lat": lat,
        "lng": lng,
        "price_vnd": price_vnd,
        "price_m": price_m,
        "max_price_m": max_price_m,
        "min_term": min_term,
        "area_m2": area_m2,
        "contact": contact,
        "status": prev.get("status", "available") if prev else "available",
        "available_until": prev.get("available_until") if prev else None,
        "rented_until": prev.get("rented_until") if prev else None,
        "agent_note": prev.get("agent_note", "") if prev else "",
        "features": merged_feats,
        "media": media,
        "text": txt,
    }


def deduplicate_listings(items: list[dict]) -> list[dict]:
    items.sort(key=lambda x: (x.get("date", ""), x.get("id", 0)), reverse=True)
    seen_text = set()
    seen_sig = set()
    out = []
    for item in items:
        tkey = norm_text_core(item.get("text", ""))
        maps_clean = (item.get("maps") or "").split("?")[0]
        st = norm_street(item.get("location", ""))
        sig = (item.get("room_type"), item.get("price_vnd"), st, maps_clean) if (maps_clean and item.get("price_vnd") and st) else None
        if tkey in seen_text or (sig and sig in seen_sig):
            continue
        seen_text.add(tkey)
        if sig:
            seen_sig.add(sig)
        out.append(item)
    return out


def seed_from_export(export_path: str) -> None:
    export_data = load_json(export_path, {})
    existing = {x["id"]: x for x in load_json(LISTINGS_PATH, [])}
    geocache = load_json(GEOCACHE_PATH, {"maps": {}, "streets": {}})

    # Seed geocache from existing listings first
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

    # Build records & deduplicate FIRST so we only scrape Telegram embeds for unique listings!
    records = []
    for mid, date_str, txt in candidates:
        prev = existing.get(mid)
        rec = build_listing_record(mid, date_str, txt, prev.get("media", []) if prev else [], geocache, prev)
        records.append(rec)

    deduped = deduplicate_listings(records)
    print(f"Deduplicated: {len(records)} -> {len(deduped)} unique listings")

    # Refresh fresh media from public ?embed=1 in parallel
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as ex:
        embeds = dict(ex.map(lambda r: (r["id"], fetch_embed(r["id"])), deduped))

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


FULL_AUDIT_INTERVAL_SEC = 23 * 3600  # Full audit of existing posts (deletions/edits/media) once per day


def _parse_iso_ts(val: str | None) -> float:
    if not val:
        return 0.0
    try:
        return datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def incremental_sync(
    worker_url: str = "",
    sync_secret: str = "",
    force_full: bool = False,
    force_fast: bool = False,
) -> None:
    listings = None
    if worker_url and sync_secret:
        try:
            listings = worker_fetch_listings(worker_url, sync_secret)
            print(f"Fetched {len(listings or [])} listings from Cloudflare Worker KV.")
        except Exception as exc:
            print(f"Worker fetch skipped ({exc}); using local listings.json if present.")
    if not listings:
        listings = load_json(LISTINGS_PATH, [])

    geocache = load_json(GEOCACHE_PATH, {"maps": {}, "streets": {}})
    sync_state = load_json(STATE_PATH, {})
    last_scanned_id = sync_state.get("last_scanned_id") or max((x["id"] for x in listings), default=0)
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
        f"{len(listings)} existing listings, last_scanned_id={last_scanned_id}"
    )

    kept = []
    removed = 0
    error_count = 0
    changed_existing = False

    if do_full_audit:
        # 1. Check existing listings (detect deletions + edits + refresh media)
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as ex:
            existing_embeds = dict(ex.map(lambda x: (x["id"], fetch_embed(x["id"])), listings))

        empty_count = sum(1 for e in existing_embeds.values() if e["status"] == "empty")
        error_count = sum(1 for e in existing_embeds.values() if e["status"] == "error")
        allow_delete = len(listings) > 0 and (empty_count / len(listings)) < 0.30
        if not allow_delete and empty_count > 0:
            print(f"WARNING: {empty_count}/{len(listings)} returned empty; skipping deletion safeguard.")

        for item in listings:
            emb = existing_embeds.get(item["id"])
            if not emb or emb["status"] == "error":
                kept.append(item)
                continue
            if emb["status"] == "empty":
                if allow_delete:
                    removed += 1
                    continue
                kept.append(item)
                continue

            # Update media & re-parse if text changed
            txt = emb["text"] or item.get("text", "")
            media = emb["media"] if emb.get("media") else item.get("media", [])
            if media != item.get("media", []):
                changed_existing = True
            if emb["text"] and emb["text"] != item.get("text"):
                updated = build_listing_record(item["id"], emb["date"] or item["date"], txt, media, geocache, item)
                kept.append(updated)
                changed_existing = True
            else:
                item["media"] = media
                kept.append(item)
    else:
        kept = list(listings)

    # 2. Scan forward for new posts after last_scanned_id
    new_items = []
    cur_id = last_scanned_id + 1
    empty_streak = 0
    highest_seen_id = last_scanned_id

    while empty_streak < CONSECUTIVE_EMPTY_STOP:
        batch_ids = list(range(cur_id, cur_id + 12))
        with ThreadPoolExecutor(max_workers=8) as ex:
            batch_res = list(ex.map(fetch_embed, batch_ids))
        for res in batch_res:
            mid = res["id"]
            if res["status"] == "ok":
                empty_streak = 0
                highest_seen_id = max(highest_seen_id, mid)
                if is_listing_text(res.get("text", "")):
                    rec = build_listing_record(
                        mid,
                        res["date"] or datetime.now(timezone.utc).strftime("%Y-%m-%d"),
                        res["text"],
                        res["media"],
                        geocache,
                    )
                    new_items.append(rec)
            elif res["status"] == "empty":
                empty_streak += 1
            # On transient network error, do not advance empty_streak aggressively
        cur_id += 12

    has_listing_changes = bool(new_items) or removed > 0 or changed_existing
    has_cursor_advance = highest_seen_id > last_scanned_id

    if not has_listing_changes and not has_cursor_advance and not do_full_audit:
        print(f"No new posts (last_scanned_id={last_scanned_id}). Skipped KV push & state write.")
        return

    combined = deduplicate_listings([*new_items, *kept]) if has_listing_changes else listings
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
    print(
        f"Sync complete ({'full' if do_full_audit else 'fast'}): "
        f"+{len(new_items)} raw new, -{removed} deleted, changed={changed_existing} -> "
        f"{len(combined)} unique listings (last_scanned_id={highest_seen_id}, errors={error_count})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync Da Nang rental listings from public Telegram group")
    parser.add_argument("--seed-export", help="Path to Telegram Desktop result.json export to seed database")
    parser.add_argument("--worker-url", default=os.environ.get("SYNC_WORKER_URL", ""), help="Cloudflare Worker base URL")
    parser.add_argument("--push-only", action="store_true", help="Upload local data/listings.json directly to Worker KV")
    parser.add_argument("--full", action="store_true", help="Force full audit of existing listings")
    parser.add_argument("--fast", action="store_true", help="Only scan new posts after last_scanned_id")
    args = parser.parse_args()

    sync_secret = os.environ.get("SYNC_SECRET", "")

    if args.push_only:
        if not args.worker_url or not sync_secret:
            raise SystemExit("Error: --worker-url (or SYNC_WORKER_URL) and SYNC_SECRET are required for --push-only")
        local = load_json(LISTINGS_PATH, [])
        worker_push_listings(args.worker_url, sync_secret, local)
        return

    if args.seed_export:
        seed_from_export(args.seed_export)
    else:
        incremental_sync(args.worker_url, sync_secret, force_full=args.full, force_fast=args.fast)


if __name__ == "__main__":
    main()
