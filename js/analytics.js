// Lightweight session & listing engagement tracker (backed by Worker D1 /api/track)

import { CONFIG } from "./config.js?v=20261206m";
import { getLang } from "./i18n.js?v=20261206m";
import { getInitData } from "./telegram.js?v=20261206m";

const ANON_STORAGE_KEY = "dn_anon_id";
const HEARTBEAT_MS = 45000;
const MAX_ACTIVE_SEC = 14400;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

let initialized = false;
let sessionId = "";
let anonId = "";
let activeMs = 0;
let visibleSinceMs = 0;
let lastSentActiveSec = -1;

const viewedUids = new Set();
const leadUids = new Set();
const eventQueue = [];

function makeRandomId(prefix) {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
    }
  } catch {}
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function getOrCreateAnonId() {
  if (anonId) return anonId;
  try {
    const saved = localStorage.getItem(ANON_STORAGE_KEY);
    if (saved && SAFE_ID_RE.test(saved)) {
      anonId = saved;
      return anonId;
    }
    const created = makeRandomId("a");
    localStorage.setItem(ANON_STORAGE_KEY, created);
    anonId = created;
    return anonId;
  } catch {
    anonId = makeRandomId("a");
    return anonId;
  }
}

function getActiveSec() {
  const liveMs = visibleSinceMs > 0 ? Math.max(0, Date.now() - visibleSinceMs) : 0;
  return Math.max(0, Math.min(MAX_ACTIVE_SEC, Math.floor((activeMs + liveMs) / 1000)));
}

function getPlatformName() {
  const raw = window.Telegram?.WebApp?.platform || "web";
  return String(raw).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "web";
}

function flushAnalytics(useKeepalive = false) {
  if (!CONFIG.apiBaseUrl || !sessionId) return;

  const activeSec = getActiveSec();
  if (eventQueue.length === 0 && activeSec <= lastSentActiveSec) return;

  const eventsBatch = eventQueue.splice(0, 20);
  const prevSentSec = lastSentActiveSec;
  lastSentActiveSec = Math.max(lastSentActiveSec, activeSec);

  const payload = JSON.stringify({
    session_id: sessionId,
    anon_id: getOrCreateAnonId(),
    lang: getLang(),
    platform: getPlatformName(),
    active_sec: activeSec,
    events: eventsBatch,
  });

  const base = CONFIG.apiBaseUrl.replace(/\/+$/, "");
  const initData = getInitData();
  const headers = {
    "Content-Type": "application/json",
    ...(initData ? { "X-Telegram-Init-Data": initData } : {}),
  };

  try {
    fetch(`${base}/api/track`, {
      method: "POST",
      headers,
      body: payload,
      keepalive: Boolean(useKeepalive),
    }).catch(() => {
      if (!useKeepalive && eventsBatch.length) {
        eventQueue.unshift(...eventsBatch);
        if (eventQueue.length > 40) eventQueue.length = 40;
        lastSentActiveSec = prevSentSec;
      }
    });
  } catch {}
}

export function initAnalytics() {
  if (initialized || !CONFIG.apiBaseUrl) return;
  initialized = true;
  sessionId = makeRandomId("s");
  visibleSinceMs = document.visibilityState === "hidden" ? 0 : Date.now();

  flushAnalytics(false);

  document.addEventListener("visibilitychange", () => {
    const now = Date.now();
    if (document.visibilityState === "hidden") {
      if (visibleSinceMs > 0) {
        activeMs += Math.max(0, now - visibleSinceMs);
        visibleSinceMs = 0;
      }
      flushAnalytics(true);
    } else if (visibleSinceMs === 0) {
      visibleSinceMs = now;
    }
  });

  window.addEventListener("pagehide", () => {
    if (visibleSinceMs > 0) {
      activeMs += Math.max(0, Date.now() - visibleSinceMs);
      visibleSinceMs = 0;
    }
    flushAnalytics(true);
  });

  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    flushAnalytics(false);
  }, HEARTBEAT_MS);
}

export function trackListingView(uid) {
  if (!CONFIG.apiBaseUrl || !uid || viewedUids.has(uid)) return;
  viewedUids.add(uid);
  eventQueue.push({ t: "view", uid: String(uid) });
  if (eventQueue.length > 40) eventQueue.shift();
}

export function trackListingLead(uid) {
  if (!CONFIG.apiBaseUrl || !uid) return;
  if (!leadUids.has(uid)) {
    leadUids.add(uid);
    eventQueue.push({ t: "lead", uid: String(uid) });
  }
  flushAnalytics(true);
}
