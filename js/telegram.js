// Isolated Telegram WebApp SDK integration with safe standard-browser fallbacks

const getWebApp = () => window.Telegram?.WebApp || null;

let backButtonHandler = null;
let cachedHashInitData = null;

function extractInitDataFromUrl() {
  if (cachedHashInitData !== null) return cachedHashInitData;
  try {
    const hash = window.location.hash ? window.location.hash.slice(1) : "";
    const params = new URLSearchParams(hash);
    const raw = params.get("tgWebAppData");
    if (raw) {
      cachedHashInitData = raw;
      return raw;
    }
    const stored = sessionStorage.getItem("__telegram__initParams");
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed?.tgWebAppData) {
        cachedHashInitData = parsed.tgWebAppData;
        return cachedHashInitData;
      }
    }
  } catch {}
  cachedHashInitData = "";
  return "";
}

export function getInitData() {
  return getWebApp()?.initData || extractInitDataFromUrl() || "";
}

export function isTelegramEnv() {
  return Boolean(getInitData());
}

export async function waitForTelegramReady() {
  if (getWebApp() || !isTelegramEnv()) return;
  const tgScript = document.querySelector('script[src*="telegram-web-app.js"]');
  if (!tgScript) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    tgScript.addEventListener("load", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    tgScript.addEventListener("error", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function syncViewportHeight(tg) {
  const h = tg?.viewportStableHeight || tg?.viewportHeight;
  if (Number.isFinite(h) && h > 200) {
    document.documentElement.style.setProperty("--app-height", `${Math.round(h)}px`);
  }
}

export function initTelegram(onThemeChange) {
  const tg = getWebApp();
  if (!tg) return;

  try {
    tg.ready();
    tg.expand?.();
    const plat = String(tg.platform || "").toLowerCase();
    if ((plat === "tdesktop" || plat === "macos") && typeof tg.requestFullscreen === "function") {
      tg.requestFullscreen();
    }
    tg.disableVerticalSwipes?.();
    applyTelegramThemeParams(tg);
    syncViewportHeight(tg);

    tg.onEvent?.("viewportChanged", () => syncViewportHeight(tg));
    tg.onEvent?.("themeChanged", () => {
      applyTelegramThemeParams(tg);
      onThemeChange?.(tg.colorScheme || null);
    });

    tg.BackButton?.onClick?.(() => {
      if (typeof backButtonHandler === "function") {
        backButtonHandler();
      }
    });
  } catch {
    // Graceful fallback when running outside Telegram
  }
}

export function getTelegramUserLang() {
  try {
    return getWebApp()?.initDataUnsafe?.user?.language_code || null;
  } catch {
    return null;
  }
}

export function getTelegramColorScheme() {
  try {
    const scheme = getWebApp()?.colorScheme;
    return scheme === "dark" || scheme === "light" ? scheme : null;
  } catch {
    return null;
  }
}

export function getStartParam() {
  try {
    const fromTg = getWebApp()?.initDataUnsafe?.start_param;
    if (fromTg) return String(fromTg).trim();
    const qs = new URLSearchParams(window.location.search);
    return (qs.get("tgWebAppStartParam") || qs.get("startapp") || qs.get("id") || "").trim();
  } catch {
    return "";
  }
}

export function applyTelegramThemeParams(tg = getWebApp()) {
  if (!tg?.themeParams) return;
  const root = document.documentElement;
  const tp = tg.themeParams;
  const mapping = {
    "--tg-theme-bg-color": tp.bg_color,
    "--tg-theme-secondary-bg-color": tp.secondary_bg_color,
    "--tg-theme-text-color": tp.text_color,
    "--tg-theme-hint-color": tp.hint_color,
    "--tg-theme-button-color": tp.button_color,
    "--tg-theme-button-text-color": tp.button_text_color,
  };
  for (const [cssVar, val] of Object.entries(mapping)) {
    if (val) root.style.setProperty(cssVar, val);
  }
}

export function setBackButton(visible, onBack = null) {
  backButtonHandler = visible ? onBack : null;
  const tg = getWebApp();
  if (!tg?.BackButton) return;
  try {
    if (visible) tg.BackButton.show();
    else tg.BackButton.hide();
  } catch {
    // Ignore outside Telegram
  }
}

export function hapticImpact(style = "light") {
  try {
    getWebApp()?.HapticFeedback?.impactOccurred?.(style);
  } catch {}
}

export function hapticNotification(type = "success") {
  try {
    getWebApp()?.HapticFeedback?.notificationOccurred?.(type);
  } catch {}
}

export function hapticSelection() {
  try {
    getWebApp()?.HapticFeedback?.selectionChanged?.();
  } catch {}
}

export function openTelegramUrl(url) {
  if (!url) return;
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;

  const tg = getWebApp();
  if (tg?.openTelegramLink && parsed.href.startsWith("https://t.me/")) {
    try {
      tg.openTelegramLink(parsed.href);
      return;
    } catch {}
  }
  window.open(parsed.href, "_blank", "noopener,noreferrer");
}
