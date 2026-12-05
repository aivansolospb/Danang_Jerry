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
const KV_CLIENT_PREFIX = "crm:client:";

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

async function sendAccessRequestToOwner(env, user) {
  const ownerId = Number(env.OWNER_TG_ID);
  if (!ownerId) return;

  const pending = await kvGetJson(env, KV_PENDING_KEY, {});
  pending[String(user.id)] = {
    id: user.id,
    username: user.username || "",
    first_name: user.first_name || "",
    last_name: user.last_name || "",
    requested_at: new Date().toISOString(),
  };
  await kvPutJson(env, KV_PENDING_KEY, pending);

  await tgApi(env.BOT_TOKEN, "sendMessage", {
    chat_id: ownerId,
    text: `🔔 Запрос доступа в Da Nang CRM:\n${formatUserLabel(user)}`,
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ Одобрить", callback_data: `approve:${user.id}` },
        { text: "❌ Отклонить", callback_data: `reject:${user.id}` },
      ]],
    },
  });
}

function miniAppButton(env) {
  return {
    inline_keyboard: [[
      {
        text: "🚀 Открыть Da Nang CRM",
        web_app: { url: env.APP_URL },
      },
    ]],
  };
}

async function handleTelegramWebhook(request, env) {
  if (env.WEBHOOK_SECRET) {
    const tokenHdr = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (tokenHdr !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }
  }

  const update = await request.json();
  const ownerId = Number(env.OWNER_TG_ID);

  // 1. Handle Owner inline button callbacks (approve / reject / revoke)
  if (update.callback_query) {
    const cq = update.callback_query;
    const fromId = Number(cq.from?.id);
    if (fromId !== ownerId) {
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Только владелец может управлять доступом.",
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
        text: `✅ Доступ выдан: ${formatUserLabel(reqUser)}`,
      });
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: "Доступ выдан!" });

      if (env.APP_URL) {
        await tgApi(env.BOT_TOKEN, "sendMessage", {
          chat_id: targetId,
          text: "✅ Владелец подтвердил ваш доступ к админ-панели Da Nang CRM!",
          reply_markup: miniAppButton(env),
        });
      }
    } else if (action === "reject" && targetId) {
      const reqUser = pending[String(targetId)] || { id: targetId };
      delete pending[String(targetId)];
      await kvPutJson(env, KV_PENDING_KEY, pending);

      await tgApi(env.BOT_TOKEN, "editMessageText", {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: `❌ Запрос отклонён: ${formatUserLabel(reqUser)}`,
      });
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: "Отклонено" });
    } else if (action === "revoke" && targetId && targetId !== ownerId) {
      const nextAdmins = admins.filter((a) => Number(a.id) !== targetId);
      await kvPutJson(env, KV_ADMINS_KEY, nextAdmins);
      await tgApi(env.BOT_TOKEN, "editMessageText", {
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: `🗑 Доступ удалён для ID ${targetId}`,
      });
      await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: "Удалено" });
    }
    return new Response("ok");
  }

  // 2. Handle bot messages (/start, /admins)
  const msg = update.message;
  if (!msg?.from) return new Response("ok");
  const user = msg.from;
  const text = String(msg.text || "").trim();
  const { allowed, isOwner } = await isAuthorizedAdmin(env, user.id);

  if (text.startsWith("/admins") && isOwner) {
    const admins = await kvGetJson(env, KV_ADMINS_KEY, []);
    if (!admins.length) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: `👑 Владелец: ID ${ownerId}\nДополнительных админов пока нет.`,
      });
    } else {
      const buttons = admins.map((a) => ([{
        text: `🗑 Удалить ${a.first_name || a.username || a.id}`,
        callback_data: `revoke:${a.id}`,
      }]));
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: `👑 Владелец: ID ${ownerId}\n👥 Админы (${admins.length}):\n` + admins.map((a) => `• ${formatUserLabel(a)}`).join("\n"),
        reply_markup: { inline_keyboard: buttons },
      });
    }
    return new Response("ok");
  }

  if (text.startsWith("/admin_request") || text.startsWith("/request")) {
    if (allowed) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: "✅ Вы уже авторизованы как администратор.",
        reply_markup: env.APP_URL ? miniAppButton(env) : undefined,
      });
      return new Response("ok");
    }
    await sendAccessRequestToOwner(env, user);
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: "⏳ Запрос на права администратора отправлен владельцу.",
    });
    return new Response("ok");
  }

  // Everyone (admins & clients) gets the Mini App button on /start; Worker determines role automatically
  if (env.APP_URL) {
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: allowed
        ? "🏠 Панель администратора Da Nang CRM готова:"
        : "🏠 Добро пожаловать! Откройте карту свободных квартир в Дананге:",
      reply_markup: miniAppButton(env),
    });
  } else {
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: allowed
        ? "✅ Вы авторизованы как администратор. Укажите APP_URL в wrangler.toml."
        : "🏠 Каталог скоро откроется (укажите APP_URL в wrangler.toml).",
    });
  }
  return new Response("ok");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
    }

    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env);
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
