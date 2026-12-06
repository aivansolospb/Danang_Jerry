// Leaflet map initialization, clustering, vertical price stacks at zoom 16+, and interactive CRM popups

import { CONFIG } from "./config.js?v=20261206l";
import { getRoomLabel, t } from "./i18n.js?v=20261206l";
import { favs, getClientNote, isAdminMode, state } from "./state.js?v=20261206l";
import { formatPriceVnd, updateListingMedia } from "./data.js?v=20261206l";
import { isCloudEnabled, refreshListingMedia } from "./cloud.js?v=20261206l";
import { hapticImpact } from "./telegram.js?v=20261206l";
import { trackListingView } from "./analytics.js?v=20261206l";
import {
  buildContactBarHtml,
  buildFeaturesHtml,
  buildStatusBadgeHtml,
  buildThumbGridHtml,
  copyPhoneWithFeedback,
  escapeHtml,
  formatBeachDist,
  openJerryChat,
  safeHttpUrl,
  updateFavButtonEl,
} from "./ui.js?v=20261206l";

let map = null;
let clusterGroup = null;
const markerByUid = new Map();
const markerActiveItem = new Map();
let mapCallbacks = {};

export function initMap(callbacks = {}) {
  mapCallbacks = callbacks;

  map = L.map("map", { zoomControl: true }).setView(
    CONFIG.mapDefaultCenter,
    CONFIG.mapDefaultZoom
  );

  const googleLayer = L.tileLayer("https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}", {
    attribution: "&copy; Google Maps",
    maxZoom: 20,
  });
  const osmLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
  });
  const esriSatLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "&copy; Esri World Imagery",
      maxZoom: 19,
    }
  );

  googleLayer.addTo(map);
  L.control
    .layers(
      {
        "Google Map": googleLayer,
        OpenStreetMap: osmLayer,
        "Satellite (Esri)": esriSatLayer,
      },
      null,
      { position: "topright" }
    )
    .addTo(map);

  map.on("baselayerchange", (ev) => {
    const mapEl = document.getElementById("map");
    if (!mapEl) return;
    if (ev.name.includes("Satellite")) mapEl.classList.remove("map-dark-tiles");
    else mapEl.classList.add("map-dark-tiles");
  });

  clusterGroup = L.markerClusterGroup({
    chunkedLoading: true,
    maxClusterRadius: 34,
    disableClusteringAtZoom: 16,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    iconCreateFunction: (cluster) => {
      const total = cluster
        .getAllChildMarkers()
        .reduce((sum, m) => sum + (m.options.listingCount || 1), 0);
      let c = " marker-cluster-";
      if (total < 10) c += "small";
      else if (total < 100) c += "medium";
      else c += "large";
      return L.divIcon({
        html: `<div><span>${total}</span></div>`,
        className: "marker-cluster" + c,
        iconSize: L.point(40, 40),
      });
    },
  });
  map.addLayer(clusterGroup);

  map.on("moveend", () => {
    if (state.mapBoundsOnly) {
      mapCallbacks.onBoundsChange?.();
    }
  });
}

export function getMapBounds() {
  return state.mapBoundsOnly && map ? map.getBounds() : null;
}

export function invalidateMapSize() {
  if (!map) return;
  setTimeout(() => map.invalidateSize(), 60);
}

export function fitMapToListings() {
  if (!map || !clusterGroup) return;
  const b = clusterGroup.getBounds();
  if (b.isValid()) {
    map.fitBounds(b, { padding: [30, 30] });
  }
}

export function zoomToListing(item) {
  if (!map || !item?.lat || !item?.lng) return;
  map.setView([item.lat, item.lng], 17, { animate: true });
  const m = markerByUid.get(item.uid);
  if (m && clusterGroup) {
    markerActiveItem.set(m, { mode: "item", item });
    setTimeout(() => clusterGroup.zoomToShowLayer(m, () => m.openPopup()), 220);
  }
}

function getPinClass(item) {
  let cls = "pin-1br";
  if (item.room_type === "Studio" || item.room_type === "Other") cls = "pin-studio";
  else if (item.room_type === "House/Villa") cls = "pin-house";
  else if (item.room_type !== "1BR") cls = "pin-2br";

  cls += ` pin-status-${item.status || "available"}`;
  if (item.status === "rented") cls += " pin-rented";
  if (favs.has(item.uid)) cls += " pin-fav";
  return cls;
}

function getShortTypePrefix(item) {
  if (item.room_type === "House/Villa") return "🏠 ";
  if (item.room_type !== "1BR" && item.room_type !== "Studio" && item.room_type !== "Other") {
    return `${item.room_type} `;
  }
  return "";
}

function buildSinglePillHtml(item, asButton = false) {
  const tag = asButton ? "button" : "div";
  const attrs = asButton
    ? `type="button" data-stack-uid="${escapeHtml(item.uid)}"`
    : "";
  return `<${tag} ${attrs} class="price-pin ${getPinClass(item)}"><span class="pin-status-dot"></span><span>${escapeHtml(getShortTypePrefix(item))}${escapeHtml(formatPriceVnd(item))}</span></${tag}>`;
}

function buildItemPopupHtml(item, group) {
  const admin = isAdminMode();
  const thumbsHtml = buildThumbGridHtml(item, 3);
  const metaItems = [];
  if (item.district) metaItems.push(`📍 ${escapeHtml(item.district)}`);
  if (item._beach) metaItems.push(`<span class="popup-beach">🏖 ${escapeHtml(formatBeachDist(item._beach))}</span>`);
  if (item.min_term) metaItems.push(`📆 ${escapeHtml(t("termLabel", { n: item.min_term }))}`);
  if (item.area_m2) metaItems.push(`📐 ${escapeHtml(item.area_m2)} m²`);

  const hasFeats = item.features && item.features.length > 0;
  const featsHtml = hasFeats ? buildFeaturesHtml(item, false) : "";
  const noPhotoHint = !thumbsHtml
    ? `<div style="font-size:11px;color:var(--muted);">${escapeHtml(t("noPhotoHint"))}</div>`
    : "";

  const groupSwitchBtn = group.length > 1
    ? `<button type="button" class="mini-btn" data-pop-group-list="true">📋 ${escapeHtml(t("allAtSpotBtn", { count: group.length }))}</button>`
    : "";

  const displayNote = admin ? item.agent_note : getClientNote(item.uid);
  const isFav = favs.has(item.uid);
  const safeTg = safeHttpUrl(item.tg_link || item.tg_url);
  const contactAction = admin
    ? (safeTg ? `<a class="icon-btn btn-tg" href="${escapeHtml(safeTg)}" target="_blank" rel="noopener noreferrer">✈️ ${escapeHtml(t("actTg"))}</a>` : "")
    : `<button type="button" class="icon-btn btn-tg" data-pop-jerry="${escapeHtml(item.uid)}">💬 ${escapeHtml(t("messageBtn"))}</button>`;

  return `
    <div class="popup-box">
      <div class="popup-head">
        <div class="popup-head-text">
          <strong style="font-size:13.5px;">🏠 ${escapeHtml(getRoomLabel(item.room_type))} · ${escapeHtml(formatPriceVnd(item))} VND</strong>
          <span style="font-size:11px;color:var(--muted);">${escapeHtml(item.date)}</span>
        </div>
        <button type="button" class="icon-btn modal-close-btn" data-pop-close aria-label="${escapeHtml(t("close"))}">✖</button>
      </div>
      <div class="popup-actions-bar">
        <button type="button" class="icon-btn fav-btn${isFav ? " fav-active" : ""}" data-pop-fav="${escapeHtml(item.uid)}" aria-pressed="${isFav}">❤️ ${escapeHtml(t(isFav ? "inFav" : "addFav"))}</button>
        <button type="button" class="icon-btn" data-pop-detail="${escapeHtml(item.uid)}">📄 ${escapeHtml(t("actDetails"))}</button>
        ${contactAction}
      </div>
      <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
        ${buildStatusBadgeHtml(item, admin)}
        ${groupSwitchBtn}
      </div>
      ${metaItems.length ? `<div class="popup-meta">${metaItems.map((m) => `<span>${m}</span>`).join("")}</div>` : ""}
      ${featsHtml}
      ${displayNote ? `<div class="agent-note-preview">📝 ${escapeHtml(displayNote)}</div>` : ""}
      ${thumbsHtml}${noPhotoHint}
      ${admin ? buildContactBarHtml(item) : ""}
    </div>
  `;
}

function buildGroupListPopupHtml(group) {
  const rows = group
    .map((item) => {
      const safeThumb = safeHttpUrl(item.media?.[0]?.u);
      const thumb = safeThumb
        ? `<img class="popup-spot-thumb" data-popup-img-uid="${escapeHtml(item.uid)}" src="${escapeHtml(safeThumb)}" alt="" referrerpolicy="no-referrer">`
        : "";
      const dotCls = item.status === "rented"
        ? "dot-rented"
        : item.status === "available_until"
          ? "dot-available-until"
          : "dot-available";
      const subParts = [];
      if (item.min_term) subParts.push(t("termLabel", { n: item.min_term }));
      if (item.area_m2) subParts.push(`${item.area_m2} m²`);
      if (item._beach) subParts.push(formatBeachDist(item._beach));

      return `
        <button type="button" class="popup-spot-row" data-pop-pick="${escapeHtml(item.uid)}">
          ${thumb}
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:5px;font-weight:700;font-size:12.5px;">
              <span class="status-dot ${dotCls}"></span>
              <span>${escapeHtml(getRoomLabel(item.room_type))}</span>
              <span style="margin-inline-start:auto;">${escapeHtml(formatPriceVnd(item))} VND</span>
            </div>
            ${subParts.length ? `<div style="font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(subParts.join(" · "))}</div>` : ""}
          </div>
        </button>
      `;
    })
    .join("");

  return `
    <div class="popup-box">
      <div class="popup-head">
        <strong style="font-size:13px;">${escapeHtml(t("spotListTitle", { count: group.length }))}</strong>
        <button type="button" class="icon-btn modal-close-btn" data-pop-close aria-label="${escapeHtml(t("close"))}">✖</button>
      </div>
      <div class="popup-spot-list">${rows}</div>
    </div>
  `;
}

/**
 * Group apartments within ~30m into a single vertical price stack so pins never collide at zoom 16+.
 */
function groupCoLocatedItems(items) {
  const CELL = 0.00028; // ~30 meters
  const buckets = new Map();

  for (const item of items) {
    if (!item.lat || !item.lng) continue;
    const key = `${Math.round(item.lat / CELL)}_${Math.round(item.lng / CELL)}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }

  // Sort each group: available first, then lowest price first
  const statusRank = { available: 0, available_until: 1, rented: 2 };
  for (const group of buckets.values()) {
    group.sort((a, b) =>
      (statusRank[a.status] ?? 0) - (statusRank[b.status] ?? 0) ||
      (a.price_vnd || 9e9) - (b.price_vnd || 9e9)
    );
  }

  return [...buckets.values()];
}

export function rebuildMapMarkers(items) {
  if (!map || !clusterGroup) return;
  clusterGroup.clearLayers();
  markerByUid.clear();
  markerActiveItem.clear();

  const groups = groupCoLocatedItems(items);
  const markers = [];

  for (const group of groups) {
    const anchor = group[0];
    let iconHtml;

    if (group.length === 1) {
      iconHtml = buildSinglePillHtml(anchor, false);
    } else {
      const maxVisible = group.length <= 4 ? group.length : 3;
      const visiblePills = group
        .slice(0, maxVisible)
        .map((it) => buildSinglePillHtml(it, true))
        .join("");
      const moreBtn = group.length > 4
        ? `<button type="button" class="price-pin pin-more" data-stack-more="true">+${group.length - 3}</button>`
        : "";
      iconHtml = `<div class="pin-stack">${visiblePills}${moreBtn}</div>`;
    }

    const icon = L.divIcon({
      className: "",
      html: iconHtml,
      iconSize: null,
    });

    const m = L.marker([anchor.lat, anchor.lng], {
      icon,
      listingCount: group.length,
    });

    markerActiveItem.set(m, { mode: "item", item: anchor });

    // Bind click BEFORE bindPopup so target pill updates active item before popup renders
    m.on("click", (ev) => {
      const target = ev.originalEvent?.target;
      const moreTarget = target?.closest?.("[data-stack-more]");
      const pillTarget = target?.closest?.("[data-stack-uid]");
      const wasOpen = m.isPopupOpen();
      const prevSel = markerActiveItem.get(m);

      if (moreTarget) {
        markerActiveItem.set(m, { mode: "list", item: anchor });
        if (wasOpen && prevSel?.mode !== "list") {
          setTimeout(() => m.openPopup(), 0);
        }
        return;
      }

      if (pillTarget) {
        const picked = group.find((it) => it.uid === pillTarget.dataset.stackUid) || anchor;
        markerActiveItem.set(m, { mode: "item", item: picked });
        state.selectedUid = picked.uid;
        mapCallbacks.onSelectCard?.(picked.uid);
        if (wasOpen && (prevSel?.mode !== "item" || prevSel?.item?.uid !== picked.uid)) {
          setTimeout(() => m.openPopup(), 0);
        }
        return;
      }

      markerActiveItem.set(m, { mode: "item", item: anchor });
      state.selectedUid = anchor.uid;
      mapCallbacks.onSelectCard?.(anchor.uid);
    });

    m.bindPopup(() => {
      const sel = markerActiveItem.get(m) || { mode: "item", item: anchor };
      if (sel.mode === "list") return buildGroupListPopupHtml(group);
      return buildItemPopupHtml(sel.item, group);
    }, { maxWidth: 330, closeButton: false });

    const wirePopupEvents = (popEl) => {
      if (!popEl) return;
      const activeEntry = markerActiveItem.get(m);
      const sel = activeEntry?.item || anchor;
      if ((!activeEntry || activeEntry.mode === "item") && sel?.uid) {
        trackListingView(sel.uid);
      }

      popEl.querySelector("[data-pop-close]")?.addEventListener("click", (e) => {
        e.stopPropagation();
        m.closePopup();
      });

      popEl.querySelector("[data-pop-fav]")?.addEventListener("click", (e) => {
        e.stopPropagation();
        hapticImpact("light");
        mapCallbacks.onToggleFav?.(sel.uid);
        updateFavButtonEl(e.currentTarget, favs.has(sel.uid), true);
      });

      popEl.querySelectorAll("[data-lb-uid]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          mapCallbacks.onOpenLightbox?.(btn.dataset.lbUid, Number(btn.dataset.lbIdx));
        });
      });

      popEl.querySelectorAll("[data-copy-phone]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          copyPhoneWithFeedback(btn.dataset.phoneDisplay, btn.dataset.copyPhone);
        });
      });

      popEl.querySelectorAll("[data-act='status']").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          mapCallbacks.onOpenStatus?.(sel.uid);
        });
      });

      popEl.querySelector("[data-pop-detail]")?.addEventListener("click", (e) => {
        e.stopPropagation();
        mapCallbacks.onOpenDetail?.(e.currentTarget.dataset.popDetail);
      });

      popEl.querySelector("[data-pop-jerry]")?.addEventListener("click", (e) => {
        e.stopPropagation();
        openJerryChat(sel);
      });

      popEl.querySelector("[data-pop-group-list]")?.addEventListener("click", (e) => {
        e.stopPropagation();
        markerActiveItem.set(m, { mode: "list", item: sel });
        m.getPopup()?.update();
        wirePopupEvents(m.getPopup()?.getElement());
      });

      popEl.querySelectorAll("[data-pop-pick]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const picked = group.find((it) => it.uid === btn.dataset.popPick);
          if (!picked) return;
          markerActiveItem.set(m, { mode: "item", item: picked });
          state.selectedUid = picked.uid;
          mapCallbacks.onSelectCard?.(picked.uid);
          m.getPopup()?.update();
          wirePopupEvents(m.getPopup()?.getElement());
        });
      });

      // Auto-refresh expired photos directly when opening the small map pin popup
      if (!m._recoveredUids) m._recoveredUids = new Set();
      popEl.querySelectorAll("img").forEach((img) => {
        img.addEventListener("error", async () => {
          img.style.visibility = "hidden";
          const targetUid = img.dataset.popupImgUid || img.closest("[data-lb-uid]")?.dataset.lbUid || sel.uid;
          if (!targetUid || m._recoveredUids.has(targetUid) || !isCloudEnabled()) return;
          m._recoveredUids.add(targetUid);
          const fresh = await refreshListingMedia(targetUid);
          if (!fresh?.length) return;
          updateListingMedia(targetUid, fresh);
          const inGroup = group.find((it) => it.uid === targetUid);
          if (inGroup) inGroup.media = fresh;
          if (sel.uid === targetUid) sel.media = fresh;
          if (m.isPopupOpen()) {
            const curSel = markerActiveItem.get(m) || { mode: "item", item: anchor };
            const htmlNext = curSel.mode === "list"
              ? buildGroupListPopupHtml(group)
              : buildItemPopupHtml(curSel.item, group);
            m.setPopupContent(htmlNext);
            wirePopupEvents(m.getPopup()?.getElement());
          }
        }, { once: true });
      });
    };

    m.on("popupopen", (ev) => {
      wirePopupEvents(ev.popup.getElement());
    });

    for (const it of group) {
      markerByUid.set(it.uid, m);
    }
    markers.push(m);
  }

  clusterGroup.addLayers(markers);
}
