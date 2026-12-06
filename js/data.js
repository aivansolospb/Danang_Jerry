// Data loader, localStorage merge, Haversine beach distance, phone normalization, filtering, sorting, JSON export

import { CONFIG, DANANG_BEACH_SEGMENTS, ROOM_RANK } from "./config.js?v=20261206g";
import { agentEdits, favs, state } from "./state.js?v=20261206g";

let rawListings = [];
let mergedListings = [];

const PHONE_REGEX = /(?<![\d])((?:\+?84\s?|0)(?:[35789]|236)(?:[\s.\-]*\d){7,8})(?!\d)/;

// Haversine distance in meters
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// Shortest distance from point P(lat, lng) to coastline segment A->B using local equirectangular projection
function distanceToSegmentMeters(lat, lng, a, b) {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const ax = a[1] * cosLat;
  const ay = a[0];
  const bx = b[1] * cosLat;
  const by = b[0];
  const px = lng * cosLat;
  const py = lat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq > 0 ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));

  const closestLat = ay + t * dy;
  const closestLng = (ax + t * dx) / cosLat;
  return haversineMeters(lat, lng, closestLat, closestLng);
}

export function getNearestBeach(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best = null;
  for (const beach of DANANG_BEACH_SEGMENTS) {
    const pts = beach.points;
    for (let i = 0; i < pts.length - 1; i++) {
      const meters = distanceToSegmentMeters(lat, lng, pts[i], pts[i + 1]);
      if (!best || meters < best.meters) {
        best = { name: beach.name, meters };
      }
    }
  }
  return best;
}

/**
 * Parse and normalize Vietnamese phone number from `contact` or listing text.
 * Converts local `0...` or `+84...` into international `84...` digits for Zalo / WhatsApp / tel.
 */
export function parseContactPhone(item) {
  const candidate = item?.contact ? String(item.contact).trim() : "";
  let rawMatch = candidate;
  if (!rawMatch && item?.text) {
    const m = String(item.text).match(PHONE_REGEX);
    if (m) rawMatch = m[1];
  }
  if (!rawMatch) return null;

  let digits = rawMatch.replace(/\D/g, "");
  if (!digits || digits.length < 9) return null;

  if (digits.startsWith("840") && digits.length >= 11) {
    digits = "84" + digits.slice(3);
  } else if (digits.startsWith("0")) {
    digits = "84" + digits.slice(1);
  } else if (!digits.startsWith("84")) {
    digits = "84" + digits;
  }

  // Format readable +84 XX XXX XXXX
  const local = digits.slice(2);
  const display = local.length === 9
    ? `+84 ${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5)}`
    : `+${digits}`;

  return {
    raw: rawMatch,
    intl84: digits,
    display,
    telHref: `tel:+${digits}`,
    zaloHref: `https://zalo.me/${digits}`,
    waBaseHref: `https://wa.me/${digits}`,
  };
}

export function getTodayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysIso(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

export function addMonthsIso(months) {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  return d.toISOString().slice(0, 10);
}

export function endOfMonthIso() {
  const d = new Date();
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  const y = last.getFullYear();
  const m = String(last.getMonth() + 1).padStart(2, "0");
  const day = String(last.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function daysUntilDate(dateStr) {
  if (!dateStr) return null;
  const target = new Date(dateStr + "T00:00:00");
  if (Number.isNaN(target.getTime())) return null;
  const today = new Date(getTodayIso() + "T00:00:00");
  return Math.round((target - today) / 86400000);
}

export function isFreeingSoon(item) {
  if (item.status !== "rented" || !item.rented_until) return false;
  const diff = daysUntilDate(item.rented_until);
  return diff !== null && diff <= CONFIG.soonThresholdDays;
}

export function formatPriceVnd(item) {
  if (!item.price_m) return "—";
  const s = Number.isInteger(item.price_m) ? String(item.price_m) : item.price_m.toFixed(1);
  if (item.max_price_m && item.max_price_m > item.price_m) {
    const s2 = Number.isInteger(item.max_price_m) ? String(item.max_price_m) : item.max_price_m.toFixed(1);
    return `${s}–${s2}M`;
  }
  return `${s}M`;
}

export function formatFullPriceVnd(item) {
  if (item.price_vnd) {
    return `${Number(item.price_vnd).toLocaleString("en-US")} VND`;
  }
  if (item.price_m) {
    return `${formatPriceVnd(item)} VND`;
  }
  return "—";
}

function enrichItem(raw) {
  const edit = agentEdits[raw.uid];
  const merged = {
    ...raw,
    status: edit?.status ?? raw.status ?? "available",
    available_until: edit && "available_until" in edit ? edit.available_until : (raw.available_until ?? null),
    rented_until: edit && "rented_until" in edit ? edit.rented_until : (raw.rented_until ?? null),
    agent_note: edit && "agent_note" in edit ? edit.agent_note : (raw.agent_note ?? ""),
    area_m2: edit && "area_m2" in edit ? edit.area_m2 : (raw.area_m2 ?? null),
    features: edit && Array.isArray(edit.features) ? [...edit.features] : (Array.isArray(raw.features) ? [...raw.features] : []),
    tg_link: raw.tg_link || raw.tg_url || "",
  };
  merged._beach = getNearestBeach(merged.lat, merged.lng);
  merged._phone = parseContactPhone(merged);
  return merged;
}

export function setRawListings(items) {
  rawListings = Array.isArray(items) ? items : [];
  mergedListings = rawListings.map(enrichItem);
  return mergedListings;
}

export async function loadListings() {
  const res = await fetch(CONFIG.dataUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${CONFIG.dataUrl}: ${res.status}`);
  }
  return setRawListings(await res.json());
}

export function refreshListingFromEdits(uid) {
  const idx = rawListings.findIndex((x) => x.uid === uid);
  if (idx === -1) return null;
  mergedListings[idx] = enrichItem(rawListings[idx]);
  return mergedListings[idx];
}

export function updateListingMedia(uid, media) {
  if (!uid || !Array.isArray(media) || media.length === 0) return null;
  const idx = rawListings.findIndex((x) => x.uid === uid);
  if (idx === -1) return null;
  rawListings[idx] = { ...rawListings[idx], media };
  mergedListings[idx] = enrichItem(rawListings[idx]);
  return mergedListings[idx];
}

export function refreshAllListingsFromEdits() {
  mergedListings = rawListings.map(enrichItem);
  return mergedListings;
}

export function getAllListings() {
  return mergedListings;
}

export function getListingByUid(uid) {
  return mergedListings.find((x) => x.uid === uid) || null;
}

export function getSourceCounts() {
  const counts = new Map();
  for (const item of mergedListings) {
    if (!item.source) continue;
    counts.set(item.source, (counts.get(item.source) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

export function getListingDisplayId(item) {
  if (!item) return "";
  const uid = String(item.uid || "").trim();
  if (uid.startsWith("j_") && item.id) return `#${item.id}`;
  if (uid) return `#${uid}`;
  return item.id ? `#${item.id}` : "";
}

export function extractIdSearchToken(query) {
  const raw = String(query || "").trim();
  if (!raw) return "";
  const mLink = raw.match(/(?:t\.me\/[^/\s]+\/|startapp=)([a-z0-9_-]+)/i);
  if (mLink) return mLink[1].toLowerCase();
  const clean = raw.replace(/^#/, "").trim().toLowerCase();
  if (/^(?:j_\d{1,8}|gs_[a-z0-9_-]+|\d{1,8})$/.test(clean)) return clean;
  return "";
}

export function getFilteredListings(mapBounds = null) {
  const q = state.search.trim().toLowerCase();
  const idToken = extractIdSearchToken(q);

  const res = mergedListings.filter((x) => {
    if (idToken) {
      const xUid = String(x.uid || "").toLowerCase();
      const xId = x.id ? String(x.id).toLowerCase() : "";
      if (xUid === idToken || xId === idToken || xUid === `j_${idToken}`) {
        return true;
      }
    }

    if (state.favOnly && !favs.has(x.uid)) return false;

    if (state.statusFilter === "available") {
      if (x.status !== "available" && x.status !== "available_until") return false;
    } else if (state.statusFilter === "soon") {
      if (!isFreeingSoon(x)) return false;
    } else if (state.statusFilter === "rented") {
      if (x.status !== "rented") return false;
    }

    if (state.rooms.size > 0 && !state.rooms.has(x.room_type)) return false;
    if (state.sources.size > 0 && !state.sources.has(x.source)) return false;
    if (state.minPrice !== null && (x.price_m || 0) < state.minPrice) return false;
    if (state.maxPrice !== null && (x.price_m || 999) > state.maxPrice) return false;

    if (state.maxBeachMeters !== null) {
      if (!x._beach || x._beach.meters > state.maxBeachMeters) return false;
    }

    if (state.maxMinTerm !== null) {
      if (x.min_term === null || x.min_term === undefined) {
        if (!state.includeUnknownTerm) return false;
      } else if (state.maxMinTerm === 12) {
        if (x.min_term < 12) return false;
      } else if (x.min_term > state.maxMinTerm) {
        return false;
      }
    }

    if (q) {
      const hay = [
        x.uid,
        x.id ? String(x.id) : "",
        getListingDisplayId(x),
        x.location,
        x.district,
        x.text,
        x.room_type,
        x.source,
        x.agent_note,
        x.contact,
        x.tg_url,
        ...(x.features || []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    if (mapBounds && x.lat && x.lng) {
      if (!mapBounds.contains([x.lat, x.lng])) return false;
    }

    return true;
  });

  res.sort((a, b) => {
    if (state.sort === "price_asc") {
      return (a.price_vnd || 9e9) - (b.price_vnd || 9e9) || b.id - a.id;
    }
    if (state.sort === "price_desc") {
      return (b.price_vnd || 0) - (a.price_vnd || 0) || b.id - a.id;
    }
    if (state.sort === "beach_asc") {
      return (a._beach?.meters ?? 9e9) - (b._beach?.meters ?? 9e9) || (a.price_vnd || 9e9) - (b.price_vnd || 9e9);
    }
    if (state.sort === "rooms_desc") {
      return (ROOM_RANK[b.room_type] || 0) - (ROOM_RANK[a.room_type] || 0) || (a.price_vnd || 9e9) - (b.price_vnd || 9e9);
    }
    return b.date.localeCompare(a.date) || b.id - a.id;
  });

  return res;
}

/**
 * Produce clean JSON export array merging raw listings with local realtor edits
 * (stripping internal _beach/_phone runtime fields).
 */
export function buildExportJson() {
  return mergedListings.map(({ _beach, _phone, ...clean }) => clean);
}
