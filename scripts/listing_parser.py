#!/usr/bin/env python3
"""
Unified property listing parser (Regex + optional Groq LLM) and multi-layer geocoder.

Designed to ingest raw items from ANY source adapter (Telegram, Google Sheets, Zalo, etc.)
via a single normalized schema and produce CRM-ready Da Nang listing records.
Uses Python 3 stdlib only (zero external dependencies).
"""

from __future__ import annotations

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

GROUP_SLUG = "JerryapartmentinDANANG"

PHONE_RE = re.compile(r"(?<![\d])((?:\+?84\s?|0)(?:[35789]|236)(?:[\s.\-]*\d){7,8})(?!\d)")
MAPS_URL_RE = re.compile(r"https?://(?:maps\.app\.goo\.gl|goo\.gl/maps|www\.google\.com/maps)[^\s\n]+")

VALID_ROOM_TYPES = {
    "Studio",
    "1BR",
    "2BR",
    "3BR",
    "Duplex",
    "Penthouse",
    "House/Villa",
    "Other",
}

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

DISTRICT_ALIASES = {
    "my an": "Mỹ An / An Thượng",
    "an thuong": "Mỹ An / An Thượng",
    "my an / an thuong": "Mỹ An / An Thượng",
    "ngu hanh son": "Ngũ Hành Sơn",
    "nhs": "Ngũ Hành Sơn",
    "khue my": "Ngũ Hành Sơn",
    "hoa quy": "Ngũ Hành Sơn",
    "son tra": "Sơn Trà",
    "an hai": "Sơn Trà",
    "man thai": "Sơn Trà",
    "phuoc my": "Sơn Trà",
    "nai hien": "Sơn Trà",
    "hai chau": "Hải Châu",
    "thach thang": "Hải Châu",
    "hoa cuong": "Hải Châu",
    "hoa xuan": "Hòa Xuân",
    "fpt": "FPT City",
    "fpt city": "FPT City",
    "thanh khe": "Thanh Khê",
    "cam le": "Cẩm Lệ",
    "lien chieu": "Liên Chiểu",
    "hoa khanh": "Liên Chiểu",
}

DISTRICT_PATTERNS = [
    ("Mỹ An / An Thượng", re.compile(r"\b(m[yỹ]\s*an|an\s*th[uư][oợ]ng|an\s*thuong|my\s*an)\b", re.I)),
    ("Ngũ Hành Sơn", re.compile(r"\b(ng[uũ]\s*h[aà]nh\s*s[oơ]n|ngu\s*hanh\s*son|khue\s*my|khu[eê]\s*m[yỹ]|hoa\s*quy|h[oò]a\s*qu[yý]|nhs)\b", re.I)),
    ("Sơn Trà", re.compile(r"\b(s[oơ]n\s*tr[aà]|son\s*tra|an\s*h[aả]i|an\s*m[yỹ]|m[aâ]n\s*th[aá]i|n[aạ]i\s*hi[eê]n|ph[uư][oớ]c\s*m[yỹ]|tran\s*hung\s*dao|tr[aầ]n\s*h[uư]ng\s*[đd][aạ]o|sun\s*symphony)\b", re.I)),
    ("Hải Châu", re.compile(r"\b(h[aả]i\s*ch[aâ]u|hai\s*chau|hia\s*chau|th[aạ]ch\s*thang|h[oò]a\s*c[uư][oờ]ng|hoa\s*cuong|thu[aậ]n\s*ph[uư][oớ]c)\b", re.I)),
    ("Hòa Xuân", re.compile(r"\b(h[oò]a\s*xu[aâ]n|hoa\s*xuan|nam\s*h[oò]a\s*xu[aâ]n)\b", re.I)),
    ("FPT City", re.compile(r"\b(fpt\s*city|fpt)\b", re.I)),
    ("Thanh Khê", re.compile(r"\b(thanh\s*kh[eê]|thanh\s*khe)\b", re.I)),
    ("Cẩm Lệ", re.compile(r"\b(c[aẩ]m\s*l[eệ]|cam\s*le)\b", re.I)),
    ("Liên Chiểu", re.compile(r"\b(li[eê]n\s*chi[eể]u|lien\s*chieu|h[oò]a\s*kh[aá]nh|hoa\s*khanh)\b", re.I)),
]

VALID_FEATURE_IDS = {
    "pool",
    "gym",
    "bbq",
    "balcony",
    "bathtub",
    "washer",
    "dryer",
    "elevator",
    "cleaning",
    "sea_view",
    "river_view",
    "mountain_view",
    "city_view",
    "rooftop",
    "workspace",
    "parking",
    "sauna",
    "brand_new",
    "near_beach",
    "kitchen",
    "smart_tv",
    "security",
    "pet_friendly",
}

FEATURE_RULES = [
    ("pool", re.compile(r"\b(pool|swimming\s*pool|hồ bơi|bể bơi|бассейн)\b", re.I)),
    ("gym", re.compile(r"\b(gym|fitness|phòng tập|спортзал|тренажер\w*)\b", re.I)),
    ("bbq", re.compile(r"\b(bbq|barbecue|grill|nướng|барбекю|мангал)\b", re.I)),
    ("balcony", re.compile(r"\b(balcony|ban công|балкон)\b", re.I)),
    ("bathtub", re.compile(r"\b(bathtub|bath\s*tub|bồn tắm|ванна)\b", re.I)),
    ("washer", re.compile(r"\b(washing\s*machine|washer|máy giặt|стиральн\w*)\b", re.I)),
    ("dryer", re.compile(r"(dryer|drying\s*machine|washer[\s/&]*dryer|washing[\s/&]*drying|máy\s*sấy|сушил\w*)", re.I)),
    ("elevator", re.compile(r"\b(elevator|lift|thang máy|лифт)\b", re.I)),
    ("cleaning", re.compile(r"(clean(?:ing)?\s*(?:service|included)|housekeeping|dọn\s*phòng|уборк\w*)", re.I)),
    ("sea_view", re.compile(r"(sea\s*view|ocean\s*view|beach\s*view|view\s*biển|вид\s*на\s*море)", re.I)),
    ("river_view", re.compile(r"(river\s*view|view\s*sông|вид\s*на\s*реку)", re.I)),
    ("mountain_view", re.compile(r"(mountain\s*view|hill\s*view|view\s*núi|вид\s*на\s*гор\w*)", re.I)),
    ("city_view", re.compile(r"(city\s*view|panoramic\s*view|view\s*thành\s*phố|вид\s*на\s*город)", re.I)),
    ("rooftop", re.compile(r"\b(rooftop|terrace|sân thượng|терраса)\b", re.I)),
    ("workspace", re.compile(r"\b(workspace|co-?working|work\s*space|рабоч\w*\s*(?:зона|стол))\b", re.I)),
    ("parking", re.compile(r"\b(parking|motorbike\s*parking|car\s*parking|garage|basement|hầm\s*xe|bãi\s*(?:đậu|đỗ|giữ)\s*xe|chỗ\s*để\s*xe|парковк\w*|гараж)\b", re.I)),
    ("sauna", re.compile(r"\b(sauna|steam|xông hơi|сауна)\b", re.I)),
    ("brand_new", re.compile(r"\b(brand[\s\-]*ne+w+|brandne+w+|new\s*building|new\s*house|newly\s*(?:built|renovated)|mới\s*100%|новый\s*дом|новострой\w*|свежий\s*ремонт)\b", re.I)),
    ("near_beach", re.compile(r"\b(near\s*(?:the\s*)?beach|next\s*to\s*(?:the\s*)?beach|walk(?:ing)?\s*(?:distance\s*)?to\s*(?:the\s*)?beach|beachfront|beach\s*area|gần\s*biển|рядом\s*с\s*мор\w*|у\s*мор\w*)\b", re.I)),
    ("kitchen", re.compile(r"\b(private\s*kitchen|full\s*kitchen|fully\s*equipped\s*kitchen|kitchenette|kitchen|bếp\s*riêng|кухн\w*)\b", re.I)),
    ("smart_tv", re.compile(r"\b(smart\s*tv|television|netflix|tivi|телевизор)\b", re.I)),
    ("security", re.compile(r"\b(24/7|24h\s*security|security|cctv|fingerprint|keycard|key\s*card|bảo\s*vệ|охран\w*)\b", re.I)),
]
PET_YES_RE = re.compile(
    r"(pet[\s\-]*friendly|pets?\s*(?:are\s*)?(?:ok|allowed|welcome|negotiat\w*)|allow\s*(?:small\s*)?(?:pets?|cats?|dogs?)|(?:cats?|dogs?)\s*(?:allowed|friendly|ok|welcome)|thú\s*cưng\s*(?:được|thương\s*lượng)|cho\s*thú\s*cưng|можно\s*с\s*(?:животн|питомц))",
    re.I,
)
NO_PET_RE = re.compile(r"(no\s*pets?(?:\s*allowed)?|not\s*allow\s*pet|không\s*(?:cho\s*)?thú\s*cưng|без\s*животн)", re.I)

GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions"
DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b"
FALLBACK_GROQ_MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"]

GROQ_SYSTEM_PROMPT = """Extract Da Nang rental listing data from messy posts (EN/VI/RU).
Return ONLY valid JSON: {"results": [ ... ]} matching every input uid in the exact same order.
Each object must contain:
{
  "uid": "exact input uid",
  "is_listing": true,
  "room_type": "Studio|1BR|2BR|3BR|Duplex|Penthouse|House/Villa|Other",
  "location": "clean street/building name in Da Nang (keep house number if given)",
  "district": "Mỹ An / An Thượng|Ngũ Hành Sơn|Sơn Trà|Hải Châu|Hòa Xuân|FPT City|Thanh Khê|Cẩm Lệ|Liên Chiểu|",
  "price_vnd": 0,
  "max_price_vnd": 0,
  "min_term": null,
  "area_m2": null,
  "contact": "",
  "features": []
}
Strict rules (NO hallucinations):
- NEVER invent numbers. If area_m2, min_term, contact, or price is not explicitly written, use null / "" / 0.
- price_vnd: monthly rent ONLY (not deposit/electric/water), integer VND (8.5M/8tr5 -> 8500000; $500 -> 12700000). max_price_vnd=0 unless a rent range is given.
- room_type: pick ONLY from Studio, 1BR, 2BR, 3BR, Duplex, Penthouse, House/Villa, Other.
- district: pick ONLY from the listed 9 districts or "" if unknown.
- features: ONLY IDs from ["pool","gym","bbq","balcony","bathtub","washer","dryer","elevator","cleaning","sea_view","river_view","mountain_view","city_view","rooftop","workspace","parking","sauna","brand_new","near_beach","kitchen","smart_tv","security","pet_friendly"]. Do NOT invent other names. Include pet_friendly if pets or cats are allowed or negotiable (even with surcharge), unless strictly no pets.
- is_listing: false ONLY if the post is clearly not a property rental offer."""

_warned_no_groq = False
_last_rl_state: dict[str, tuple[int, float]] = {}  # model -> (remaining_tokens, reset_at_monotonic)


def strip_accents(s: str) -> str:
    s = (s or "").replace("đ", "d").replace("Đ", "D")
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


def is_listing_text(txt: str) -> bool:
    return bool(
        txt
        and re.search(
            r"(rent|price|room\s*type|type:|location:|address:|maps\.app\.goo\.gl|\bvnd\b|\bmilion\b|\bmillion\b|\d+\s*m\b|phòng|căn hộ|cho thuê|аренд|спальн|студи)",
            txt,
            re.I,
        )
    )


def norm_address_key(loc: str) -> str:
    s = strip_accents((loc or "").split(",")[0].split("–")[0].split("-")[0]).strip().lower()
    s = re.sub(r"\b(street|st|road|rd|lane|alley|duong|khu|ward|district|da nang|vietnam)\b", "", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_street(loc: str) -> str:
    s = norm_address_key(loc)
    s_no_num = re.sub(r"^\d+[a-z]?(?:/\d+)?\s+", "", s).strip()
    return s_no_num or s


def normalize_district_name(raw: str) -> str:
    if not raw:
        return ""
    if raw in DISTRICT_COORDS:
        return raw
    norm = strip_accents(raw).lower().strip()
    if norm in DISTRICT_ALIASES:
        return DISTRICT_ALIASES[norm]
    for name, pat in DISTRICT_PATTERNS:
        if pat.search(raw):
            return name
    return ""


def detect_district(loc: str, text: str) -> str:
    hay = f"{loc or ''} {text or ''}"
    for name, pat in DISTRICT_PATTERNS:
        if pat.search(hay):
            return name
    if re.search(r"\b(doan\s*khue|[đd]o[aà]n\s*khu[eê])\b", hay, re.I):
        return "Ngũ Hành Sơn"
    return ""


def normalize_room_type(raw: str) -> str:
    if raw in VALID_ROOM_TYPES:
        return raw
    low = (raw or "").lower()
    if "penthouse" in low or "penhouse" in low:
        return "Penthouse"
    if "duplex" in low:
        return "Duplex"
    if re.search(r"\b(house|villa|nhà|biệt thự|дом|вилла)\b", low):
        return "House/Villa"
    if re.search(r"\b3[\s\-]*(?:br|beds?|bedrooms?|pn|спальн\w*)\b", low):
        return "3BR"
    if re.search(r"\b2[\s\-]*(?:br|beds?|bedrooms?|pn|спальн\w*)\b", low):
        return "2BR"
    if re.search(r"\b1[\s\-]*(?:br|beds?|bedrooms?|pn|спальн\w*)\b", low):
        return "1BR"
    if "studio" in low or "студи" in low:
        return "Studio"
    return "Other"


def parse_room_type(txt: str) -> str:
    m_type = re.search(r"(?:Room\s*Type|Type|Property)\s*:\s*([^\n]+)", txt, re.I)
    m_rooms = re.search(r"Rooms\s*:\s*([^\n]+)", txt, re.I)
    parts = [p for p in [m_type.group(1) if m_type else "", m_rooms.group(1) if m_rooms else "", txt[:450]] if p]
    return normalize_room_type(" ".join(parts))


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
    m = re.search(r"(?:Minimum\s*lease|Lease\s*Term|Lease|Contract)\s*:\s*([^\n]+)", txt, re.I)
    if m:
        seg = m.group(1)
    else:
        # Strip Deposit / Payment clauses (both before and after the noun) so "1 month deposit" doesn't spoof lease term
        lines = []
        for ln in (txt or "").splitlines():
            if re.search(r"(?:deposit|payment|pay|cọc|thanh\s*toán)", ln, re.I) and not re.search(r"(?:contract|lease|hợp\s*đồng|аренд|срок)", ln, re.I):
                continue
            cleaned = re.sub(r"\b\d+\s*(?:month|months|mo|tháng|мес)\s*(?:deposit|payment|pay|cọc)\b", "", ln, flags=re.I)
            cleaned = re.sub(r"(?:deposit|payment|pay|cọc|thanh\s*toán)[^\n|]*", "", cleaned, flags=re.I)
            lines.append(cleaned)
        seg = "\n".join(lines)
    m_num = re.search(r"\b(1|2|3|6|12)\s*(?:-|–|to)?\s*(?:\d+\s*)?(?:month|months|mo|tháng|мес)\b", seg, re.I)
    if m_num:
        return int(m_num.group(1))
    if re.search(r"\b1\s*(?:year|năm|год)\b", seg, re.I):
        return 12
    return None


def parse_area(txt: str) -> int | None:
    m = re.search(r"(\d{2,3})\s*(?:m2|m²|sqm|м2|м²)\b", txt, re.I)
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


def _pets_explicitly_blocked(txt: str) -> bool:
    """True only when text states no pets AND has no positive/negotiable pet clause."""
    if not NO_PET_RE.search(txt or ""):
        return False
    stripped = NO_PET_RE.sub("", txt)
    return not PET_YES_RE.search(stripped)


def extract_features(txt: str) -> list[str]:
    feats = [key for key, pat in FEATURE_RULES if pat.search(txt)]
    stripped = NO_PET_RE.sub("", txt or "")
    if PET_YES_RE.search(stripped):
        feats.append("pet_friendly")
    return feats


def norm_text_core(t: str) -> str:
    lines = [ln for ln in (t or "").splitlines() if not re.match(r"^\s*availability\s*:", ln, re.I)]
    joined = re.sub(r"https?://\S+", "", "\n".join(lines))
    return re.sub(r"[\s\W_]+", " ", joined.lower()).strip()


def _clean_phone(raw: str, allow_loose_digits: bool = False) -> str:
    if not raw:
        return ""
    m = PHONE_RE.search(str(raw))
    if m:
        return re.sub(r"\s+", "", m.group(1))
    if allow_loose_digits:
        digits = re.sub(r"\D", "", str(raw))
        if 9 <= len(digits) <= 11 and re.match(r"^(?:0[35789]|84[35789]|0236|84236)", digits):
            return digits
    return ""


def _parse_iso_date(val: str | None) -> str | None:
    if not val:
        return None
    s = str(val).strip()
    return s if re.match(r"^\d{4}-\d{2}-\d{2}$", s) else None


def _parse_reset_duration(raw: str | None) -> float:
    """Parse Groq header durations like '7.66s', '697ms', '1m26.4s' into seconds."""
    if not raw:
        return 0.0
    s = str(raw).strip().lower()
    total = 0.0
    for val, unit in re.findall(r"(\d+(?:\.\d+)?)\s*(ms|s|m|h)", s):
        num = float(val)
        if unit == "ms":
            total += num / 1000.0
        elif unit == "s":
            total += num
        elif unit == "m":
            total += num * 60.0
        elif unit == "h":
            total += num * 3600.0
    return total


def _wait_for_groq_budget(model_name: str, min_tokens_needed: int = 2800) -> None:
    st = _last_rl_state.get(model_name)
    if not st:
        return
    rem_tokens, reset_at = st
    now = time.monotonic()
    if rem_tokens < min_tokens_needed and reset_at > now:
        sleep_s = min(reset_at - now + 0.35, 65.0)
        if sleep_s > 0.2:
            time.sleep(sleep_s)


def _record_groq_headers(model_name: str, headers) -> None:
    try:
        rem = headers.get("x-ratelimit-remaining-tokens")
        rst = headers.get("x-ratelimit-reset-tokens")
        if rem is not None and rst is not None:
            _last_rl_state[model_name] = (int(rem), time.monotonic() + _parse_reset_duration(rst))
    except Exception:
        pass


def parse_batch_with_groq(
    batch_items: list[dict],
    model: str = "",
) -> dict[str, dict]:
    """
    Call Groq Chat Completions API (JSON mode) on a batch of raw items `[{"uid", "date", "text"}]`.
    Returns mapping `{uid: normalized_llm_dict}`. Gracefully handles TPM/RPM via response headers.
    """
    global _warned_no_groq
    api_key = os.environ.get("GROQ_API_KEY", "").strip()
    if not api_key:
        if not _warned_no_groq:
            print("Note: GROQ_API_KEY not set; using regex parser fallback.")
            _warned_no_groq = True
        return {}
    if not batch_items:
        return {}

    chosen = model or os.environ.get("GROQ_MODEL", "").strip() or DEFAULT_GROQ_MODEL
    models_to_try = [chosen] + [m for m in FALLBACK_GROQ_MODELS if m != chosen]

    compact_input = [
        {"uid": str(it["uid"]), "date": str(it.get("date") or "")[:10], "text": str(it.get("text") or "")[:1400]}
        for it in batch_items
    ]
    user_content = json.dumps({"items": compact_input}, ensure_ascii=False)
    est_tokens = max(1200, len(user_content) // 3 + len(compact_input) * 140)

    for m_name in models_to_try:
        body_dict = {
            "model": m_name,
            "temperature": 0,
            "max_tokens": min(4096, max(800, len(compact_input) * 260)),
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": GROQ_SYSTEM_PROMPT},
                {"role": "user", "content": user_content},
            ],
        }
        if m_name.startswith("openai/gpt-oss"):
            body_dict["reasoning_effort"] = "low"
        payload = json.dumps(body_dict).encode("utf-8")

        for attempt in range(4):
            _wait_for_groq_budget(m_name, min_tokens_needed=min(est_tokens, 6500))
            req = urllib.request.Request(
                GROQ_API_URL,
                data=payload,
                method="POST",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                    "User-Agent": "DanangMapSync/1.0",
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    _record_groq_headers(m_name, resp.headers)
                    body = json.loads(resp.read().decode("utf-8"))
                raw_json = body["choices"][0]["message"]["content"]
                parsed = json.loads(raw_json)
                rows = parsed.get("results") if isinstance(parsed, dict) else parsed
                if isinstance(rows, dict):
                    rows = [rows]
                if not isinstance(rows, list):
                    break
                out: dict[str, dict] = {}
                for r in rows:
                    if isinstance(r, dict) and r.get("uid"):
                        out[str(r["uid"])] = r
                if out:
                    return out
                break
            except urllib.error.HTTPError as e:
                _record_groq_headers(m_name, e.headers)
                err_txt = e.read().decode("utf-8", errors="ignore")
                if e.code == 429:
                    # If daily token/request limit reached, switch to fallback model immediately
                    if "per day" in err_txt.lower() or "tpd" in err_txt.lower() or "rpd" in err_txt.lower():
                        print(f"Groq daily limit reached for {m_name}, switching model...")
                        break
                    wait_s = float(e.headers.get("Retry-After") or _parse_reset_duration(e.headers.get("x-ratelimit-reset-tokens")) or (2.0 * (attempt + 1)))
                    time.sleep(min(max(wait_s, 1.0), 65.0))
                    continue
                if e.code in (500, 502, 503, 504) and attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                print(f"Groq HTTP {e.code} ({m_name}): {err_txt[:200]}")
                break
            except Exception as exc:
                if attempt < 3:
                    time.sleep(1.0 * (attempt + 1))
                    continue
                print(f"Groq request error ({m_name}): {exc}")
                break

    return {}


def parse_with_groq(txt: str, date_str: str = "", model: str = "") -> dict | None:
    """Single-item convenience wrapper over `parse_batch_with_groq`."""
    res = parse_batch_with_groq([{"uid": "single", "date": date_str, "text": txt}], model=model)
    return res.get("single")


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


def extract_pin_coords_from_url(url: str) -> tuple[float | None, float | None, str | None]:
    """
    Extract exact PIN coordinates from a Google Maps URL (ignoring camera @lat,lng whenever
    explicit pin tokens like !3d...!4d... or ?q=lat,lng are present).
    """
    if not url:
        return None, None, None

    m3d_all = re.findall(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)", url)
    if m3d_all:
        lat_s, lng_s = m3d_all[-1]
        lat, lng = round(float(lat_s), 6), round(float(lng_s), 6)
        if 15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35:
            return lat, lng, None

    mq_num = re.search(r"(?:[?&](?:q|ll|query)=|/search/)(-?\d+\.\d+),\s*(-?\d+\.\d+)", url)
    if mq_num:
        lat, lng = round(float(mq_num.group(1)), 6), round(float(mq_num.group(2)), 6)
        if 15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35:
            return lat, lng, None

    md = re.search(r"[?&]daddr=([^&]+)", url)
    if md:
        return None, None, urllib.parse.unquote_plus(md.group(1))
    mq_text = re.search(r"[?&]q=([^&]+)", url)
    if mq_text:
        return None, None, urllib.parse.unquote_plus(mq_text.group(1))

    m_at = re.search(r"@(-?\d+\.\d+),(-?\d+\.\d+)", url)
    if m_at:
        lat, lng = round(float(m_at.group(1)), 6), round(float(m_at.group(2)), 6)
        if 15.85 <= lat <= 16.15 and 108.10 <= lng <= 108.35:
            return lat, lng, None

    return None, None, None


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

    if addr_key and addr_key in addr_map:
        return tuple(addr_map[addr_key])
    if st and st in street_map:
        return tuple(street_map[st])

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


def _number_appears_in_text(num: int, txt: str) -> bool:
    return bool(re.search(rf"(?<!\d){num}(?!\d)", txt or ""))


def build_listing_from_source(
    raw_item: dict,
    geocache: dict,
    prev: dict | None = None,
    use_llm: bool = True,
    groq_model: str = "",
    llm_override: dict | None = None,
) -> dict | None:
    """
    Parse & normalize a raw item from any source adapter into a CRM listing record.
    Returns None if Groq determines is_listing=false (and no structured hints/signals override it).

    raw_item fields:
      - uid (str), id (int), source (str), source_url (str), date (str),
        text (str), media (list), hints (dict, optional)
    """
    uid = str(raw_item["uid"])
    mid = int(raw_item.get("id", 0))
    source = str(raw_item.get("source") or f"@{GROUP_SLUG}")
    source_url = str(raw_item.get("source_url") or "")
    date_str = str(raw_item.get("date") or "")[:10]
    txt = str(raw_item.get("text") or "").strip()
    media = raw_item.get("media") if isinstance(raw_item.get("media"), list) else []
    hints = raw_item.get("hints") if isinstance(raw_item.get("hints"), dict) else {}

    # 1. Regex baseline
    loc = str(hints.get("location") or "").strip() or parse_location(txt)
    mm = MAPS_URL_RE.search(txt)
    maps_url = str(hints.get("maps") or "").strip() or (mm.group(0) if mm else "")
    district = normalize_district_name(str(hints.get("district") or "")) or detect_district(loc, txt)
    room_type = normalize_room_type(str(hints.get("room_type") or "")) if hints.get("room_type") else parse_room_type(txt)
    price_vnd, price_m, max_price_m = parse_price(txt)
    if hints.get("price_vnd"):
        try:
            hp = int(float(hints["price_vnd"]))
            if hp >= 500_000:
                price_vnd = hp
                price_m = round(hp / 1e6, 2)
                max_price_m = round(float(hints["max_price_vnd"]) / 1e6, 2) if hints.get("max_price_vnd") else price_m
        except Exception:
            pass
    min_term = hints.get("min_term") if hints.get("min_term") is not None else parse_min_term(txt)
    area_m2 = hints.get("area_m2") if hints.get("area_m2") is not None else parse_area(txt)
    contact = _clean_phone(hints.get("contact"), allow_loose_digits=True) or _clean_phone(txt)
    auto_feats = extract_features(txt)
    if isinstance(hints.get("features"), list):
        auto_feats = list(dict.fromkeys([*auto_feats, *(f for f in hints["features"] if f in VALID_FEATURE_IDS)]))

    parsed_by = "regex"

    # 2. Optional Groq LLM enrichment with strict anti-hallucination guards
    llm = llm_override
    if llm is None and use_llm and txt:
        llm = parse_with_groq(txt, date_str=date_str, model=groq_model)

    if isinstance(llm, dict) and llm:
        # Guard against dropping genuine listings that already contain maps or explicit rent price
        has_strong_signal = bool(hints) or bool(maps_url and price_vnd >= 1_500_000)
        if llm.get("is_listing") is False and not has_strong_signal:
            return None
        parsed_by = "groq"

        if not hints.get("location") and isinstance(llm.get("location"), str) and llm["location"].strip():
            cand_loc = re.sub(r"\s+", " ", llm["location"]).strip(" ,.-")
            if 3 <= len(cand_loc) <= 120:
                loc = cand_loc

        if not hints.get("district") and not district and llm.get("district"):
            d_norm = normalize_district_name(str(llm["district"]))
            if d_norm:
                district = d_norm
        if not district:
            district = detect_district(loc, txt)

        if not hints.get("room_type") and llm.get("room_type"):
            rt_norm = normalize_room_type(str(llm["room_type"]))
            if rt_norm != "Other" or room_type == "Other":
                room_type = rt_norm

        if not hints.get("price_vnd") and isinstance(llm.get("price_vnd"), (int, float)):
            lp = int(llm["price_vnd"])
            if 1_500_000 <= lp <= 300_000_000:
                lmax = llm.get("max_price_vnd")
                lmax_m = round(int(lmax) / 1e6, 2) if isinstance(lmax, (int, float)) and lp < int(lmax) <= 300_000_000 else 0.0
                if price_vnd == 0:
                    price_vnd = lp
                    price_m = round(lp / 1e6, 2)
                    max_price_m = max(price_m, lmax_m)
                elif lp < price_vnd:
                    max_price_m = max(max_price_m, round(price_vnd / 1e6, 2), lmax_m)
                    price_vnd = lp
                    price_m = round(lp / 1e6, 2)
                elif lp > price_vnd:
                    max_price_m = max(max_price_m, round(lp / 1e6, 2), lmax_m)
                elif lmax_m > max_price_m:
                    max_price_m = lmax_m

        if hints.get("min_term") is None and isinstance(llm.get("min_term"), (int, float)):
            mt = int(llm["min_term"])
            if 1 <= mt <= 36:
                min_term = mt

        if hints.get("area_m2") is None and isinstance(llm.get("area_m2"), (int, float)):
            ar = int(llm["area_m2"])
            if 10 <= ar <= 2000 and _number_appears_in_text(ar, txt):
                area_m2 = ar

        if not contact and llm.get("contact"):
            cand_phone = _clean_phone(str(llm["contact"]), allow_loose_digits=True)
            if cand_phone:
                txt_digits = re.sub(r"\D", "", txt)
                phone_digits = re.sub(r"\D", "", cand_phone)
                if len(phone_digits) >= 7 and phone_digits[-7:] in txt_digits:
                    contact = cand_phone

        if isinstance(llm.get("features"), list):
            for f in llm["features"]:
                fid = str(f).strip()
                if fid in VALID_FEATURE_IDS:
                    if fid == "pet_friendly" and _pets_explicitly_blocked(txt):
                        continue
                    if fid not in auto_feats:
                        auto_feats.append(fid)

    # 3. Resolve coordinates (reuse cached coordinates if Maps pin or street didn't change)
    same_maps = bool(maps_url) and (prev.get("maps") or "").split("?")[0] == maps_url.split("?")[0] if prev else False
    same_street = bool(norm_street(loc)) and norm_street(prev.get("location", "")) == norm_street(loc) if prev else False
    if (
        prev
        and prev.get("lat")
        and prev.get("lng")
        and (prev.get("maps") or "").split("?")[0] == maps_url.split("?")[0]
        and (prev.get("location") == loc or same_maps or same_street)
    ):
        lat, lng = prev["lat"], prev["lng"]
    else:
        lat, lng = resolve_coords(loc, maps_url, district, geocache)

    # 4. Preserve manual admin edits from `prev` (area_m2, status, dates, agent_note, features)
    if prev:
        area_m2 = prev.get("area_m2") or area_m2
        status = prev.get("status", "available")
        available_until = prev.get("available_until")
        rented_until = prev.get("rented_until")
        agent_note = prev.get("agent_note", "")
        prev_feats = prev.get("features", [])
        merged_feats = list(dict.fromkeys([*auto_feats, *prev_feats]))
    else:
        status = str(hints.get("status") or "available")
        if status not in ("available", "available_until", "rented"):
            status = "available"
        available_until = _parse_iso_date(hints.get("available_until"))
        rented_until = _parse_iso_date(hints.get("rented_until"))
        agent_note = str(hints.get("agent_note") or "")
        merged_feats = auto_feats

    return {
        "uid": uid,
        "id": mid,
        "source": source,
        "tg_url": source_url,
        "tg_link": source_url,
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
        "status": status,
        "available_until": available_until,
        "rented_until": rented_until,
        "agent_note": agent_note,
        "features": merged_feats,
        "media": media,
        "text": txt,
        "parsed_by": parsed_by,
    }


def build_listings_batch_from_sources(
    raw_items: list[dict],
    geocache: dict,
    prev_by_uid: dict[str, dict] | None = None,
    use_llm: bool = True,
    batch_size: int = 10,
    groq_model: str = "",
) -> list[dict]:
    """Process a list of RawSourceItems in batches via Groq LLM, returning CRM listing records."""
    if not raw_items:
        return []
    prev_map = prev_by_uid or {}
    llm_by_uid: dict[str, dict] = {}
    if use_llm:
        # Deduplicate identical post texts (Telegram photo albums repeat the same caption across 5-10 posts)
        uid_by_tkey: dict[str, list[str]] = {}
        unique_items: list[dict] = []
        for it in raw_items:
            txt_s = str(it.get("text") or "").strip()
            if not txt_s:
                continue
            tkey = norm_text_core(txt_s) or txt_s
            uid = str(it["uid"])
            if tkey not in uid_by_tkey:
                uid_by_tkey[tkey] = [uid]
                unique_items.append(it)
            else:
                uid_by_tkey[tkey].append(uid)

        for i in range(0, len(unique_items), batch_size):
            chunk = unique_items[i : i + batch_size]
            if chunk:
                batch_res = parse_batch_with_groq(chunk, model=groq_model)
                for rep_uid, llm_obj in batch_res.items():
                    rep_item = next((x for x in chunk if str(x["uid"]) == rep_uid), None)
                    tkey = (norm_text_core(str(rep_item.get("text") or "")) or str(rep_item.get("text") or "").strip()) if rep_item else ""
                    for dup_uid in uid_by_tkey.get(tkey, [rep_uid]):
                        llm_by_uid[dup_uid] = llm_obj

    out: list[dict] = []
    for raw in raw_items:
        uid = str(raw["uid"])
        rec = build_listing_from_source(
            raw,
            geocache=geocache,
            prev=prev_map.get(uid),
            use_llm=False if llm_by_uid.get(uid) is not None else use_llm,
            groq_model=groq_model,
            llm_override=llm_by_uid.get(uid),
        )
        if rec:
            out.append(rec)
    return out


def build_listing_record(
    mid: int,
    date_str: str,
    txt: str,
    media: list,
    geocache: dict,
    prev: dict | None = None,
    use_llm: bool = True,
    groq_model: str = "",
) -> dict | None:
    """Backwards-compatible wrapper for Telegram group posts."""
    tg_url = f"https://t.me/{GROUP_SLUG}/{mid}"
    return build_listing_from_source(
        {
            "uid": f"j_{mid}",
            "id": mid,
            "source": f"@{GROUP_SLUG}",
            "source_url": tg_url,
            "date": date_str,
            "text": txt,
            "media": media,
        },
        geocache=geocache,
        prev=prev,
        use_llm=use_llm,
        groq_model=groq_model,
    )


def deduplicate_listings(items: list[dict]) -> list[dict]:
    items.sort(key=lambda x: (x.get("date", ""), x.get("id", 0)), reverse=True)
    seen_uid = set()
    seen_text = set()
    seen_sig = set()
    out = []
    for item in items:
        uid = item.get("uid")
        if uid and uid in seen_uid:
            continue
        tkey = norm_text_core(item.get("text", ""))
        maps_clean = (item.get("maps") or "").split("?")[0]
        st = norm_street(item.get("location", ""))
        sig = (item.get("room_type"), item.get("price_vnd"), st, maps_clean) if (maps_clean and item.get("price_vnd") and st) else None
        if (tkey and tkey in seen_text) or (sig and sig in seen_sig):
            continue
        if uid:
            seen_uid.add(uid)
        if tkey:
            seen_text.add(tkey)
        if sig:
            seen_sig.add(sig)
        out.append(item)
    return out
