// Unified application state & localStorage persistence (Admin & Client roles)

import { CONFIG } from "./config.js?v=20261206m";
import { pushCloudClientNote, pushCloudEdit, pushCloudFav } from "./cloud.js?v=20261206m";

function loadPersisted() {
  try {
    return JSON.parse(localStorage.getItem(CONFIG.storageKey) || "{}");
  } catch {
    return {};
  }
}

const persisted = loadPersisted();

export const favs = new Set(Array.isArray(persisted.favs) ? persisted.favs : []);

// Admin edits: uid -> { status, available_until, rented_until, area_m2, features, agent_note, updated_at }
export const agentEdits = persisted.edits && typeof persisted.edits === "object"
  ? { ...persisted.edits }
  : {};

// Client personal notes: uid -> string (strictly local / per-user, never mixed with admin notes)
export const clientNotes = persisted.clientNotes && typeof persisted.clientNotes === "object"
  ? { ...persisted.clientNotes }
  : {};

let appRole = "admin"; // "admin" (local or cloud admin) | "client"

export function setAppRole(role) {
  appRole = role === "client" ? "client" : "admin";
}

export function getAppRole() {
  return appRole;
}

export function isAdminMode() {
  return appRole === "admin";
}

export const state = {
  search: "",
  statusFilter: "all", // "all" | "available" | "soon" | "rented"
  favOnly: false,
  rooms: new Set(),
  sources: new Set(),
  minPrice: null,
  maxPrice: null,
  maxBeachMeters: null,
  maxMinTerm: null,
  includeUnknownTerm: true,
  mapBoundsOnly: false,
  sort: "newest",
  selectedUid: null,
  view: "split",
  sheetState: "map",
  renderLimit: CONFIG.renderBatchSize,
  lang: typeof persisted.lang === "string" ? persisted.lang : null,
  theme: getSavedTheme(),
};

export function getSavedTheme() {
  try {
    const t = localStorage.getItem(CONFIG.schemeStorageKey);
    return t === "light" || t === "dark" ? t : null;
  } catch {
    return null;
  }
}

export function saveThemeOverride(themeOrNull) {
  state.theme = themeOrNull;
  try {
    if (themeOrNull === "light" || themeOrNull === "dark") {
      localStorage.setItem(CONFIG.schemeStorageKey, themeOrNull);
    } else {
      localStorage.removeItem(CONFIG.schemeStorageKey);
    }
  } catch {}
}

export function persistStore() {
  try {
    localStorage.setItem(CONFIG.storageKey, JSON.stringify({
      favs: [...favs],
      lang: state.lang,
      edits: agentEdits,
      clientNotes,
    }));
  } catch {}
}

let onSyncChangeCb = null;

export function setSyncStatusListener(cb) {
  onSyncChangeCb = cb;
}

export function applyCloudState(cloudData) {
  if (!cloudData) return;
  if (cloudData.role === "admin") {
    setAppRole("admin");
    if (cloudData.edits && typeof cloudData.edits === "object") {
      for (const k of Object.keys(agentEdits)) delete agentEdits[k];
      Object.assign(agentEdits, cloudData.edits);
    }
    if (Array.isArray(cloudData.favs)) {
      favs.clear();
      for (const uid of cloudData.favs) favs.add(uid);
    }
  } else if (cloudData.role === "client") {
    setAppRole("client");
    // In client mode, do NOT keep cached admin edits/notes in memory
    for (const k of Object.keys(agentEdits)) delete agentEdits[k];
    if (Array.isArray(cloudData.favs) && cloudData.user) {
      favs.clear();
      for (const uid of cloudData.favs) favs.add(uid);
    }
    if (cloudData.clientNotes && typeof cloudData.clientNotes === "object" && cloudData.user) {
      for (const k of Object.keys(clientNotes)) delete clientNotes[k];
      Object.assign(clientNotes, cloudData.clientNotes);
    }
  }
  persistStore();
}

export function toggleFavorite(uid) {
  if (favs.has(uid)) favs.delete(uid);
  else favs.add(uid);
  persistStore();
  const active = favs.has(uid);
  onSyncChangeCb?.("saving");
  pushCloudFav(uid, active).then((res) => {
    onSyncChangeCb?.(res?.skipped ? "local" : res?.ok ? "synced" : "error");
  });
  return active;
}

export function setListingEdit(uid, patch) {
  if (!isAdminMode()) return null;
  const prev = agentEdits[uid] || {};
  const nextPatch = {
    ...patch,
    updated_at: new Date().toISOString().slice(0, 10),
  };
  agentEdits[uid] = {
    ...prev,
    ...nextPatch,
  };
  persistStore();
  onSyncChangeCb?.("saving");
  pushCloudEdit(uid, nextPatch).then((res) => {
    onSyncChangeCb?.(res?.skipped ? "local" : res?.ok ? "synced" : "error");
  });
  return agentEdits[uid];
}

export function setClientNote(uid, noteText) {
  const cleaned = String(noteText ?? "").trim().slice(0, 1000);
  if (cleaned) clientNotes[uid] = cleaned;
  else delete clientNotes[uid];
  persistStore();
  onSyncChangeCb?.("saving");
  pushCloudClientNote(uid, cleaned).then((res) => {
    onSyncChangeCb?.(res?.skipped ? "local" : res?.ok ? "synced" : "error");
  });
  return cleaned;
}

export function getClientNote(uid) {
  return clientNotes[uid] || "";
}

export function getEditedCount() {
  return Object.keys(agentEdits).length;
}
