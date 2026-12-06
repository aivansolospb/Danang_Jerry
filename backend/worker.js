/**
 * Cloudflare Worker backend for Da Nang Rentals CRM (Telegram Mini App + Approval Bot).
 *
 * Bindings:
 *   - KV Namespace: DANANG_CRM_KV
 * Secrets (set via `npx wrangler secret put ...`):
 *   - BOT_TOKEN       : Telegram Bot token from @BotFather
 *   - OWNER_TG_ID     : Numeric Telegram user ID of the super-admin/owner
 *   - WEBHOOK_SECRET  : Random secret string for Telegram webhook verification
 * Vars (wrangler.toml):
 *   - APP_URL         : HTTPS URL of the deployed Mini App (e.g. https://<user>.github.io/<repo>/)
 */

const KV_STATE_KEY = "crm:state";
const KV_LISTINGS_KEY = "crm:listings";
const KV_ADMINS_KEY = "crm:admins";
const KV_PENDING_KEY = "crm:pending";
const KV_GROUP_SYNC_KEY = "crm:group_sync";
const KV_CLIENT_PREFIX = "crm:client:";

const GROUP_SYNC_QUIET_MS = 3 * 60 * 1000;     // Wait 3 min after last album/edited post before syncing
const GROUP_SYNC_MAX_WAIT_MS = 8 * 60 * 1000;  // Force sync after 8 min even in an active chat
const GROUP_KV_COOLDOWN_MS = 15 * 1000;        // Avoid redundant KV writes during rapid multi-photo albums

const VALID_STATUSES = new Set(["available", "available_until", "rented"]);
const MAX_INIT_DATA_AGE_SEC = 86400; // 24 hours
const SOON_THRESHOLD_DAYS = 14;
const PHONE_STRIP_RE = /(?<![\d])(?:\+?84\s?|0)(?:[35789]|236)(?:[\s.\-]*\d){7,8}(?!\d)/g;
const CONTACT_LINE_RE = /^.*\b(?:contact|zalo|whatsapp|viber|hotline|call|phone|sđt|đt|тел)\b.*$/gim;

function isVisibleToClient(mergedItem) {
  if (mergedItem.status === "available" || mergedItem.status === "available_until") return true;
  if (mergedItem.status === "rented" && mergedItem.rented_until) {
    const target = new Date(`${mergedItem.rented_until}T00:00:00Z`);
    if (Number.isNaN(target.getTime())) return false;
    const now = new Date();
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const diffDays = Math.round((target.getTime() - todayUtc) / 86400000);
    return diffDays <= SOON_THRESHOLD_DAYS;
  }
  return false;
}

function sanitizeTextForClient(txt) {
  if (!txt) return "";
  let s = String(txt).replace(CONTACT_LINE_RE, "");
  s = s.replace(PHONE_STRIP_RE, "");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

function buildClientListings(rawListings, edits) {
  const out = [];
  for (const item of rawListings) {
    const ed = edits[item.uid];
    const merged = {
      ...item,
      status: ed?.status ?? item.status ?? "available",
      available_until: ed && "available_until" in ed ? ed.available_until : (item.available_until ?? null),
      rented_until: ed && "rented_until" in ed ? ed.rented_until : (item.rented_until ?? null),
      area_m2: ed && "area_m2" in ed ? ed.area_m2 : (item.area_m2 ?? null),
      features: ed && Array.isArray(ed.features) ? ed.features : (item.features || []),
    };
    if (!isVisibleToClient(merged)) continue;

    // Strip landlord phones, contact fields, and admin notes before sending to clients
    out.push({
      uid: merged.uid,
      id: merged.id,
      tg_url: merged.tg_url,
      tg_link: merged.tg_link || merged.tg_url,
      date: merged.date,
      room_type: merged.room_type,
      location: merged.location,
      district: merged.district,
      maps: merged.maps,
      lat: merged.lat,
      lng: merged.lng,
      price_vnd: merged.price_vnd,
      price_m: merged.price_m,
      max_price_m: merged.max_price_m,
      min_term: merged.min_term,
      area_m2: merged.area_m2,
      contact: "",
      status: merged.status,
      available_until: merged.available_until,
      rented_until: merged.rented_until,
      agent_note: "",
      features: merged.features,
      media: merged.media || [],
      text: sanitizeTextForClient(merged.text),
    });
  }
  return out;
}

function corsHeaders(env, origin) {
  const allowed = env.ALLOWED_ORIGIN || "*";
  const allowOrigin = allowed === "*" ? "*" : (origin === allowed ? origin : allowed);
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Sync-Secret",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResp(data, status = 200, env = {}, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(env, origin),
    },
  });
}

async function hmacSha256(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  const authDate = Number(params.get("auth_date") || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > MAX_INIT_DATA_AGE_SEC) return null;

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push([k, v]);
  }
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = await hmacSha256(new TextEncoder().encode("WebAppData"), botToken);
  const computed = toHex(await hmacSha256(secretKey, dataCheckString));
  if (!timingSafeEqualHex(computed, hash.toLowerCase())) return null;

  const userRaw = params.get("user");
  if (!userRaw) return null;
  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}

async function kvGetJson(env, key, fallback) {
  const raw = await env.DANANG_CRM_KV.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function kvPutJson(env, key, value) {
  await env.DANANG_CRM_KV.put(key, JSON.stringify(value));
}

async function tgApi(botToken, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

function formatUserLabel(u) {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "User";
  const handle = u.username ? `@${u.username}` : "no username";
  return `${name} (${handle}, ID: ${u.id})`;
}

async function isAuthorizedAdmin(env, userId) {
  const ownerId = Number(env.OWNER_TG_ID);
  if (ownerId && Number(userId) === ownerId) {
    return { allowed: true, isOwner: true };
  }
  const admins = await kvGetJson(env, KV_ADMINS_KEY, []);
  const found = admins.some((a) => Number(a.id) === Number(userId));
  return { allowed: found, isOwner: false };
}

function sanitizeEditPatch(patch) {
  const out = {};
  if ("status" in patch) {
    out.status = VALID_STATUSES.has(patch.status) ? patch.status : "available";
  }
  if ("available_until" in patch) {
    out.available_until = typeof patch.available_until === "string" && /^\d{4}-\d{2}-\d{2}$/.test(patch.available_until)
      ? patch.available_until
      : null;
  }
  if ("rented_until" in patch) {
    out.rented_until = typeof patch.rented_until === "string" && /^\d{4}-\d{2}-\d{2}$/.test(patch.rented_until)
      ? patch.rented_until
      : null;
  }
  if ("agent_note" in patch) {
    out.agent_note = String(patch.agent_note ?? "").slice(0, 1000);
  }
  if ("area_m2" in patch) {
    if (patch.area_m2 === null || patch.area_m2 === "") out.area_m2 = null;
    else if (typeof patch.area_m2 === "number" && Number.isFinite(patch.area_m2)) out.area_m2 = patch.area_m2;
    else out.area_m2 = String(patch.area_m2).slice(0, 32);
  }
  if ("features" in patch && Array.isArray(patch.features)) {
    out.features = [...new Set(patch.features.map((x) => String(x).trim().slice(0, 48)).filter(Boolean))].slice(0, 30);
  }
  out.updated_at = new Date().toISOString().slice(0, 10);
  return out;
}

const BOT_I18N = {
  en: {
    openAppBtn: "🏠 Jerry's Apartments · Da Nang",
    adminWelcome: "🏠 Jerry's Apartments in Da Nang — Admin panel is ready:",
    clientWelcome:
      "🏠 Jerry's Apartments in Da Nang\n" +
      "Căn hộ của Jerry tại Đà Nẵng · Апартаменты Джерри в Дананге\n\n" +
      "🇬🇧 Open the interactive map of available rentals in Da Nang:\n" +
      "🇻🇳 Mở bản đồ các căn hộ & nhà cho thuê tại Đà Nẵng:\n" +
      "🇷🇺 Откройте интерактивную карту свободных квартир в Дананге:",
    alreadyAdmin: "✅ You are already authorized as an admin.",
    requestSent: "⏳ Admin access request has been sent to the owner.",
    accessRequestHdr: "🔔 Admin access request for Jerry's Apartments in Da Nang:",
    approveBtn: "✅ Approve",
    rejectBtn: "❌ Reject",
    ownerOnly: "Only the owner can manage admin access.",
    grantedToast: "Access granted!",
    grantedEdit: "✅ Access granted:",
    grantedUserMsg: "✅ The owner approved your admin access to Jerry's Apartments in Da Nang!",
    rejectedToast: "Rejected",
    rejectedEdit: "❌ Request rejected:",
    revokedToast: "Removed",
    revokedEdit: "🗑 Access removed for ID",
    adminsEmpty: "👑 Owner: ID {ownerId}\nNo additional admins yet.\n\nTip: /del_admin <ID or @username>",
    adminsHeader: "👑 Owner: ID {ownerId}\n👥 Admins ({count}):",
    adminsTip: "Tap a button below or send /del_admin <ID or @username>",
    adminNotFound: "⚠️ Admin not found: {query}",
    ownerMenuHint: "\n\n⚙️ Admin management: /admins",
    revokeBtn: "🗑 Remove",
    noAppUrlAdmin: "✅ Authorized as admin. Set APP_URL in wrangler.toml.",
    noAppUrlClient: "🏠 Catalog opening soon (set APP_URL in wrangler.toml).",
  },
  vi: {
    openAppBtn: "🏠 Căn hộ Jerry · Đà Nẵng",
    adminWelcome: "🏠 Căn hộ của Jerry tại Đà Nẵng — Bảng quản trị đã sẵn sàng:",
    clientWelcome:
      "🏠 Jerry's Apartments in Da Nang\n" +
      "Căn hộ của Jerry tại Đà Nẵng · Апартаменты Джерри в Дананге\n\n" +
      "🇻🇳 Mở bản đồ các căn hộ & nhà đang trống tại Đà Nẵng:\n" +
      "🇬🇧 Open the interactive map of available rentals in Da Nang:\n" +
      "🇷🇺 Откройте интерактивную карту свободных квартир в Дананге:",
    alreadyAdmin: "✅ Bạn đã có quyền quản trị viên.",
    requestSent: "⏳ Yêu cầu quyền quản trị đã được gửi tới chủ sở hữu.",
    accessRequestHdr: "🔔 Yêu cầu quyền admin cho Căn hộ Jerry tại Đà Nẵng:",
    approveBtn: "✅ Duyệt",
    rejectBtn: "❌ Từ chối",
    ownerOnly: "Chỉ chủ sở hữu mới có thể quản lý quyền truy cập.",
    grantedToast: "Đã cấp quyền!",
    grantedEdit: "✅ Đã cấp quyền:",
    grantedUserMsg: "✅ Chủ sở hữu đã duyệt quyền quản trị cho Căn hộ của Jerry tại Đà Nẵng!",
    rejectedToast: "Đã từ chối",
    rejectedEdit: "❌ Đã từ chối yêu cầu:",
    revokedToast: "Đã xóa",
    revokedEdit: "🗑 Đã thu hồi quyền của ID",
    adminsEmpty: "👑 Chủ sở hữu: ID {ownerId}\nChưa có admin phụ.\n\nLệnh xóa: /del_admin <ID hoặc @username>",
    adminsHeader: "👑 Chủ sở hữu: ID {ownerId}\n👥 Admin ({count}):",
    adminsTip: "Bấm nút bên dưới hoặc gửi /del_admin <ID hoặc @username>",
    adminNotFound: "⚠️ Không tìm thấy admin: {query}",
    ownerMenuHint: "\n\n⚙️ Quản lý admin: /admins",
    revokeBtn: "🗑 Thu hồi",
    noAppUrlAdmin: "✅ Đã xác thực admin. Hãy đặt APP_URL trong wrangler.toml.",
    noAppUrlClient: "🏠 Danh mục sắp mở (hãy đặt APP_URL trong wrangler.toml).",
  },
  ru: {
    openAppBtn: "🏠 Апартаменты Джерри · Дананг",
    adminWelcome: "🏠 Апартаменты Джерри в Дананге — панель администратора готова:",
    clientWelcome:
      "🏠 Апартаменты Джерри в Дананге\n" +
      "Jerry's Apartments in Da Nang · Căn hộ của Jerry tại Đà Nẵng\n\n" +
      "🇷🇺 Откройте интерактивную карту свободных квартир и вилл в Дананге:\n" +
      "🇬🇧 Open the interactive map of available rentals in Da Nang:\n" +
      "🇻🇳 Mở bản đồ các căn hộ & nhà đang trống tại Đà Nẵng:",
    alreadyAdmin: "✅ Вы уже авторизованы как администратор.",
    requestSent: "⏳ Запрос на права администратора отправлен владельцу.",
    accessRequestHdr: "🔔 Запрос доступа админа (Апартаменты Джерри в Дананге):",
    approveBtn: "✅ Одобрить",
    rejectBtn: "❌ Отклонить",
    ownerOnly: "Только владелец может управлять доступом.",
    grantedToast: "Доступ выдан!",
    grantedEdit: "✅ Доступ выдан:",
    grantedUserMsg: "✅ Владелец подтвердил ваш доступ к админ-панели «Апартаменты Джерри в Дананге»!",
    rejectedToast: "Отклонено",
    rejectedEdit: "❌ Запрос отклонён:",
    revokedToast: "Удалено",
    revokedEdit: "🗑 Доступ удалён для ID",
    adminsEmpty: "👑 Владелец: ID {ownerId}\nДополнительных админов пока нет.\n\nКоманда удаления: /del_admin <ID или @username>",
    adminsHeader: "👑 Владелец: ID {ownerId}\n👥 Админы ({count}):",
    adminsTip: "Нажмите кнопку ниже или отправьте /del_admin <ID или @username>",
    adminNotFound: "⚠️ Админ не найден: {query}",
    ownerMenuHint: "\n\n⚙️ Управление админами: /admins",
    revokeBtn: "🗑 Удалить",
    noAppUrlAdmin: "✅ Вы авторизованы как администратор. Укажите APP_URL в wrangler.toml.",
    noAppUrlClient: "🏠 Каталог скоро откроется (укажите APP_URL в wrangler.toml).",
  },
};

function normalizeBotLang(code) {
  const lower = String(code || "").toLowerCase().slice(0, 2);
  if (lower === "ru" || lower === "uk" || lower === "be") return "ru";
  if (lower === "vi") return "vi";
  return "en";
}

function bt(lang, key, params = {}) {
  const dict = BOT_I18N[lang] || BOT_I18N.en;
  let str = dict[key] ?? BOT_I18N.en[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    str = str.replaceAll(`{${k}}`, String(v));
  }
  return str;
}

async function sendAccessRequestToOwner(env, user) {
  const ownerId = Number(env.OWNER_TG_ID);
  if (!ownerId) return;

  const pending = await kvGetJson(env, KV_PENDING_KEY, {});
  pending[String(user.id)] = {
    id: user.id,
    username: user.username || "",
    first_name: user.first_name || "",
    last_name: user.last_name || "",
    language_code: user.language_code || "",
    requested_at: new Date().toISOString(),
  };
  await kvPutJson(env, KV_PENDING_KEY, pending);

  const reqLang = normalizeBotLang(user.language_code);
  await tgApi(env.BOT_TOKEN, "sendMessage", {
    chat_id: ownerId,
    text: `${bt(reqLang, "accessRequestHdr")}\n${formatUserLabel(user)}`,
    reply_markup: {
      inline_keyboard: [[
        { text: bt("en", "approveBtn") + " / Одобрить", callback_data: `approve:${user.id}` },
        { text: bt("en", "rejectBtn") + " / Отклонить", callback_data: `reject:${user.id}` },
      ]],
    },
  });
}

function buildAdminsPanel(admins, ownerId, lang, noticeLine = "") {
  const prefix = noticeLine ? `${noticeLine}\n\n` : "";
  if (!admins.length) {
    return {
      text: prefix + bt(lang, "adminsEmpty", { ownerId }),
      reply_markup: undefined,
    };
  }
  const buttons = admins.map((a) => ([{
    text: `${bt(lang, "revokeBtn")} ${a.first_name || (a.username ? `@${a.username}` : a.id)}`,
    callback_data: `revoke:${a.id}`,
  }]));
  const lines = admins.map((a) => `• ${formatUserLabel(a)}`).join("\n");
  return {
    text: `${prefix}${bt(lang, "adminsHeader", { ownerId, count: admins.length })}\n${lines}\n\n${bt(lang, "adminsTip")}`,
    reply_markup: { inline_keyboard: buttons },
  };
}

function miniAppButton(env, lang = "en") {
  return {
    inline_keyboard: [[
      {
        text: bt(lang, "openAppBtn"),
        web_app: { url: env.APP_URL },
      },
    ]],
  };
}

async function isDuplicateWebhookUpdate(updateId) {
  if (!updateId || typeof caches === "undefined") return false;
  try {
    const cache = caches.default;
    const key = new Request(`https://dedup.internal/tg-update/${updateId}`);
    const hit = await cache.match(key);
    if (hit) return true;
    await cache.put(key, new Response("1", { headers: { "Cache-Control": "max-age=300" } }));
  } catch {
    // Ignore cache errors cleanly
  }
  return false;
}

async function handleTelegramWebhook(request, env) {
  if (env.WEBHOOK_SECRET) {
    const tokenHdr = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (tokenHdr !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("ok");
  }

  if (await isDuplicateWebhookUpdate(update?.update_id)) {
    return new Response("ok");
  }

  const ownerId = Number(env.OWNER_TG_ID);

  // 1. Handle Owner inline button callbacks (approve / reject / revoke)
  if (update.callback_query) {
    const cq = update.callback_query;
    const fromId = Number(cq.from?.id);
    const cqLang = normalizeBotLang(cq.from?.language_code);
    if (fromId !== ownerId) {
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: cq.id,
        text: bt(cqLang, "ownerOnly"),
        show_alert: true,
      });
      return new Response("ok");
    }

    const [action, targetIdStr] = String(cq.data || "").split(":");
    const targetId = Number(targetIdStr);
    const pending = await kvGetJson(env, KV_PENDING_KEY, {});
    const admins = await kvGetJson(env, KV_ADMINS_KEY, []);

    if (action === "approve" && targetId) {
      const reqUser = pending[String(targetId)] || { id: targetId, first_name: `ID ${targetId}` };
      if (!admins.some((a) => Number(a.id) === targetId)) {
        admins.push({
          id: targetId,
          username: reqUser.username || "",
          first_name: reqUser.first_name || "",
          last_name: reqUser.last_name || "",
          approved_at: new Date().toISOString(),
        });
        await kvPutJson(env, KV_ADMINS_KEY, admins);
      }
      delete pending[String(targetId)];
      await kvPutJson(env, KV_PENDING_KEY, pending);

      await tgApi(env.BOT_TOKEN, "editMessageText", {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: `${bt(cqLang, "grantedEdit")} ${formatUserLabel(reqUser)}`,
      });
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: bt(cqLang, "grantedToast") });

      if (env.APP_URL) {
        const targetLang = normalizeBotLang(reqUser.language_code);
        await tgApi(env.BOT_TOKEN, "sendMessage", {
          chat_id: targetId,
          text: bt(targetLang, "grantedUserMsg"),
          reply_markup: miniAppButton(env, targetLang),
        });
      }
    } else if (action === "reject" && targetId) {
      const reqUser = pending[String(targetId)] || { id: targetId };
      delete pending[String(targetId)];
      await kvPutJson(env, KV_PENDING_KEY, pending);

      await tgApi(env.BOT_TOKEN, "editMessageText", {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: `${bt(cqLang, "rejectedEdit")} ${formatUserLabel(reqUser)}`,
      });
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: bt(cqLang, "rejectedToast") });
    } else if (action === "revoke" && targetId && targetId !== ownerId) {
      const targetUser = admins.find((a) => Number(a.id) === targetId);
      const nextAdmins = admins.filter((a) => Number(a.id) !== targetId);
      await kvPutJson(env, KV_ADMINS_KEY, nextAdmins);
      const removedLabel = targetUser ? formatUserLabel(targetUser) : `ID ${targetId}`;
      const panel = buildAdminsPanel(nextAdmins, ownerId, cqLang, `${bt(cqLang, "revokedEdit")} ${removedLabel}`);
      await tgApi(env.BOT_TOKEN, "editMessageText", {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: panel.text,
        reply_markup: panel.reply_markup || { inline_keyboard: [] },
      });
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: bt(cqLang, "revokedToast") });
    }
    return new Response("ok");
  }

  // 2. Listen silently to source Telegram group/channel posts and schedule a debounced sync
  const groupMsg = update.message || update.edited_message || update.channel_post || update.edited_channel_post;
  if (groupMsg && groupMsg.chat?.type !== "private") {
    const srcUser = String(env.SOURCE_CHAT_USERNAME || "").replace(/^@/, "").toLowerCase();
    const srcId = String(env.SOURCE_CHAT_ID || "").trim();
    const chatUser = String(groupMsg.chat?.username || "").toLowerCase();
    const chatId = String(groupMsg.chat?.id || "");
    const isTargetGroup = (srcUser && chatUser === srcUser) || (srcId && chatId === srcId);
    const hasListingContent = Boolean(String(groupMsg.text || groupMsg.caption || "").trim());

    const ownBotId = String(env.BOT_TOKEN || "").split(":")[0];
    const fromIdStr = String(groupMsg.from?.id || "");
    const isOwnBot = ownBotId && fromIdStr === ownBotId;
    const isHumanOrAnonAdmin = !groupMsg.from?.is_bot || Boolean(groupMsg.sender_chat) || fromIdStr === "1087968824" || fromIdStr === "136817688";

    if (isTargetGroup && !isOwnBot && isHumanOrAnonAdmin && hasListingContent) {
      const now = Date.now();
      const prevSync = await kvGetJson(env, KV_GROUP_SYNC_KEY, {});
      if (!prevSync.pending || (now - (prevSync.last_seen_at || 0)) >= GROUP_KV_COOLDOWN_MS) {
        await kvPutJson(env, KV_GROUP_SYNC_KEY, {
          pending: true,
          first_seen_at: prevSync.pending && prevSync.first_seen_at ? prevSync.first_seen_at : now,
          last_seen_at: now,
          last_message_id: groupMsg.message_id || prevSync.last_message_id || 0,
          chat_id: groupMsg.chat?.id || null,
        });
      }
    }
    return new Response("ok");
  }

  // 3. Handle private-chat text commands only (ignore group/channel/service messages to prevent DM spam)
  const msg = update.message;
  if (!msg?.from || msg.chat?.type !== "private") return new Response("ok");
  if (msg.from.is_bot) return new Response("ok");
  const text = String(msg.text || "").trim();
  if (!text) return new Response("ok");

  const user = msg.from;
  const userLang = normalizeBotLang(user.language_code);
  const { allowed, isOwner } = await isAuthorizedAdmin(env, user.id);

  if (text.startsWith("/admins") || text.startsWith("/del_admin") || text.startsWith("/remove_admin")) {
    if (!isOwner) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: bt(userLang, "ownerOnly"),
      });
      return new Response("ok");
    }

    const admins = await kvGetJson(env, KV_ADMINS_KEY, []);
    let notice = "";

    if (text.startsWith("/del_admin") || text.startsWith("/remove_admin")) {
      const arg = text.replace(/^\/(?:del_admin|remove_admin)(?:@\S+)?\s*/i, "").trim();
      if (arg) {
        const cleanHandle = arg.replace(/^@/, "").toLowerCase();
        const target = admins.find((a) =>
          String(a.id) === arg || (a.username && a.username.toLowerCase() === cleanHandle)
        );
        if (!target) {
          notice = bt(userLang, "adminNotFound", { query: arg });
        } else if (Number(target.id) !== ownerId) {
          const nextAdmins = admins.filter((a) => Number(a.id) !== Number(target.id));
          await kvPutJson(env, KV_ADMINS_KEY, nextAdmins);
          admins.length = 0;
          admins.push(...nextAdmins);
          notice = `${bt(userLang, "revokedEdit")} ${formatUserLabel(target)}`;
        }
      }
    }

    const panel = buildAdminsPanel(admins, ownerId, userLang, notice);
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: panel.text,
      reply_markup: panel.reply_markup,
    });
    return new Response("ok");
  }

  if (text.startsWith("/admin_request") || text.startsWith("/request")) {
    if (allowed) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: bt(userLang, "alreadyAdmin"),
        reply_markup: env.APP_URL ? miniAppButton(env, userLang) : undefined,
      });
      return new Response("ok");
    }
    await sendAccessRequestToOwner(env, user);
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: bt(userLang, "requestSent"),
    });
    return new Response("ok");
  }

  // Everyone (admins & clients) gets the Mini App button on /start; Worker determines role automatically
  if (env.APP_URL) {
    const welcomeText = allowed
      ? bt(userLang, "adminWelcome") + (isOwner ? bt(userLang, "ownerMenuHint") : "")
      : bt(userLang, "clientWelcome");
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: welcomeText,
      reply_markup: miniAppButton(env, userLang),
    });
  } else {
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: allowed ? bt(userLang, "noAppUrlAdmin") : bt(userLang, "noAppUrlClient"),
    });
  }
  return new Response("ok");
}

async function handleScheduledSync(env) {
  const syncMeta = await kvGetJson(env, KV_GROUP_SYNC_KEY, null);
  if (!syncMeta?.pending) return;

  const now = Date.now();
  const quietMs = now - (syncMeta.last_seen_at || 0);
  const totalWaitMs = now - (syncMeta.first_seen_at || 0);
  if (quietMs < GROUP_SYNC_QUIET_MS && totalWaitMs < GROUP_SYNC_MAX_WAIT_MS) {
    return;
  }

  // Prevent duplicate dispatches within 2 minutes or infinite retry loops after 1 hour
  if (syncMeta.last_dispatched_at && (now - syncMeta.last_dispatched_at) < 120_000) {
    return;
  }
  if (totalWaitMs > 3_600_000) {
    await kvPutJson(env, KV_GROUP_SYNC_KEY, { ...syncMeta, pending: false, expired_at: now });
    return;
  }

  const token = String(env.GH_DISPATCH_TOKEN || "").trim();
  const repo = String(env.GH_REPO || "").trim();
  const workflow = String(env.GH_WORKFLOW || "sync.yml").trim();
  if (!token || !repo) {
    console.warn("Group sync pending, but GH_DISPATCH_TOKEN or GH_REPO is not configured.");
    return;
  }

  const resp = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "DanangCRM-Worker/1.0",
      },
      body: JSON.stringify({ ref: "main" }),
    }
  );

  if (resp.ok) {
    await kvPutJson(env, KV_GROUP_SYNC_KEY, {
      pending: false,
      first_seen_at: syncMeta.first_seen_at,
      last_seen_at: syncMeta.last_seen_at,
      last_message_id: syncMeta.last_message_id || 0,
      last_dispatched_at: now,
    });
    console.log(`Dispatched ${repo}/${workflow} for message #${syncMeta.last_message_id || "?"}`);
  } else {
    const errTxt = await resp.text().catch(() => "");
    console.error(`GitHub dispatch failed (${resp.status}): ${errTxt.slice(0, 200)}`);
  }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(handleScheduledSync(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
    }

    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      try {
        return await handleTelegramWebhook(request, env);
      } catch (err) {
        console.error("Webhook error:", err);
        return new Response("ok");
      }
    }

    if (url.pathname === "/health") {
      return jsonResp({ ok: true }, 200, env, origin);
    }

    // Internal sync endpoint for GitHub Actions (protected by SYNC_SECRET)
    if (url.pathname === "/internal/listings") {
      const secretHdr = request.headers.get("X-Sync-Secret") || "";
      if (!env.SYNC_SECRET || !timingSafeEqualHex(secretHdr, env.SYNC_SECRET)) {
        return jsonResp({ error: "Forbidden" }, 403, env, origin);
      }
      if (request.method === "GET") {
        const listings = await kvGetJson(env, KV_LISTINGS_KEY, []);
        return jsonResp({ listings }, 200, env, origin);
      }
      if (request.method === "POST") {
        const body = await request.json();
        if (!Array.isArray(body?.listings)) {
          return jsonResp({ error: "Invalid listings payload" }, 400, env, origin);
        }
        await kvPutJson(env, KV_LISTINGS_KEY, body.listings);
        return jsonResp({ ok: true, count: body.listings.length }, 200, env, origin);
      }
      return jsonResp({ error: "Method not allowed" }, 405, env, origin);
    }

    // All /api/* routes handle Telegram WebApp initData (public client read + admin-only writes)
    if (url.pathname.startsWith("/api/")) {
      const initData = request.headers.get("X-Telegram-Init-Data") || "";
      const user = initData ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
      const auth = user ? await isAuthorizedAdmin(env, user.id) : { allowed: false, isOwner: false };

      // Public / Client bootstrap (allowed for any visitor; returns sanitized listings when not admin)
      if (url.pathname === "/api/bootstrap" && request.method === "GET") {
        const [listings, crmState] = await Promise.all([
          kvGetJson(env, KV_LISTINGS_KEY, []),
          kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [], updated_at: null }),
        ]);

        if (auth.allowed) {
          return jsonResp({
            role: "admin",
            isOwner: auth.isOwner,
            user: { id: user.id, username: user.username || "", first_name: user.first_name || "" },
            listings,
            edits: crmState.edits || {},
            favs: crmState.favs || [],
            updated_at: crmState.updated_at || null,
          }, 200, env, origin);
        }

        const clientKey = user ? `${KV_CLIENT_PREFIX}${user.id}` : null;
        const clientState = clientKey
          ? await kvGetJson(env, clientKey, { favs: [], notes: {} })
          : { favs: [], notes: {} };

        return jsonResp({
          role: "client",
          user: user ? { id: user.id, username: user.username || "", first_name: user.first_name || "" } : null,
          listings: buildClientListings(listings, crmState.edits || {}),
          favs: clientState.favs || [],
          clientNotes: clientState.notes || {},
        }, 200, env, origin);
      }

      // Client personal favorites & personal notes (requires valid Telegram user)
      if (url.pathname === "/api/client-fav" && request.method === "POST") {
        if (!user) return jsonResp({ error: "Telegram auth required" }, 401, env, origin);
        const body = await request.json();
        const uid = String(body?.uid || "").trim();
        if (!uid) return jsonResp({ error: "Invalid uid" }, 400, env, origin);

        const key = `${KV_CLIENT_PREFIX}${user.id}`;
        const clientState = await kvGetJson(env, key, { favs: [], notes: {} });
        const favSet = new Set(Array.isArray(clientState.favs) ? clientState.favs : []);
        if (body?.active) favSet.add(uid);
        else favSet.delete(uid);
        clientState.favs = [...favSet];
        await kvPutJson(env, key, clientState);
        return jsonResp({ ok: true, favs: clientState.favs }, 200, env, origin);
      }

      if (url.pathname === "/api/client-note" && request.method === "POST") {
        if (!user) return jsonResp({ error: "Telegram auth required" }, 401, env, origin);
        const body = await request.json();
        const uid = String(body?.uid || "").trim();
        if (!uid || uid.length > 64) return jsonResp({ error: "Invalid uid" }, 400, env, origin);

        const note = String(body?.note ?? "").trim().slice(0, 1000);
        const key = `${KV_CLIENT_PREFIX}${user.id}`;
        const clientState = await kvGetJson(env, key, { favs: [], notes: {} });
        clientState.notes = clientState.notes || {};
        if (note) clientState.notes[uid] = note;
        else delete clientState.notes[uid];
        await kvPutJson(env, key, clientState);
        return jsonResp({ ok: true }, 200, env, origin);
      }

      if (!user) {
        return jsonResp({ error: "Invalid or missing Telegram initData" }, 401, env, origin);
      }

      if (url.pathname === "/api/request-access" && request.method === "POST") {
        if (auth.allowed) return jsonResp({ ok: true, role: "admin", isOwner: auth.isOwner }, 200, env, origin);
        await sendAccessRequestToOwner(env, user);
        return jsonResp({ ok: true, requested: true }, 200, env, origin);
      }

      if (!auth.allowed) {
        return jsonResp({ error: "Admin access required" }, 403, env, origin);
      }

      if (url.pathname === "/api/state" && request.method === "GET") {
        const crmState = await kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [], updated_at: null });
        return jsonResp({
          role: "admin",
          isOwner: auth.isOwner,
          user: { id: user.id, username: user.username || "", first_name: user.first_name || "" },
          edits: crmState.edits || {},
          favs: crmState.favs || [],
          updated_at: crmState.updated_at || null,
        }, 200, env, origin);
      }

      if (url.pathname === "/api/edit" && request.method === "POST") {
        const body = await request.json();
        const uid = String(body?.uid || "").trim();
        if (!uid || uid.length > 64) {
          return jsonResp({ error: "Invalid uid" }, 400, env, origin);
        }
        const patch = sanitizeEditPatch(body?.patch || {});
        patch.updated_by = user.username ? `@${user.username}` : String(user.id);

        const crmState = await kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [] });
        crmState.edits = crmState.edits || {};
        crmState.edits[uid] = { ...(crmState.edits[uid] || {}), ...patch };
        crmState.updated_at = new Date().toISOString();
        await kvPutJson(env, KV_STATE_KEY, crmState);

        return jsonResp({ ok: true, edit: crmState.edits[uid], updated_at: crmState.updated_at }, 200, env, origin);
      }

      if (url.pathname === "/api/fav" && request.method === "POST") {
        const body = await request.json();
        const uid = String(body?.uid || "").trim();
        if (!uid) return jsonResp({ error: "Invalid uid" }, 400, env, origin);

        const crmState = await kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [] });
        const favSet = new Set(Array.isArray(crmState.favs) ? crmState.favs : []);
        if (body?.active) favSet.add(uid);
        else favSet.delete(uid);
        crmState.favs = [...favSet];
        crmState.updated_at = new Date().toISOString();
        await kvPutJson(env, KV_STATE_KEY, crmState);

        return jsonResp({ ok: true, favs: crmState.favs }, 200, env, origin);
      }

      return jsonResp({ error: "Not found" }, 404, env, origin);
    }

    return new Response("Da Nang CRM Worker", { status: 200 });
  },
};
