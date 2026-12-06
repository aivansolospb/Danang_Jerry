// Cloud sync client for Cloudflare Worker + Telegram WebApp initData (Admin & Client roles)

import { CONFIG } from "./config.js?v=20261206k";
import { getInitData } from "./telegram.js?v=20261206k";

let cloudRole = "local"; // "local" | "admin" | "client" | "offline"
let cloudUser = null;
const mediaRefreshInFlight = new Map();

export function isCloudEnabled() {
  return Boolean(CONFIG.apiBaseUrl);
}

export async function refreshListingMedia(uid) {
  if (!CONFIG.apiBaseUrl || !uid) return null;
  if (mediaRefreshInFlight.has(uid)) {
    return mediaRefreshInFlight.get(uid);
  }
  const promise = (async () => {
    try {
      const res = await apiRequest(`/api/media/${encodeURIComponent(uid)}`, { method: "GET" });
      if (res.ok && Array.isArray(res.data?.media) && res.data.media.length > 0) {
        return res.data.media;
      }
      return null;
    } catch {
      return null;
    } finally {
      mediaRefreshInFlight.delete(uid);
    }
  })();
  mediaRefreshInFlight.set(uid, promise);
  return promise;
}

export function hasTelegramAuth() {
  return Boolean(CONFIG.apiBaseUrl && getInitData());
}

export function getCloudRole() {
  return cloudRole;
}

export function getCloudUser() {
  return cloudUser;
}

async function apiRequest(path, options = {}) {
  const base = CONFIG.apiBaseUrl.replace(/\/+$/, "");
  const headers = {
    ...(getInitData() ? { "X-Telegram-Init-Data": getInitData() } : {}),
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export async function fetchCloudBootstrap() {
  if (!CONFIG.apiBaseUrl) {
    cloudRole = "local";
    return { role: "local" };
  }
  try {
    const res = await apiRequest("/api/bootstrap", { method: "GET" });
    if (res.ok && (res.data?.role === "admin" || res.data?.role === "client")) {
      cloudRole = res.data.role;
      cloudUser = res.data.user || null;
      return res.data;
    }
    cloudRole = "offline";
    return { role: "offline", error: res.data?.error || `HTTP ${res.status}` };
  } catch (err) {
    cloudRole = "offline";
    return { role: "offline", error: err?.message || "Network error" };
  }
}

export async function pushCloudEdit(uid, patch) {
  if (cloudRole !== "admin") return { ok: false, skipped: true };
  try {
    return await apiRequest("/api/edit", {
      method: "POST",
      body: JSON.stringify({ uid, patch }),
    });
  } catch {
    return { ok: false };
  }
}

export async function pushCloudFav(uid, active) {
  if (cloudRole === "admin") {
    try {
      return await apiRequest("/api/fav", {
        method: "POST",
        body: JSON.stringify({ uid, active }),
      });
    } catch {
      return { ok: false };
    }
  }
  if (cloudRole === "client" && getInitData()) {
    try {
      return await apiRequest("/api/client-fav", {
        method: "POST",
        body: JSON.stringify({ uid, active }),
      });
    } catch {
      return { ok: false };
    }
  }
  return { ok: false, skipped: true };
}

export async function pushCloudClientNote(uid, note) {
  if (cloudRole === "client" && getInitData()) {
    try {
      return await apiRequest("/api/client-note", {
        method: "POST",
        body: JSON.stringify({ uid, note }),
      });
    } catch {
      return { ok: false };
    }
  }
  return { ok: false, skipped: true };
}
