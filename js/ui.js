// UI rendering: Realtor cards, swipeable photo carousel, status badges, contact bar, mobile bottom sheet, toast

import { CONFIG, FEATURE_DEFS } from "./config.js?v=20261206m";
import { getRoomLabel, t } from "./i18n.js?v=20261206m";
import { favs, getClientNote, getEditedCount, isAdminMode, state } from "./state.js?v=20261206m";
import { daysUntilDate, formatPriceVnd, getListingDisplayId, isFreeingSoon, updateListingMedia } from "./data.js?v=20261206m";
import { isCloudEnabled, refreshListingMedia } from "./cloud.js?v=20261206m";
import { hapticImpact, hapticNotification, openTelegramUrl } from "./telegram.js?v=20261206m";
import { trackListingLead } from "./analytics.js?v=20261206m";

export function buildJerryContactUrl(item) {
  const appLink = CONFIG.botUsername && item?.uid
    ? `https://t.me/${CONFIG.botUsername}?startapp=${encodeURIComponent(item.uid)}`
    : (item.tg_link || item.tg_url || "");
  const msg = t("jerryGreeting", {
    id: getListingDisplayId(item),
    room: getRoomLabel(item.room_type),
    price: formatPriceVnd(item),
    location: item.location || "Da Nang",
    tg: appLink,
  })
    .replace(/:\s*$/, "")
    .trim();
  return `https://t.me/${CONFIG.jerryTelegram}?text=${encodeURIComponent(msg)}`;
}

export function openJerryChat(item) {
  if (!item) return;
  trackListingLead(item.uid);
  openTelegramUrl(buildJerryContactUrl(item));
}

let toastTimer = null;

export function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

export function safeHttpUrl(raw, fallback = "") {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : fallback;
  } catch {
    return fallback;
  }
}

export function showToast(message) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

export async function copyPhoneWithFeedback(phoneDisplay, copyValue) {
  try {
    await navigator.clipboard.writeText(copyValue);
  } catch {
    const tmp = document.createElement("textarea");
    tmp.value = copyValue;
    tmp.style.position = "fixed";
    tmp.style.opacity = "0";
    document.body.appendChild(tmp);
    tmp.select();
    document.execCommand("copy");
    tmp.remove();
  }
  hapticNotification("success");
  showToast(t("phoneCopied", { phone: phoneDisplay }));
}

export function formatBeachDist(beach) {
  if (!beach) return "";
  let distStr;
  if (beach.meters < 1000) {
    const low = Math.max(50, Math.floor(beach.meters / 50) * 50);
    const high = low + 50;
    distStr = t("metersRange", { low, high });
  } else {
    const km = (Math.round((beach.meters / 1000) * 10) / 10).toFixed(1);
    distStr = t("kmShort", { km });
  }
  return t("beachDist", { dist: distStr, beach: beach.name });
}

const FEATURE_BY_ID = new Map(FEATURE_DEFS.map((f) => [f.id, f]));

export function getFeatureDisplay(featKey) {
  const def = FEATURE_BY_ID.get(featKey);
  if (def) {
    return { icon: def.icon, label: t(def.i18nKey), isCustom: false };
  }
  return { icon: "✨", label: featKey, isCustom: true };
}

export function buildFeaturesHtml(item, showAddBtn = true) {
  const feats = item.features || [];
  const pills = feats
    .map((key) => {
      const { icon, label, isCustom } = getFeatureDisplay(key);
      return `<span class="feature-pill${isCustom ? " feature-pill-custom" : ""}">${icon} ${escapeHtml(label)}</span>`;
    })
    .join("");
  const addBtn = showAddBtn
    ? `<button type="button" class="feature-add-btn" data-act="features" title="${escapeHtml(t("featureModalTitle"))}">${escapeHtml(t("addFeatureBtn"))}</button>`
    : "";
  return `<div class="feature-pills">${pills}${addBtn}</div>`;
}

export function buildStatusBadgeHtml(item, clickable = true) {
  const tag = clickable ? "button" : "span";
  const attrs = clickable ? `type="button" data-act="status"` : "";
  let dotCls = "dot-available";
  let text = t("statusAvailable");

  if (item.status === "available_until") {
    dotCls = "dot-available-until";
    text = item.available_until
      ? t("statusAvailableUntil", { date: item.available_until })
      : t("statusAvailable");
  } else if (item.status === "rented") {
    dotCls = "dot-rented";
    text = item.rented_until
      ? t("statusRentedUntil", { date: item.rented_until })
      : t("statusRented");
  }

  let soonPill = "";
  if (isFreeingSoon(item)) {
    const days = daysUntilDate(item.rented_until);
    const soonText = days !== null && days >= 0
      ? t("statusSoonBadge", { days })
      : t("statusDueBadge");
    soonPill = `<span class="status-badge status-soon-pill">⏳ ${escapeHtml(soonText)}</span>`;
  }

  return `
    <${tag} ${attrs} class="status-badge status-${escapeHtml(item.status)}">
      <span class="status-dot ${dotCls}"></span>
      <span>${escapeHtml(text)}</span>
    </${tag}>
    ${soonPill}
  `;
}

export function buildContactBarHtml(item) {
  const phone = item._phone;
  if (!phone) return "";

  const roomLabel = getRoomLabel(item.room_type);
  const priceStr = formatPriceVnd(item);
  const waText = encodeURIComponent(
    t("waGreeting", {
      room: roomLabel,
      location: item.location || "Da Nang",
      price: priceStr,
      tg: item.tg_link || item.tg_url || "",
    })
  );

  return `
    <div class="contact-bar" data-stop-card="true">
      <span class="contact-phone">📞 ${escapeHtml(phone.display)}</span>
      <button type="button" class="contact-btn" data-copy-phone="+${escapeHtml(phone.intl84)}" data-phone-display="${escapeHtml(phone.display)}">📋 ${escapeHtml(t("copyPhone"))}</button>
      <a class="contact-btn" href="${escapeHtml(phone.telHref)}">📞 ${escapeHtml(t("callPhone"))}</a>
      <a class="contact-btn contact-btn-zalo" href="${escapeHtml(phone.zaloHref)}" target="_blank" rel="noopener">💬 ${escapeHtml(t("zaloBtn"))}</a>
      <a class="contact-btn contact-btn-wa" href="${escapeHtml(phone.waBaseHref)}?text=${waText}" target="_blank" rel="noopener">💬 ${escapeHtml(t("waBtn"))}</a>
    </div>
  `;
}

export function buildThumbGridHtml(item, maxShow = 8) {
  const media = item.media || [];
  if (!media.length) return "";
  const shown = media.slice(0, maxShow);
  const rest = media.length - shown.length;
  return `<div class="thumb-strip">${shown
    .map((m, idx) => {
      const imgUrl = safeHttpUrl(m.u);
      if (!imgUrl) return "";
      const extra = idx === shown.length - 1 && rest > 0
        ? `<span class="thumb-more">+${rest}</span>`
        : "";
      const vTag = m.v && !extra ? `<span class="thumb-video-tag">▶</span>` : "";
      return `<button type="button" class="thumb-btn" data-lb-uid="${escapeHtml(item.uid)}" data-lb-idx="${idx}" aria-label="${escapeHtml(t("nextPhoto"))} ${idx + 1}">
        <img src="${escapeHtml(imgUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">
        ${vTag}${extra}
      </button>`;
    })
    .join("")}</div>`;
}

export function updateFavButtonEl(btn, isFav, withLabel = true) {
  if (!btn) return;
  btn.classList.toggle("fav-active", isFav);
  btn.setAttribute("aria-pressed", String(isFav));
  btn.setAttribute("aria-label", t(isFav ? "inFav" : "addFav"));
  btn.textContent = withLabel ? `❤️ ${t(isFav ? "inFav" : "addFav")}` : "❤️";
}

function buildCarouselInnerHtml(media, uid, location, maxSlides) {
  const shown = media.slice(0, Math.min(media.length, maxSlides));
  const hasVideo = media.some((m) => m.v);
  const dotCount = Math.min(shown.length, 8);

  const slidesHtml = shown
    .map((m, idx) => {
      const imgUrl = safeHttpUrl(m.u);
      if (!imgUrl) return "";
      return `
      <button type="button" class="carousel-slide" data-lb-uid="${escapeHtml(uid)}" data-lb-idx="${idx}" aria-label="${escapeHtml(location || "")} ${idx + 1}/${media.length}">
        <img src="${escapeHtml(imgUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">
      </button>
    `;
    })
    .join("");

  const dotsHtml = shown.length > 1
    ? `<div class="carousel-dots">${Array.from({ length: dotCount }, (_, i) =>
        `<span class="carousel-dot${i === 0 ? " is-active" : ""}"></span>`
      ).join("")}</div>`
    : "";

  const navHtml = shown.length > 1
    ? `<button type="button" class="carousel-nav carousel-prev" data-carousel-dir="-1" aria-label="${escapeHtml(t("prevPhoto"))}">‹</button>
       <button type="button" class="carousel-nav carousel-next" data-carousel-dir="1" aria-label="${escapeHtml(t("nextPhoto"))}">›</button>`
    : "";

  return `
    <div class="carousel-track">${slidesHtml}</div>
    ${hasVideo ? `<span class="carousel-video-badge">▶ ${escapeHtml(t("videoTag"))}</span>` : ""}
    <span class="carousel-counter">1 / ${media.length}</span>
    ${navHtml}
    ${dotsHtml}
  `;
}

export function buildCarouselHtml(item, { maxSlides = 10, extraClass = "" } = {}) {
  const media = item.media || [];
  if (!media.length) return "";
  const cls = extraClass ? `card-carousel ${extraClass}` : "card-carousel";
  return `
    <div class="${cls}" data-uid="${escapeHtml(item.uid)}" data-max-slides="${maxSlides}" data-loc="${escapeHtml(item.location || "")}" data-total-media="${media.length}">
      ${buildCarouselInnerHtml(media, item.uid, item.location || "", maxSlides)}
    </div>
  `;
}

export function wireCarousel(container, { onSlideClick = null, onAllFailed = null } = {}) {
  if (!container) return;
  const carouselEl = container.classList?.contains("card-carousel") ? container : container.querySelector(".card-carousel");
  const track = carouselEl?.querySelector(".carousel-track");
  if (!carouselEl || !track) return;

  const counterEl = carouselEl.querySelector(".carousel-counter");
  const dots = carouselEl.querySelectorAll(".carousel-dot");
  const totalMedia = Number(carouselEl.dataset.totalMedia || 1);
  const uid = carouselEl.dataset.uid || "";
  const maxSlides = Number(carouselEl.dataset.maxSlides || 10);
  const loc = carouselEl.dataset.loc || "";

  track.addEventListener("scroll", () => {
    const width = track.clientWidth || 1;
    const idx = Math.round(track.scrollLeft / width);
    if (counterEl) counterEl.textContent = `${Math.min(idx + 1, totalMedia)} / ${totalMedia}`;
    dots.forEach((d, di) => d.classList.toggle("is-active", di === Math.min(idx, dots.length - 1)));
  }, { passive: true });

  carouselEl.querySelectorAll("[data-carousel-dir]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const dir = Number(btn.dataset.carouselDir);
      track.scrollBy({ left: dir * track.clientWidth, behavior: "smooth" });
    });
  });

  if (onSlideClick) {
    carouselEl.querySelectorAll("[data-lb-uid]").forEach((btn) => {
      btn.addEventListener("click", () => onSlideClick(btn.dataset.lbUid, Number(btn.dataset.lbIdx)));
    });
  }

  let failedCount = 0;
  let recoveryRequested = false;
  const imgs = track.querySelectorAll("img");
  imgs.forEach((img) => {
    img.addEventListener("error", async () => {
      img.style.visibility = "hidden";
      if (!recoveryRequested && carouselEl.dataset.mediaRecovered !== "1" && uid && isCloudEnabled()) {
        recoveryRequested = true;
        carouselEl.dataset.mediaRecovered = "1";
        const freshMedia = await refreshListingMedia(uid);
        if (freshMedia?.length) {
          updateListingMedia(uid, freshMedia);
          carouselEl.dataset.totalMedia = String(freshMedia.length);
          carouselEl.innerHTML = buildCarouselInnerHtml(freshMedia, uid, loc, maxSlides);
          wireCarousel(carouselEl, { onSlideClick, onAllFailed });
          return;
        }
      }
      if (!img.isConnected) return;
      img.closest(".carousel-slide")?.remove();
      failedCount += 1;
      if (failedCount >= imgs.length) {
        onAllFailed?.();
      }
    }, { once: true });
  });
}

function getRoomBadgeClass(roomType) {
  if (roomType === "Studio" || roomType === "Other") return "badge-studio";
  if (roomType === "House/Villa") return "badge-house";
  if (roomType !== "1BR") return "badge-2br";
  return "badge-1br";
}

function createCardElement(item) {
  const card = document.createElement("article");
  const isRented = item.status === "rented";
  card.className = "card"
    + (state.selectedUid === item.uid ? " is-selected" : "")
    + (isRented ? " is-rented" : "");
  card.dataset.uid = item.uid;

  const badgeCls = getRoomBadgeClass(item.room_type);
  const meta = [`📅 ${item.date}`];
  if (item._beach) {
    meta.push(`<span class="beach-pill">🏖 ${escapeHtml(formatBeachDist(item._beach))}</span>`);
  }
  if (item.min_term) {
    meta.push(`📆 ${escapeHtml(t("termLabel", { n: item.min_term }))}`);
  }
  if (item.area_m2) {
    meta.push(`📐 ${escapeHtml(item.area_m2)} m²`);
  }

  const admin = isAdminMode();
  const isFav = favs.has(item.uid);
  const displayNote = admin ? item.agent_note : getClientNote(item.uid);
  const noteHtml = displayNote
    ? `<div class="agent-note-preview">📝 ${escapeHtml(displayNote)}</div>`
    : "";

  const safeTgUrl = safeHttpUrl(item.tg_link || item.tg_url);
  const contactActionBtn = admin
    ? (safeTgUrl ? `<a class="mini-btn" href="${escapeHtml(safeTgUrl)}" target="_blank" rel="noopener noreferrer">✈️ ${escapeHtml(t("actTg"))}</a>` : "")
    : `<button type="button" class="mini-btn btn-tg" data-act="message-jerry">💬 ${escapeHtml(t("messageBtn"))}</button>`;

  const displayId = getListingDisplayId(item);

  card.innerHTML = `
    <div class="card-top">
      <span class="badge ${badgeCls}">${escapeHtml(getRoomLabel(item.room_type))}</span>
      ${item.district ? `<span class="badge">📍 ${escapeHtml(item.district)}</span>` : ""}
      ${displayId ? `<span class="badge badge-id">${escapeHtml(displayId)}</span>` : ""}
      <span class="price">${escapeHtml(formatPriceVnd(item))} VND</span>
    </div>
    <div class="card-status-row">
      ${buildStatusBadgeHtml(item, admin)}
    </div>
    <div class="card-loc">${escapeHtml(item.location)}</div>
    ${buildCarouselHtml(item)}
    <div class="card-meta">${meta.map((m) => `<span>${m}</span>`).join("")}</div>
    ${(admin || (item.features && item.features.length)) ? buildFeaturesHtml(item, admin) : ""}
    ${noteHtml}
    ${admin ? buildContactBarHtml(item) : ""}
    <div class="card-actions">
      <button type="button" class="mini-btn" data-act="open">📄 ${escapeHtml(t("actDetails"))}</button>
      <button type="button" class="mini-btn ${isFav ? "fav-active" : ""}" data-act="fav" aria-pressed="${isFav}" aria-label="${escapeHtml(t(isFav ? "inFav" : "addFav"))}">❤️</button>
      <button type="button" class="mini-btn" data-act="zoom">📍 ${escapeHtml(t("actMap"))}</button>
      ${contactActionBtn}
    </div>
  `;

  wireCarousel(card, {
    onAllFailed: () => {
      const box = card.querySelector(".card-carousel");
      if (box) {
        box.innerHTML = `<button type="button" class="mini-btn" data-act="open" style="margin:auto;display:flex;">📄 ${escapeHtml(t("actDetails"))}</button>`;
        box.style.display = "grid";
        box.style.placeItems = "center";
        box.style.aspectRatio = "auto";
        box.style.padding = "0.75rem";
      }
    },
  });

  return card;
}

export function renderCards(filteredItems, totalCount, onLoadMore) {
  const freeCount = filteredItems.filter((x) => x.status !== "rented").length;
  const avg = filteredItems.length
    ? (filteredItems.reduce((sum, x) => sum + (x.price_m || 0), 0) / filteredItems.length).toFixed(1)
    : "0";

  const statsEl = document.getElementById("statsPill");
  if (statsEl) {
    statsEl.textContent = t("statsSummary", {
      shown: filteredItems.length,
      total: totalCount,
      free: freeCount,
      avg,
    });
  }

  const summaryEl = document.getElementById("listSummary");
  if (summaryEl) {
    summaryEl.textContent = t("listSummary", { count: filteredItems.length });
  }

  const listEl = document.getElementById("cardsList");
  if (!listEl) return;

  if (filteredItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = t("emptyResults");
    listEl.replaceChildren(empty);
    return;
  }

  const slice = filteredItems.slice(0, state.renderLimit);
  const frag = document.createDocumentFragment();
  for (const item of slice) {
    frag.appendChild(createCardElement(item));
  }

  if (filteredItems.length > state.renderLimit) {
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "load-more-btn";
    moreBtn.textContent = t("showMore", { left: filteredItems.length - state.renderLimit });
    moreBtn.addEventListener("click", () => {
      state.renderLimit += CONFIG.renderBatchSize;
      onLoadMore?.();
    });
    frag.appendChild(moreBtn);
  }

  listEl.replaceChildren(frag);
}

export function populateSourceChips(sourceCounts) {
  const hideSingle = sourceCounts.length <= 1;
  const containers = [
    document.getElementById("mobileSourceGroup"),
  ].filter(Boolean);

  for (const container of containers) {
    const section = container.closest(".filter-section");
    if (hideSingle) {
      container.hidden = true;
      if (section) section.hidden = true;
      continue;
    }
    container.hidden = false;
    if (section) section.hidden = false;

    container.replaceChildren();

    for (const [src, cnt] of sourceCounts) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip";
      btn.dataset.source = src;
      btn.setAttribute("aria-pressed", String(state.sources.has(src)));
      const cntSpan = document.createElement("span");
      cntSpan.className = "chip-cnt";
      cntSpan.textContent = String(cnt);
      btn.append(document.createTextNode(src + " "), cntSpan);
      container.appendChild(btn);
    }
  }
}

export function syncFilterUI() {
  document.querySelectorAll("[data-status-filter]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.statusFilter === btn.dataset.statusFilter));
  });

  const favBtn = document.getElementById("favOnlyBtn");
  if (favBtn) favBtn.setAttribute("aria-pressed", String(state.favOnly));

  document.querySelectorAll("[data-room]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.rooms.has(btn.dataset.room)));
  });
  document.querySelectorAll("[data-source]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.sources.has(btn.dataset.source)));
  });
  document.querySelectorAll("[data-maxp]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.maxPrice === Number(btn.dataset.maxp)));
  });
  document.querySelectorAll("[data-beach]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.maxBeachMeters === Number(btn.dataset.beach)));
  });
  document.querySelectorAll("[data-term]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.maxMinTerm === Number(btn.dataset.term)));
  });

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val ?? "";
  };
  setVal("mobileMinPrice", state.minPrice);
  setVal("mobileMaxPrice", state.maxPrice);
  setVal("searchInput", state.search);
  setVal("sortSelect", state.sort);
  setVal("mobileSortSelect", state.sort);

  const chk2 = document.getElementById("mobileIncludeUnknownTermChk");
  if (chk2) chk2.checked = state.includeUnknownTerm;
  const boundsChk = document.getElementById("mapBoundsChk");
  if (boundsChk) boundsChk.checked = state.mapBoundsOnly;

  const hasQuery = Boolean(state.search && state.search.trim());
  const searchBtn = document.getElementById("toggleSearchBtn");
  if (searchBtn) searchBtn.dataset.hasQuery = String(hasQuery);
  const searchDot = document.getElementById("searchActiveDot");
  if (searchDot) searchDot.hidden = !hasQuery;

  // Active filter count badge for Filters button
  let activeCount = 0;
  if (state.statusFilter !== "all") activeCount += 1;
  if (state.rooms.size) activeCount += state.rooms.size;
  if (state.sources.size) activeCount += state.sources.size;
  if (state.minPrice !== null || state.maxPrice !== null) activeCount += 1;
  if (state.maxBeachMeters !== null) activeCount += 1;
  if (state.maxMinTerm !== null) activeCount += 1;

  const badge = document.getElementById("activeFiltersBadge");
  if (badge) {
    badge.textContent = String(activeCount);
    badge.hidden = activeCount === 0;
  }
}

export function updateExportBadge() {
  // Export button intentionally removed
}

export function setSheetState(nextState) {
  const mode = nextState === "list" ? "list" : "map";
  state.sheetState = mode;
  document.body.dataset.sheet = mode;
  const toggleBtn = document.getElementById("mobileSheetToggleBtn");
  if (toggleBtn) toggleBtn.setAttribute("aria-pressed", String(mode === "list"));
  const toggleLabel = document.getElementById("mobileSheetToggleLabel");
  if (toggleLabel) {
    toggleLabel.textContent = mode === "map" ? t("showList") : t("showMap");
  }
}

export function initMobileSheet(onSheetChange = null) {
  const toggleBtn = document.getElementById("mobileSheetToggleBtn");

  setSheetState("map");

  toggleBtn?.addEventListener("click", () => {
    hapticImpact("light");
    const next = state.sheetState === "map" ? "list" : "map";
    setSheetState(next);
    onSheetChange?.(next);
  });
}

export function bindCardListInteractions(getItemByUid, callbacks) {
  const listEl = document.getElementById("cardsList");
  if (!listEl) return;

  listEl.addEventListener("click", (e) => {
    // Carousel prev/next arrow buttons
    const navBtn = e.target.closest("[data-carousel-dir]");
    if (navBtn) {
      e.stopPropagation();
      const track = navBtn.closest(".card-carousel")?.querySelector(".carousel-track");
      if (track) {
        const dir = Number(navBtn.dataset.carouselDir);
        track.scrollBy({ left: dir * track.clientWidth, behavior: "smooth" });
      }
      return;
    }

    // Photo slide -> Lightbox
    const thumbBtn = e.target.closest("[data-lb-uid]");
    if (thumbBtn) {
      e.stopPropagation();
      callbacks.onOpenLightbox?.(thumbBtn.dataset.lbUid, Number(thumbBtn.dataset.lbIdx));
      return;
    }

    // Copy phone button
    const copyBtn = e.target.closest("[data-copy-phone]");
    if (copyBtn) {
      e.stopPropagation();
      copyPhoneWithFeedback(copyBtn.dataset.phoneDisplay, copyBtn.dataset.copyPhone);
      return;
    }

    // External link or contact bar click
    if (e.target.closest("a") || e.target.closest(".load-more-btn")) {
      return;
    }

    const card = e.target.closest(".card");
    if (!card) return;
    const uid = card.dataset.uid;
    const actBtn = e.target.closest("[data-act]");
    const act = actBtn ? actBtn.dataset.act : "open";

    if (act === "fav") {
      hapticImpact("light");
      callbacks.onToggleFav?.(uid);
    } else if (act === "zoom") {
      hapticImpact("light");
      callbacks.onZoomToListing?.(uid);
    } else if (act === "status") {
      if (!isAdminMode()) return;
      hapticImpact("light");
      callbacks.onOpenStatus?.(uid);
    } else if (act === "features") {
      if (!isAdminMode()) return;
      hapticImpact("light");
      callbacks.onOpenFeatures?.(uid);
    } else if (act === "message-jerry") {
      hapticImpact("light");
      const item = getItemByUid(uid);
      if (item) openJerryChat(item);
    } else {
      callbacks.onOpenDetail?.(uid);
    }
  });
}
