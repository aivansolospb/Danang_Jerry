// Modals: Detail Modal, Status & Dates Manager, Mobile Filters Bottom Sheet, Lightbox Gallery

import { CONFIG, FEATURE_DEFS } from "./config.js?v=20261206m";
import { getRoomLabel, t } from "./i18n.js?v=20261206m";
import { favs, getClientNote, isAdminMode, setClientNote, setListingEdit, state, toggleFavorite } from "./state.js?v=20261206m";
import {
  addDaysIso,
  addMonthsIso,
  endOfMonthIso,
  formatFullPriceVnd,
  formatPriceVnd,
  getListingByUid,
  getListingDisplayId,
  refreshListingFromEdits,
  updateListingMedia,
} from "./data.js?v=20261206m";
import { isCloudEnabled, refreshListingMedia } from "./cloud.js?v=20261206m";
import { hapticImpact, hapticNotification, setBackButton } from "./telegram.js?v=20261206m";
import { trackListingView } from "./analytics.js?v=20261206m";
import {
  buildCarouselHtml,
  buildContactBarHtml,
  buildFeaturesHtml,
  buildJerryContactUrl,
  buildStatusBadgeHtml,
  copyPhoneWithFeedback,
  escapeHtml,
  formatBeachDist,
  getFeatureDisplay,
  openJerryChat,
  safeHttpUrl,
  showToast,
  updateFavButtonEl,
  wireCarousel,
} from "./ui.js?v=20261206m";

const filtersDialog = document.getElementById("filtersDialog");
const statusDialog = document.getElementById("statusDialog");
const featureDialog = document.getElementById("featureDialog");
const areaDialog = document.getElementById("areaDialog");
const detailDialog = document.getElementById("detailDialog");
const lightboxDialog = document.getElementById("lightboxDialog");
const aboutDialog = document.getElementById("aboutDialog");
const guideDialog = document.getElementById("guideDialog");

let modalCallbacks = {};
let currentDetailUid = null;
let currentStatusUid = null;
let currentFeatureUid = null;
let currentAreaUid = null;
let currentGuideTab = "user";
let lbState = { item: null, idx: 0 };

function syncTelegramBackButton() {
  if (lightboxDialog?.open) {
    setBackButton(true, () => lightboxDialog.close());
  } else if (guideDialog?.open) {
    setBackButton(true, () => guideDialog.close());
  } else if (aboutDialog?.open) {
    setBackButton(true, () => aboutDialog.close());
  } else if (areaDialog?.open) {
    setBackButton(true, () => areaDialog.close());
  } else if (featureDialog?.open) {
    setBackButton(true, () => featureDialog.close());
  } else if (statusDialog?.open) {
    setBackButton(true, () => statusDialog.close());
  } else if (detailDialog?.open) {
    setBackButton(true, () => detailDialog.close());
  } else if (filtersDialog?.open) {
    setBackButton(true, () => filtersDialog.close());
  } else {
    setBackButton(false);
  }
}

// Fallback light-dismiss for browsers without <dialog closedby="any">
function setupDialogLightDismiss(dlg) {
  if (!dlg) return;
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e);
    });
    dlg.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e)) dlg.close();
    });
  }
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
    if (dlg === lightboxDialog) {
      const vid = document.getElementById("lbVideo");
      if (vid) {
        vid.pause();
        vid.removeAttribute("src");
      }
    }
    syncTelegramBackButton();
  });
}

/**
 * Shared Status & Dates + Realtor Note editor mounted in either Status Modal or Detail Modal.
 */
function mountStatusEditor(container, item, { closeDialog = null } = {}) {
  if (!container || !item) return;

  let draftStatus = item.status || "available";
  let draftAvailUntil = item.available_until || endOfMonthIso();
  let draftRentedUntil = item.rented_until || addMonthsIso(1);
  let draftNote = item.agent_note || "";

  const renderEditor = () => {
    const showAvailDate = draftStatus === "available_until";
    const showRentedDate = draftStatus === "rented";

    container.innerHTML = `
      <div class="status-editor">
        <div class="ctrl-label">${escapeHtml(t("statusSelectLabel"))}</div>
        <div class="status-options-grid">
          <button type="button" class="status-opt-btn" data-set-status="available" aria-pressed="${draftStatus === "available"}">
            <span class="status-dot dot-available"></span>
            <span>${escapeHtml(t("statusOptAvailable"))}</span>
          </button>
          <button type="button" class="status-opt-btn" data-set-status="available_until" aria-pressed="${draftStatus === "available_until"}">
            <span class="status-dot dot-available-until"></span>
            <span>${escapeHtml(t("statusOptUntil"))}</span>
          </button>
          <button type="button" class="status-opt-btn" data-set-status="rented" aria-pressed="${draftStatus === "rented"}">
            <span class="status-dot dot-rented"></span>
            <span>${escapeHtml(t("statusOptRented"))}</span>
          </button>
        </div>

        ${showAvailDate ? `
          <div class="date-controls-row">
            <label class="ctrl-label" for="statusAvailDate">${escapeHtml(t("dateUntilLabel"))}</label>
            <input id="statusAvailDate" class="date-input" type="date" value="${escapeHtml(draftAvailUntil)}">
          </div>
          <div class="preset-row">
            <button type="button" class="mini-btn" data-date-preset="eom">${escapeHtml(t("presetEndOfMonth"))}</button>
            <button type="button" class="mini-btn" data-date-preset="7d">${escapeHtml(t("presetPlus7d"))}</button>
            <button type="button" class="mini-btn" data-date-preset="14d">${escapeHtml(t("presetPlus14d"))}</button>
            <button type="button" class="mini-btn" data-date-preset="1m">${escapeHtml(t("presetPlus1m"))}</button>
          </div>
        ` : ""}

        ${showRentedDate ? `
          <div class="date-controls-row">
            <label class="ctrl-label" for="statusRentedDate">${escapeHtml(t("dateRentedLabel"))}</label>
            <input id="statusRentedDate" class="date-input" type="date" value="${escapeHtml(draftRentedUntil)}">
          </div>
          <div class="preset-row">
            <button type="button" class="mini-btn" data-date-preset="1m">${escapeHtml(t("presetPlus1m"))}</button>
            <button type="button" class="mini-btn" data-date-preset="3m">${escapeHtml(t("presetPlus3m"))}</button>
            <button type="button" class="mini-btn" data-date-preset="6m">${escapeHtml(t("presetPlus6m"))}</button>
            <button type="button" class="mini-btn" data-date-preset="1y">${escapeHtml(t("presetPlus1y"))}</button>
          </div>
        ` : ""}

        <div>
          <label class="ctrl-label" for="agentNoteInput" style="display:block;margin-block-end:0.3rem;">${escapeHtml(t("agentNoteLabel"))}</label>
          <textarea id="agentNoteInput" class="note-textarea" placeholder="${escapeHtml(t("agentNotePlaceholder"))}">${escapeHtml(draftNote)}</textarea>
        </div>

        <div class="editor-footer">
          <button type="button" class="icon-btn btn-tg" data-save-status>${escapeHtml(t("saveChanges"))}</button>
        </div>
      </div>
    `;

    container.querySelectorAll("[data-set-status]").forEach((btn) => {
      btn.addEventListener("click", () => {
        draftStatus = btn.dataset.setStatus;
        hapticImpact("light");
        renderEditor();
      });
    });

    const availInput = container.querySelector("#statusAvailDate");
    availInput?.addEventListener("change", (e) => {
      draftAvailUntil = e.target.value;
    });

    const rentedInput = container.querySelector("#statusRentedDate");
    rentedInput?.addEventListener("change", (e) => {
      draftRentedUntil = e.target.value;
    });

    container.querySelectorAll("[data-date-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.datePreset;
        let nextDate = endOfMonthIso();
        if (p === "7d") nextDate = addDaysIso(7);
        else if (p === "14d") nextDate = addDaysIso(14);
        else if (p === "1m") nextDate = addMonthsIso(1);
        else if (p === "3m") nextDate = addMonthsIso(3);
        else if (p === "6m") nextDate = addMonthsIso(6);
        else if (p === "1y") nextDate = addMonthsIso(12);

        if (draftStatus === "available_until") draftAvailUntil = nextDate;
        else if (draftStatus === "rented") draftRentedUntil = nextDate;
        hapticImpact("light");
        renderEditor();
      });
    });

    const noteEl = container.querySelector("#agentNoteInput");
    noteEl?.addEventListener("input", (e) => {
      draftNote = e.target.value;
    });

    container.querySelector("[data-save-status]")?.addEventListener("click", () => {
      setListingEdit(item.uid, {
        status: draftStatus,
        available_until: draftStatus === "available_until" ? (draftAvailUntil || null) : null,
        rented_until: draftStatus === "rented" ? (draftRentedUntil || null) : null,
        agent_note: draftNote.trim(),
      });
      refreshListingFromEdits(item.uid);
      hapticNotification("success");
      showToast(t("changesSaved"));
      modalCallbacks.onListingUpdated?.(item.uid);
      if (closeDialog?.open) closeDialog.close();
      else if (detailDialog?.open && currentDetailUid === item.uid) {
        renderDetailContent(getListingByUid(item.uid));
      }
    });
  };

  renderEditor();
}

export function openStatusModal(uid) {
  const item = getListingByUid(uid);
  if (!item || !statusDialog) return;
  currentStatusUid = uid;
  const titleEl = document.getElementById("statusDialogTitle");
  if (titleEl) {
    titleEl.textContent = `${getRoomLabel(item.room_type)} · ${formatPriceVnd(item)} — ${item.location}`;
  }
  const body = document.getElementById("statusDialogBody");
  mountStatusEditor(body, item, { closeDialog: statusDialog });
  if (!statusDialog.open) statusDialog.showModal();
  syncTelegramBackButton();
}

function renderDetailContent(item) {
  if (!item) return;
  const admin = isAdminMode();

  const titleEl = document.getElementById("modalTitle");
  if (titleEl) {
    const idPrefix = getListingDisplayId(item);
    titleEl.textContent = `${idPrefix ? `${idPrefix} · ` : ""}${getRoomLabel(item.room_type)} · ${formatPriceVnd(item)} VND — ${item.location}`;
  }

  const tgLink = document.getElementById("modalTgLink");
  if (tgLink) {
    if (admin) {
      const safeTg = safeHttpUrl(item.tg_link || item.tg_url);
      if (safeTg) {
        tgLink.href = safeTg;
        tgLink.style.display = "inline-flex";
      } else {
        tgLink.removeAttribute("href");
        tgLink.style.display = "none";
      }
      tgLink.textContent = "✈️ Telegram";
      tgLink.onclick = null;
    } else {
      const jUrl = buildJerryContactUrl(item);
      tgLink.href = jUrl;
      tgLink.style.display = "inline-flex";
      tgLink.textContent = `💬 ${t("messageBtn")}`;
      tgLink.onclick = (e) => {
        e.preventDefault();
        openJerryChat(item);
      };
    }
  }

  const mapLink = document.getElementById("modalMapLink");
  if (mapLink) {
    const safeMaps = safeHttpUrl(item.maps);
    if (safeMaps) {
      mapLink.href = safeMaps;
      mapLink.style.display = "inline-flex";
    } else {
      mapLink.removeAttribute("href");
      mapLink.style.display = "none";
    }
  }

  const favBtn = document.getElementById("modalFavBtn");
  if (favBtn) {
    updateFavButtonEl(favBtn, favs.has(item.uid), true);
  }

  // Swipeable Photo Carousel (uses automatic Worker media refresh on expired URLs; no t.me iframe so Desktop Mini App never redirects/closes)
  const carouselHost = document.getElementById("modalCarouselHost");
  const carouselHtml = buildCarouselHtml(item, { maxSlides: 24, extraClass: "detail-carousel" });
  const existingEmbedWrap = document.getElementById("modalTgEmbedWrap");
  if (existingEmbedWrap) existingEmbedWrap.remove();

  if (carouselHost) {
    if (carouselHtml) {
      carouselHost.innerHTML = carouselHtml;
      carouselHost.hidden = false;
      wireCarousel(carouselHost, {
        onSlideClick: (uid, idx) => openLightbox(uid, idx),
        onAllFailed: () => {
          carouselHost.innerHTML = "";
          carouselHost.hidden = true;
        },
      });
    } else {
      carouselHost.innerHTML = "";
      carouselHost.hidden = true;
    }
  }

  // Status & Note Panel (Admin: status + shared note; Client: read-only status + personal note)
  const statusPanel = document.getElementById("modalStatusPanel");
  if (statusPanel) {
    if (admin) {
      statusPanel.innerHTML = `
        <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;margin-block-end:0.45rem;">
          ${buildStatusBadgeHtml(item, false)}
        </div>
        <div id="detailStatusEditorMount"></div>
      `;
      mountStatusEditor(statusPanel.querySelector("#detailStatusEditorMount"), item);
    } else {
      const personalNote = getClientNote(item.uid);
      statusPanel.innerHTML = `
        <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;margin-block-end:0.45rem;">
          ${buildStatusBadgeHtml(item, false)}
        </div>
        <div class="status-editor">
          <label class="ctrl-label" for="clientNoteInput">${escapeHtml(t("clientNoteLabel"))}</label>
          <textarea id="clientNoteInput" class="note-textarea" placeholder="${escapeHtml(t("clientNotePlaceholder"))}">${escapeHtml(personalNote)}</textarea>
          <div class="editor-footer">
            <button type="button" class="icon-btn btn-tg" id="saveClientNoteBtn">${escapeHtml(t("saveChanges"))}</button>
          </div>
        </div>
      `;
      statusPanel.querySelector("#saveClientNoteBtn")?.addEventListener("click", () => {
        const val = statusPanel.querySelector("#clientNoteInput")?.value || "";
        setClientNote(item.uid, val);
        hapticNotification("success");
        showToast(t("noteSaved"));
        modalCallbacks.onListingUpdated?.(item.uid);
      });
    }
  }

  // Landlord Contact Panel (strictly Admin only)
  const contactPanel = document.getElementById("modalContactPanel");
  if (contactPanel) {
    if (admin) {
      contactPanel.innerHTML = buildContactBarHtml(item);
      contactPanel.querySelectorAll("[data-copy-phone]").forEach((btn) => {
        btn.addEventListener("click", () => {
          copyPhoneWithFeedback(btn.dataset.phoneDisplay, btn.dataset.copyPhone);
        });
      });
    } else {
      contactPanel.innerHTML = "";
    }
  }

  // Amenities Panel (Admin can add/edit; Client sees read-only if non-empty)
  const featuresPanel = document.getElementById("modalFeaturesPanel");
  if (featuresPanel) {
    const hasFeats = item.features && item.features.length > 0;
    if (admin || hasFeats) {
      featuresPanel.hidden = false;
      featuresPanel.innerHTML = `
        <div class="ctrl-label" style="margin-block-end:0.35rem">${escapeHtml(t("featuresLabel"))}</div>
        ${buildFeaturesHtml(item, admin)}
      `;
      if (admin) {
        featuresPanel.querySelector("[data-act='features']")?.addEventListener("click", () => {
          openFeatureModal(item.uid);
        });
      }
    } else {
      featuresPanel.hidden = true;
      featuresPanel.innerHTML = "";
    }
  }

  // Metadata KV Grid (no Source; Area is editable for Admin, read-only for Client if set)
  const kvs = [
    [t("kvDistrict"), item.district || "—"],
    [t("kvType"), getRoomLabel(item.room_type)],
    [t("kvPrice"), formatFullPriceVnd(item)],
    [t("kvTerm"), item.min_term ? t("termLabel", { n: item.min_term }) : t("termUnknown")],
    [t("kvBeach"), item._beach ? formatBeachDist(item._beach) : "—"],
    [t("kvDate"), item.date],
  ];
  let areaBoxHtml = "";
  if (admin) {
    const areaDisplay = item.area_m2 ? `${item.area_m2} m²` : t("areaUnknown");
    areaBoxHtml = `
      <button type="button" class="kv-box kv-box-btn" data-edit-area>
        <span>${escapeHtml(t("kvArea"))} ✏️</span>
        <strong class="${item.area_m2 ? "" : "kv-muted"}">${escapeHtml(areaDisplay)}</strong>
      </button>
    `;
  } else if (item.area_m2) {
    kvs.push([t("kvArea"), `${item.area_m2} m²`]);
  }
  const kvGrid = document.getElementById("modalKvGrid");
  if (kvGrid) {
    kvGrid.innerHTML = kvs
      .map(([k, v]) => `<div class="kv-box"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`)
      .join("") + areaBoxHtml;
    if (admin) {
      kvGrid.querySelector("[data-edit-area]")?.addEventListener("click", () => {
        openAreaModal(item.uid);
      });
    }
  }

  const rawTextEl = document.getElementById("modalRawText");
  if (rawTextEl) rawTextEl.textContent = item.text || "";
}

export function openDetailModal(uid) {
  const item = getListingByUid(uid);
  if (!item || !detailDialog) return;
  currentDetailUid = uid;
  state.selectedUid = uid;
  trackListingView(uid);
  renderDetailContent(item);
  if (!detailDialog.open) detailDialog.showModal();
  syncTelegramBackButton();
}

function renderLightbox() {
  const { item, idx } = lbState;
  if (!item?.media?.length) return;
  const m = item.media[idx];

  const idTag = getListingDisplayId(item);
  document.getElementById("lbTitle").textContent = `${idTag ? `${idTag} · ` : ""}${getRoomLabel(item.room_type)} · ${formatPriceVnd(item)} VND — ${item.location}`;
  document.getElementById("lbCounter").textContent = `${idx + 1} / ${item.media.length}`;
  const lbFavBtn = document.getElementById("lbFavBtn");
  if (lbFavBtn) {
    updateFavButtonEl(lbFavBtn, favs.has(item.uid), true);
  }
  const lbTg = document.getElementById("lbTgLink");
  if (lbTg) {
    if (isAdminMode()) {
      const safeTg = safeHttpUrl(item.tg_link || item.tg_url);
      if (safeTg) {
        lbTg.href = safeTg;
        lbTg.style.display = "inline-flex";
      } else {
        lbTg.removeAttribute("href");
        lbTg.style.display = "none";
      }
      lbTg.textContent = "✈️ Telegram";
      lbTg.onclick = null;
    } else {
      const jUrl = buildJerryContactUrl(item);
      lbTg.href = jUrl;
      lbTg.style.display = "inline-flex";
      lbTg.textContent = `💬 ${t("messageBtn")}`;
      lbTg.onclick = (e) => {
        e.preventDefault();
        openJerryChat(item);
      };
    }
  }

  const imgEl = document.getElementById("lbImg");
  const vidEl = document.getElementById("lbVideo");
  const videoBadge = document.getElementById("lbVideoBadge");

  const safeMp4 = safeHttpUrl(m.mp4);
  const safePhoto = safeHttpUrl(m.u);
  if (m.v && safeMp4 && vidEl) {
    if (imgEl) imgEl.hidden = true;
    vidEl.hidden = false;
    vidEl.poster = safePhoto;
    vidEl.src = safeMp4;
    if (videoBadge) videoBadge.hidden = true;
  } else {
    if (vidEl) {
      vidEl.pause();
      vidEl.removeAttribute("src");
      vidEl.hidden = true;
    }
    if (imgEl) {
      imgEl.hidden = false;
      imgEl.dataset.retried = "";
      imgEl.onerror = async () => {
        if (imgEl.dataset.retried === "1" || !isCloudEnabled()) return;
        imgEl.dataset.retried = "1";
        const fresh = await refreshListingMedia(item.uid);
        if (fresh?.length) {
          const updated = updateListingMedia(item.uid, fresh);
          if (updated && lbState.item?.uid === item.uid) {
            lbState.item = updated;
            renderLightbox();
          }
        }
      };
      if (safePhoto) imgEl.src = safePhoto;
      else imgEl.removeAttribute("src");
    }
    if (videoBadge) videoBadge.hidden = !m.v;
  }

  const dotsEl = document.getElementById("lbDots");
  dotsEl.innerHTML = item.media
    .map(
      (it, i) => {
        const dotImg = safeHttpUrl(it.u);
        if (!dotImg) return "";
        return `
        <button type="button" class="lb-dot-btn" data-dot-idx="${i}" aria-current="${i === idx}" aria-label="${escapeHtml(t("photoAria", { n: i + 1 }))}">
          <img src="${escapeHtml(dotImg)}" alt="" referrerpolicy="no-referrer">
        </button>
      `;
      }
    )
    .join("");
}

export function openLightbox(uid, idx = 0) {
  const item = getListingByUid(uid);
  if (!item?.media?.length || !lightboxDialog) return;
  lbState = { item, idx: Math.max(0, Math.min(idx, item.media.length - 1)) };
  trackListingView(uid);
  renderLightbox();
  if (!lightboxDialog.open) lightboxDialog.showModal();
  syncTelegramBackButton();
}

function stepLightbox(delta) {
  if (!lbState.item?.media?.length) return;
  const n = lbState.item.media.length;
  lbState.idx = (lbState.idx + delta + n) % n;
  hapticImpact("light");
  renderLightbox();
}

export function openFiltersSheet() {
  if (!filtersDialog) return;
  if (!filtersDialog.open) filtersDialog.showModal();
  syncTelegramBackButton();
}

export function openFeatureModal(uid) {
  const item = getListingByUid(uid);
  if (!item || !featureDialog) return;
  currentFeatureUid = uid;

  const titleEl = document.getElementById("featureDialogTitle");
  if (titleEl) {
    titleEl.textContent = `${t("featureModalTitle")} · ${formatPriceVnd(item)}`;
  }

  const body = document.getElementById("featureDialogBody");
  if (!body) return;

  const renderFeatureEditor = () => {
    const fresh = getListingByUid(uid);
    const activeSet = new Set(fresh?.features || []);
    const customFeats = [...activeSet].filter((k) => !FEATURE_DEFS.some((d) => d.id === k));

    const presetChips = FEATURE_DEFS.map((f) => {
      const active = activeSet.has(f.id);
      return `<button type="button" class="chip" data-toggle-feat="${escapeHtml(f.id)}" aria-pressed="${active}">${f.icon} ${escapeHtml(t(f.i18nKey))}</button>`;
    }).join("");

    const customChips = customFeats
      .map((val) => {
        const { icon, label } = getFeatureDisplay(val);
        return `<button type="button" class="chip" data-remove-custom="${escapeHtml(val)}" aria-pressed="true">${icon} ${escapeHtml(label)} ✕</button>`;
      })
      .join("");

    body.innerHTML = `
      <div class="status-editor">
        <div class="ctrl-group">${presetChips}</div>
        ${customChips ? `<div class="ctrl-group">${customChips}</div>` : ""}
        <form id="customFeatForm" style="display:flex;gap:0.4rem;align-items:center;">
          <input id="customFeatInput" class="input-sm" type="text" style="flex:1;min-width:0;" placeholder="${escapeHtml(t("customFeaturePlaceholder"))}">
          <button type="submit" class="icon-btn btn-tg">${escapeHtml(t("addCustomBtn"))}</button>
        </form>
      </div>
    `;

    const saveFeatures = (nextList) => {
      setListingEdit(uid, { features: nextList });
      refreshListingFromEdits(uid);
      hapticImpact("light");
      modalCallbacks.onListingUpdated?.(uid);
      if (detailDialog?.open && currentDetailUid === uid) {
        renderDetailContent(getListingByUid(uid));
      }
      renderFeatureEditor();
    };

    body.querySelectorAll("[data-toggle-feat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.toggleFeat;
        const next = new Set(getListingByUid(uid)?.features || []);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        saveFeatures([...next]);
      });
    });

    body.querySelectorAll("[data-remove-custom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.removeCustom;
        const next = (getListingByUid(uid)?.features || []).filter((x) => x !== key);
        saveFeatures(next);
      });
    });

    body.querySelector("#customFeatForm")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = body.querySelector("#customFeatInput");
      const val = inp?.value.trim();
      if (!val) return;
      const next = new Set(getListingByUid(uid)?.features || []);
      next.add(val);
      hapticNotification("success");
      saveFeatures([...next]);
    });
  };

  renderFeatureEditor();
  if (!featureDialog.open) featureDialog.showModal();
  syncTelegramBackButton();
}

export function openAreaModal(uid) {
  const item = getListingByUid(uid);
  if (!item || !areaDialog) return;
  currentAreaUid = uid;

  const titleEl = document.getElementById("areaDialogTitle");
  if (titleEl) {
    titleEl.textContent = `${t("areaModalTitle")} · ${formatPriceVnd(item)}`;
  }

  const body = document.getElementById("areaDialogBody");
  if (!body) return;

  const currentVal = item.area_m2 ?? "";
  const presets = ["~25", "~35", "~45", "~55", "~70", "~90", "~120"];

  body.innerHTML = `
    <div class="status-editor">
      <label class="ctrl-label" for="areaInput">${escapeHtml(t("areaInputLabel"))}</label>
      <form id="areaEditForm" style="display:flex;gap:0.4rem;align-items:center;">
        <input id="areaInput" class="input-sm" type="text" style="flex:1;min-width:0;" value="${escapeHtml(currentVal)}" placeholder="${escapeHtml(t("areaInputPlaceholder"))}">
        <button type="submit" class="icon-btn btn-tg">${escapeHtml(t("saveChanges"))}</button>
      </form>
      <div class="preset-row">
        ${presets.map((p) => `<button type="button" class="mini-btn" data-area-preset="${p}">${p} m²</button>`).join("")}
        <button type="button" class="mini-btn" data-area-clear>${escapeHtml(t("areaClear"))}</button>
      </div>
    </div>
  `;

  const saveArea = (val) => {
    const cleaned = val === null || val === "" ? null : String(val).trim();
    const numeric = cleaned && /^\d+$/.test(cleaned) ? Number(cleaned) : cleaned;
    setListingEdit(uid, { area_m2: numeric });
    refreshListingFromEdits(uid);
    hapticNotification("success");
    modalCallbacks.onListingUpdated?.(uid);
    if (detailDialog?.open && currentDetailUid === uid) {
      renderDetailContent(getListingByUid(uid));
    }
    if (areaDialog.open) areaDialog.close();
  };

  body.querySelector("#areaEditForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = body.querySelector("#areaInput")?.value || "";
    saveArea(val);
  });

  body.querySelectorAll("[data-area-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      saveArea(btn.dataset.areaPreset);
    });
  });

  body.querySelector("[data-area-clear]")?.addEventListener("click", () => {
    saveArea(null);
  });

  if (!areaDialog.open) areaDialog.showModal();
  syncTelegramBackButton();
}

export function renderAboutContent() {
  const body = document.getElementById("aboutDialogBody");
  if (!body) return;
  const jerryUrl = `https://t.me/${CONFIG.jerryTelegram}`;
  const devUrl = "https://t.me/AI_vansolo";
  const modeLabel = isAdminMode() ? t("aboutModeAdmin") : t("aboutModeClient");

  body.innerHTML = `
    <div class="about-card">
      <div class="about-hero">
        <h3>🏠 ${escapeHtml(t("aboutAppName"))}</h3>
        <p>${escapeHtml(t("aboutAppDesc"))}</p>
      </div>

      <div class="about-rows">
        <div class="about-row">
          <div class="about-row-meta">
            <span class="about-row-label">${escapeHtml(t("aboutRealtorLabel"))}</span>
            <strong>${escapeHtml(t("aboutJerryRole"))}</strong>
          </div>
          <a class="icon-btn btn-tg" href="${escapeHtml(jerryUrl)}" target="_blank" rel="noopener" data-about-tg="${escapeHtml(jerryUrl)}">💬 @${escapeHtml(CONFIG.jerryTelegram)}</a>
        </div>

        <div class="about-row">
          <div class="about-row-meta">
            <span class="about-row-label">${escapeHtml(t("aboutDevLabel"))}</span>
            <strong>@AI_vansolo</strong>
            <span class="about-row-sub">${escapeHtml(t("aboutDevRole"))}</span>
          </div>
          <a class="icon-btn" href="${devUrl}" target="_blank" rel="noopener" data-about-tg="${devUrl}">✈️ @AI_vansolo</a>
        </div>
      </div>

      <div class="about-footer-meta">
        <span>${escapeHtml(t("aboutModeLabel"))}: <strong>${escapeHtml(modeLabel)}</strong></span>
        <span>${escapeHtml(t("aboutLangHint"))}</span>
      </div>
    </div>
  `;

  body.querySelectorAll("[data-about-tg]").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      hapticImpact("light");
      openTelegramUrl(link.dataset.aboutTg);
    });
  });
}

export function openAboutModal() {
  if (!aboutDialog) return;
  renderAboutContent();
  if (!aboutDialog.open) aboutDialog.showModal();
  syncTelegramBackButton();
}

function renderGuideSectionsHtml(blocks) {
  return `<div class="guide-sections">${blocks
    .map((b) => {
      if (Array.isArray(b.items)) {
        const isDotList = b.items.some((it) => it && typeof it === "object" && it.dot);
        const lis = b.items
          .map((li) => {
            if (li && typeof li === "object" && li.dot) {
              return `<li class="guide-color-row"><span class="guide-color-dot" style="background:${escapeHtml(li.dot)}"></span><span>${escapeHtml(li.text)}</span></li>`;
            }
            return `<li>${escapeHtml(li)}</li>`;
          })
          .join("");
        return `<div class="guide-block"><h3>${escapeHtml(b.title)}</h3><ul class="${isDotList ? "guide-color-list" : ""}">${lis}</ul></div>`;
      }
      return `<div class="guide-block"><h3>${escapeHtml(b.title)}</h3><p>${escapeHtml(b.text)}</p></div>`;
    })
    .join("")}</div>`;
}

export function renderGuideContent() {
  const body = document.getElementById("guideDialogBody");
  const titleEl = document.getElementById("guideDialogTitle");
  if (!body) return;

  const admin = isAdminMode();
  if (!admin && currentGuideTab === "admin") {
    currentGuideTab = "user";
  }

  if (titleEl) {
    titleEl.textContent = admin && currentGuideTab === "admin" ? t("guideTabAdmin").replace(/^🛠\s*/, "") : t("guideTitle");
  }

  const tabsHtml = admin
    ? `
      <div class="guide-tabs" role="tablist">
        <button type="button" class="guide-tab-btn" data-guide-tab="user" role="tab" aria-selected="${currentGuideTab === "user"}">${escapeHtml(t("guideTabUser"))}</button>
        <button type="button" class="guide-tab-btn" data-guide-tab="admin" role="tab" aria-selected="${currentGuideTab === "admin"}">${escapeHtml(t("guideTabAdmin"))}</button>
      </div>
    `
    : "";

  const userBlocks = [
    { title: t("guideUserMapTitle"), items: t("guideUserMapItems") },
    { title: t("guideUserColorsTitle"), items: t("guideUserColorsItems") },
    { title: t("guideUserStackTitle"), items: t("guideUserStackItems") },
    { title: t("guideUserSearchTitle"), items: t("guideUserSearchItems") },
    { title: t("guideUserSaveTitle"), items: t("guideUserSaveItems") },
    { title: t("guideUserAdminCapabilitiesTitle"), text: t("guideUserAdminCapabilitiesText") },
  ];

  const adminBlocks = [
    { title: t("guideAdminRoleTitle"), items: t("guideAdminRoleItems") },
    { title: t("guideAdminStatusTitle"), items: t("guideAdminStatusItems") },
    { title: t("guideAdminEditTitle"), items: t("guideAdminEditItems") },
    { title: t("guideAdminSearchTitle"), items: t("guideAdminSearchItems") },
    { title: t("guideAdminBotTitle"), items: t("guideAdminBotItems") },
    { title: t("guideAdminCmdsTitle"), items: t("guideAdminCmdsItems") },
  ];

  const activeBlocks = admin && currentGuideTab === "admin" ? adminBlocks : userBlocks;
  body.innerHTML = `${tabsHtml}${renderGuideSectionsHtml(activeBlocks)}`;

  body.querySelectorAll("[data-guide-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentGuideTab = btn.dataset.guideTab === "admin" && isAdminMode() ? "admin" : "user";
      hapticImpact("light");
      renderGuideContent();
    });
  });
}

export function openGuideModal(tab = "user") {
  if (!guideDialog) return;
  currentGuideTab = tab === "admin" && isAdminMode() ? "admin" : "user";
  renderGuideContent();
  if (!guideDialog.open) guideDialog.showModal();
  syncTelegramBackButton();
}

export function refreshOpenModals() {
  if (detailDialog?.open && currentDetailUid) {
    renderDetailContent(getListingByUid(currentDetailUid));
  }
  if (statusDialog?.open && currentStatusUid) {
    openStatusModal(currentStatusUid);
  }
  if (featureDialog?.open && currentFeatureUid) {
    openFeatureModal(currentFeatureUid);
  }
  if (areaDialog?.open && currentAreaUid) {
    openAreaModal(currentAreaUid);
  }
  if (lightboxDialog?.open) {
    renderLightbox();
  }
  if (aboutDialog?.open) {
    renderAboutContent();
  }
  if (guideDialog?.open) {
    renderGuideContent();
  }
}

export function initModals(callbacks = {}) {
  modalCallbacks = callbacks;

  [filtersDialog, statusDialog, featureDialog, areaDialog, detailDialog, lightboxDialog, aboutDialog, guideDialog].forEach(setupDialogLightDismiss);

  document.getElementById("modalFavBtn")?.addEventListener("click", () => {
    if (!currentDetailUid) return;
    hapticImpact("light");
    const isFav = toggleFavorite(currentDetailUid);
    updateFavButtonEl(document.getElementById("modalFavBtn"), isFav, true);
    if (lightboxDialog?.open && lbState.item?.uid === currentDetailUid) {
      updateFavButtonEl(document.getElementById("lbFavBtn"), isFav, true);
    }
    modalCallbacks.onListingUpdated?.(currentDetailUid);
  });

  document.getElementById("lbFavBtn")?.addEventListener("click", () => {
    const uid = lbState.item?.uid;
    if (!uid) return;
    hapticImpact("light");
    const isFav = toggleFavorite(uid);
    updateFavButtonEl(document.getElementById("lbFavBtn"), isFav, true);
    if (detailDialog?.open && currentDetailUid === uid) {
      updateFavButtonEl(document.getElementById("modalFavBtn"), isFav, true);
    }
    modalCallbacks.onListingUpdated?.(uid);
  });

  document.getElementById("modalZoomBtn")?.addEventListener("click", () => {
    if (!currentDetailUid) return;
    const uid = currentDetailUid;
    detailDialog?.close();
    modalCallbacks.onZoomToListing?.(uid);
  });

  document.getElementById("lbPrev")?.addEventListener("click", () => stepLightbox(-1));
  document.getElementById("lbNext")?.addEventListener("click", () => stepLightbox(1));

  document.getElementById("lbDots")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-dot-idx]");
    if (!b) return;
    lbState.idx = Number(b.dataset.dotIdx);
    renderLightbox();
  });

  document.addEventListener("keydown", (e) => {
    if (!lightboxDialog?.open) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepLightbox(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepLightbox(1);
    }
  });

  // Touch swipe inside Lightbox stage
  const lbStage = document.getElementById("lbStage");
  if (lbStage) {
    let touchStartX = 0;
    let touchActive = false;
    lbStage.addEventListener("touchstart", (e) => {
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchActive = true;
      }
    }, { passive: true });
    lbStage.addEventListener("touchend", (e) => {
      if (!touchActive) return;
      touchActive = false;
      const dx = e.changedTouches[0].clientX - touchStartX;
      if (Math.abs(dx) > 40) {
        stepLightbox(dx < 0 ? 1 : -1);
      }
    }, { passive: true });
  }
}
