// Entry point: wires Telegram SDK, i18n, state, data loading, map, UI, and modals

import { CONFIG } from "./config.js?v=20261206m";
import { getLang, normalizeLangCode, setLang, t } from "./i18n.js?v=20261206m";
import {
  getStartParam,
  getTelegramColorScheme,
  getTelegramUserLang,
  hapticImpact,
  initTelegram,
  waitForTelegramReady,
} from "./telegram.js?v=20261206m";
import {
  fetchCloudBootstrap,
  hasTelegramAuth,
  isCloudEnabled,
} from "./cloud.js?v=20261206m";
import {
  applyCloudState,
  isAdminMode,
  persistStore,
  saveThemeOverride,
  setAppRole,
  setSyncStatusListener,
  state,
  toggleFavorite,
} from "./state.js?v=20261206m";
import {
  getAllListings,
  getFilteredListings,
  getListingByUid,
  getSourceCounts,
  loadListings,
  setRawListings,
} from "./data.js?v=20261206m";
import {
  bindCardListInteractions,
  initMobileSheet,
  populateSourceChips,
  renderCards,
  setSheetState,
  syncFilterUI,
} from "./ui.js?v=20261206m";
import {
  fitMapToListings,
  getMapBounds,
  initMap,
  invalidateMapSize,
  rebuildMapMarkers,
  zoomToListing,
} from "./map.js?v=20261206m";
import {
  initModals,
  openAboutModal,
  openDetailModal,
  openFeatureModal,
  openFiltersSheet,
  openGuideModal,
  openLightbox,
  openStatusModal,
  refreshOpenModals,
} from "./modals.js?v=20261206m";
import { initAnalytics } from "./analytics.js?v=20261206m";

function getSystemScheme() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function getEffectiveTheme() {
  return state.theme || getTelegramColorScheme() || getSystemScheme();
}

function applyTheme(schemeOverride = state.theme) {
  const tgScheme = getTelegramColorScheme();
  const resolved = schemeOverride || tgScheme;
  const effective = resolved || getSystemScheme();
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.content = resolved ? resolved : "light dark";
  }
  if (resolved) {
    document.documentElement.dataset.theme = resolved;
  } else {
    delete document.documentElement.dataset.theme;
  }
  const btn = document.getElementById("themeBtn");
  if (btn) {
    btn.textContent = effective === "dark" ? t("themeLight") : t("themeDark");
    btn.title = t("themeTitle");
  }
}

function render(skipMapRebuild = false) {
  syncFilterUI();

  const items = getFilteredListings(getMapBounds());
  const totalCount = getAllListings().length;

  renderCards(items, totalCount, () => render(true));
  if (!skipMapRebuild) {
    rebuildMapMarkers(items);
  }
}

function resetAllFilters() {
  state.search = "";
  state.statusFilter = "all";
  state.favOnly = false;
  state.rooms.clear();
  state.sources.clear();
  state.minPrice = null;
  state.maxPrice = null;
  state.maxBeachMeters = null;
  state.maxMinTerm = null;
  state.includeUnknownTerm = true;
  state.mapBoundsOnly = false;
  state.renderLimit = CONFIG.renderBatchSize;
  hapticImpact("light");
  render();
}

function setView(v) {
  state.view = v;
  document.body.dataset.view = v;
  const ws = document.getElementById("workspace");
  if (ws) ws.dataset.view = v;
  document.querySelectorAll("[data-view-btn]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.viewBtn === v));
  });
  if (v !== "grid") invalidateMapSize();
}

function handleZoomToListing(uid) {
  const item = getListingByUid(uid);
  if (!item) return;
  state.selectedUid = uid;
  if (state.view === "grid") setView("split");
  // Switch from fullscreen mobile list back to map view so user sees pin & popup
  if (window.innerWidth < 768) {
    setSheetState("map");
    invalidateMapSize();
  }
  zoomToListing(item);
}

function wireControls() {
  // Desktop view switcher
  document.querySelectorAll("[data-view-btn]").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.viewBtn));
  });

  // Language switcher (EN / VI / RU)
  document.querySelectorAll("[data-lang-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextLang = btn.dataset.langBtn;
      if (nextLang === getLang()) return;
      state.lang = setLang(nextLang);
      setSheetState(state.sheetState);
      persistStore();
      applyTheme(state.theme);
      refreshOpenModals();
      hapticImpact("light");
      render();
    });
  });

  // Theme toggle (2-state header toggle per Modern Web Guidance: reverts to system when matching OS)
  document.getElementById("themeBtn")?.addEventListener("click", () => {
    const current = getEffectiveTheme();
    const target = current === "dark" ? "light" : "dark";
    const baseline = getTelegramColorScheme() || getSystemScheme();
    saveThemeOverride(target === baseline ? null : target);
    applyTheme(state.theme);
    hapticImpact("light");
  });

  // Sync theme if changed in another tab or OS color-scheme changes
  window.addEventListener("storage", (e) => {
    if (e.key === CONFIG.schemeStorageKey) {
      state.theme = e.newValue === "light" || e.newValue === "dark" ? e.newValue : null;
      applyTheme(state.theme);
    }
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    applyTheme(state.theme);
  });

  // Guide modal
  document.getElementById("guideBtn")?.addEventListener("click", () => {
    hapticImpact("light");
    openGuideModal();
  });

  // About modal
  document.getElementById("aboutBtn")?.addEventListener("click", () => {
    hapticImpact("light");
    openAboutModal();
  });

  // All Filters Sheet / Modal
  document.getElementById("openFiltersBtn")?.addEventListener("click", () => {
    hapticImpact("light");
    openFiltersSheet();
  });

  // Expandable Search Drawer
  const searchDrawer = document.getElementById("searchDrawer");
  const toggleSearchBtn = document.getElementById("toggleSearchBtn");
  const searchInput = document.getElementById("searchInput");
  const setSearchDrawerOpen = (open) => {
    if (!searchDrawer || !toggleSearchBtn) return;
    searchDrawer.hidden = !open;
    toggleSearchBtn.setAttribute("aria-expanded", String(open));
    document.body.dataset.searchOpen = String(open);
    if (open) {
      setTimeout(() => searchInput?.focus(), 20);
    }
  };
  toggleSearchBtn?.addEventListener("click", () => {
    hapticImpact("light");
    setSearchDrawerOpen(searchDrawer?.hidden ?? true);
  });
  document.getElementById("closeSearchBtn")?.addEventListener("click", () => {
    hapticImpact("light");
    if (state.search) {
      state.search = "";
      state.renderLimit = CONFIG.renderBatchSize;
      render();
    }
    setSearchDrawerOpen(false);
  });

  // Search input
  searchInput?.addEventListener("input", (e) => {
    state.search = e.target.value;
    state.renderLimit = CONFIG.renderBatchSize;
    render();
  });

  // Status filter chips
  document.querySelectorAll("[data-status-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.statusFilter = btn.dataset.statusFilter;
      state.renderLimit = CONFIG.renderBatchSize;
      hapticImpact("light");
      render();
    });
  });

  // Favorites filter
  document.getElementById("favOnlyBtn")?.addEventListener("click", () => {
    state.favOnly = !state.favOnly;
    state.renderLimit = CONFIG.renderBatchSize;
    hapticImpact("light");
    render();
  });

  // Delegated filter chips (room, source, maxPrice, beach distance, term) across desktop bar & mobile sheet
  document.addEventListener("click", (e) => {
    const roomBtn = e.target.closest("[data-room]");
    if (roomBtn) {
      const r = roomBtn.dataset.room;
      if (state.rooms.has(r)) state.rooms.delete(r);
      else state.rooms.add(r);
      state.renderLimit = CONFIG.renderBatchSize;
      render();
      return;
    }

    const srcBtn = e.target.closest("[data-source]");
    if (srcBtn) {
      const s = srcBtn.dataset.source;
      if (state.sources.has(s)) state.sources.delete(s);
      else state.sources.add(s);
      state.renderLimit = CONFIG.renderBatchSize;
      render();
      return;
    }

    const maxpBtn = e.target.closest("[data-maxp]");
    if (maxpBtn) {
      const v = Number(maxpBtn.dataset.maxp);
      state.maxPrice = state.maxPrice === v ? null : v;
      state.renderLimit = CONFIG.renderBatchSize;
      render();
      return;
    }

    const beachBtn = e.target.closest("[data-beach]");
    if (beachBtn) {
      const m = Number(beachBtn.dataset.beach);
      state.maxBeachMeters = state.maxBeachMeters === m ? null : m;
      state.renderLimit = CONFIG.renderBatchSize;
      render();
      return;
    }

    const termBtn = e.target.closest("[data-term]");
    if (termBtn) {
      const v = Number(termBtn.dataset.term);
      state.maxMinTerm = state.maxMinTerm === v ? null : v;
      state.renderLimit = CONFIG.renderBatchSize;
      render();
    }
  });

  const bindPriceInput = (id, field) => {
    document.getElementById(id)?.addEventListener("input", (e) => {
      state[field] = e.target.value === "" ? null : Number(e.target.value);
      state.renderLimit = CONFIG.renderBatchSize;
      render();
    });
  };
  bindPriceInput("mobileMinPrice", "minPrice");
  bindPriceInput("mobileMaxPrice", "maxPrice");

  const bindUnknownChk = (id) => {
    document.getElementById(id)?.addEventListener("change", (e) => {
      state.includeUnknownTerm = e.target.checked;
      state.renderLimit = CONFIG.renderBatchSize;
      render();
    });
  };
  bindUnknownChk("mobileIncludeUnknownTermChk");

  const bindSort = (id) => {
    document.getElementById(id)?.addEventListener("change", (e) => {
      state.sort = e.target.value;
      state.renderLimit = CONFIG.renderBatchSize;
      render();
    });
  };
  bindSort("sortSelect");
  bindSort("mobileSortSelect");

  document.getElementById("mapBoundsChk")?.addEventListener("change", (e) => {
    state.mapBoundsOnly = e.target.checked;
    state.renderLimit = CONFIG.renderBatchSize;
    render(true);
  });

  document.getElementById("fitMapBtn")?.addEventListener("click", fitMapToListings);
  document.getElementById("resetFiltersBtn")?.addEventListener("click", resetAllFilters);
  document.getElementById("sheetResetFiltersBtn")?.addEventListener("click", resetAllFilters);
}

function updateSyncPill() {
  // Sync pill intentionally removed from header for a cleaner UI
}

function applyRoleUI() {
  const admin = isAdminMode();
  const rentedChip = document.querySelector('[data-status-filter="rented"]');
  if (rentedChip) rentedChip.hidden = !admin;
  if (!admin && state.statusFilter === "rented") {
    state.statusFilter = "all";
  }
}

async function bootstrap() {
  await waitForTelegramReady();

  initTelegram((tgScheme) => {
    if (!state.theme && tgScheme) {
      applyTheme(null);
    }
  });

  // Auto-detect language from saved choice or Telegram user language_code
  const initialLang = state.lang || normalizeLangCode(getTelegramUserLang());
  state.lang = setLang(initialLang);

  applyTheme(state.theme);
  setSyncStatusListener(updateSyncPill);

  // Always bind UI controls first so language, theme, and filters work even if map/data fails
  initMobileSheet((mode) => {
    if (mode === "map") invalidateMapSize();
  });
  wireControls();

  initModals({
    onListingUpdated: () => render(),
    onZoomToListing: handleZoomToListing,
  });

  bindCardListInteractions(getListingByUid, {
    onOpenLightbox: openLightbox,
    onOpenStatus: openStatusModal,
    onOpenFeatures: openFeatureModal,
    onOpenDetail: openDetailModal,
    onZoomToListing: handleZoomToListing,
    onToggleFav: (uid) => {
      toggleFavorite(uid);
      render();
    },
  });

  try {
    if (typeof L !== "undefined") {
      initMap({
        onOpenDetail: openDetailModal,
        onOpenStatus: openStatusModal,
        onOpenLightbox: openLightbox,
        onToggleFav: (uid) => {
          toggleFavorite(uid);
          render(true);
        },
        onBoundsChange: () => render(true),
        onSelectCard: (uid) => {
          const el = document.querySelector(`.card[data-uid="${CSS.escape(uid)}"]`);
          el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        },
      });
    } else {
      console.warn("Leaflet (L) is not loaded; running in list-only mode.");
    }
  } catch (mapErr) {
    console.error("Map initialization failed:", mapErr);
  }

  try {
    if (isCloudEnabled()) {
      // Production Mini App mode: server determines role ("admin" or sanitized "client")
      const cloudRes = await fetchCloudBootstrap();
      if (cloudRes?.role === "admin" || cloudRes?.role === "client") {
        applyCloudState(cloudRes);
        setRawListings(cloudRes.listings || []);
        updateSyncPill(hasTelegramAuth() ? "synced" : "local");
      } else {
        throw new Error(cloudRes?.error || "Cloud API unavailable");
      }
    } else {
      // Local browser dev mode (apiBaseUrl not configured)
      setAppRole("admin");
      await loadListings();
      updateSyncPill("local");
    }
    applyRoleUI();
    initAnalytics();
    populateSourceChips(getSourceCounts());
    render();

    // Open specific listing if launched via ?startapp=<uid|id> or ?id=<uid|id>
    const startParam = getStartParam();
    if (startParam) {
      const cleanParam = startParam.replace(/^#/, "").trim().toLowerCase();
      const target = getAllListings().find((x) =>
        String(x.uid || "").toLowerCase() === cleanParam ||
        (x.id && String(x.id).toLowerCase() === cleanParam) ||
        String(x.uid || "").toLowerCase() === `j_${cleanParam}`
      );
      if (target) {
        if (target.lat && target.lng) {
          zoomToListing(target.uid);
        }
        openDetailModal(target.uid);
      }
    }
  } catch (err) {
    console.error(err);
    const pill = document.getElementById("statsPill");
    if (pill) pill.textContent = t("dataError");
    const listEl = document.getElementById("cardsList");
    if (listEl) {
      listEl.innerHTML = `<div class="empty-state">${t("dataLoadError", { msg: err?.message || err })}</div>`;
    }
  }
}

bootstrap();
