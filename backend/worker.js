/**
 * Cloudflare Worker backend for Da Nang Rentals CRM (Telegram Mini App + Approval Bot).
 *
 * Bindings:
 *   - KV Namespace: DANANG_CRM_KV
 *   - D1 Database : DANANG_STATS_DB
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
const KV_LOGS_KEY = "crm:logs";
const KV_SYNC_REPORT_KEY = "crm:sync_report";
const KV_BOT_PROMPT_PREFIX = "crm:bot_prompt:";
const KV_CLIENT_PREFIX = "crm:client:";

const MAX_LOG_ENTRIES = 30;
const MAX_CLIENT_ITEMS = 500;
const ACCESS_REQUEST_COOLDOWN_MS = 24 * 3600 * 1000;
const SAFE_UID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function isSafeUid(uid) {
  return SAFE_UID_RE.test(uid) && uid !== "__proto__" && uid !== "constructor" && uid !== "prototype";
}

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

function formatVietnamTime(tsInput, withDate = true) {
  const ms = typeof tsInput === "number" ? tsInput : Date.parse(tsInput || "");
  if (!Number.isFinite(ms)) return "—";
  const vn = new Date(ms + 7 * 3600 * 1000);
  const dd = String(vn.getUTCDate()).padStart(2, "0");
  const mm = String(vn.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(vn.getUTCHours()).padStart(2, "0");
  const min = String(vn.getUTCMinutes()).padStart(2, "0");
  return withDate ? `${dd}.${mm} ${hh}:${min}` : `${hh}:${min}`;
}

async function appendLog(env, event, detail = "", level = "info") {
  try {
    const logs = await kvGetJson(env, KV_LOGS_KEY, []);
    const next = [
      { ts: new Date().toISOString(), level, event: String(event), detail: String(detail).slice(0, 180) },
      ...(Array.isArray(logs) ? logs : []),
    ].slice(0, MAX_LOG_ENTRIES);
    await kvPutJson(env, KV_LOGS_KEY, next);
  } catch (err) {
    console.error("appendLog error:", err);
  }
}

function addDaysIctIso(days) {
  const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
  vnNow.setUTCDate(vnNow.getUTCDate() + days);
  return vnNow.toISOString().slice(0, 10);
}

function addMonthsIctIso(months) {
  const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
  vnNow.setUTCMonth(vnNow.getUTCMonth() + months);
  return vnNow.toISOString().slice(0, 10);
}

function parseFlexibleDate(raw) {
  const s = String(raw || "").trim();
  const mIso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (mIso) {
    const [, y, m, d] = mIso;
    const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    if (dt.getUTCFullYear() === Number(y) && dt.getUTCMonth() === Number(m) - 1 && dt.getUTCDate() === Number(d)) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    return null;
  }
  const mDmY = s.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/);
  if (mDmY) {
    const day = Number(mDmY[1]);
    const month = Number(mDmY[2]);
    const vnToday = new Date(Date.now() + 7 * 3600 * 1000);
    let year = mDmY[3] ? Number(mDmY[3]) : vnToday.getUTCFullYear();
    if (year < 100) year += 2000;
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
    if (!mDmY[3] && dt.getTime() < Date.UTC(vnToday.getUTCFullYear(), vnToday.getUTCMonth(), vnToday.getUTCDate())) {
      year += 1;
    }
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  return null;
}

function parseEmbedMedia(html) {
  const media = [];
  const seen = new Set();
  const photoRe = /class="(tgme_widget_message_photo_wrap|tgme_widget_message_video_thumb)[^"]*"[^>]*style="[^"]*background-image:url\(['"]?(https:\/\/cdn\d*\.telesco\.pe\/file\/[^'")]+)['"]?\)/g;
  for (const m of html.matchAll(photoRe)) {
    const u = m[2];
    if (!seen.has(u)) {
      seen.add(u);
      media.push({ u, v: m[1].includes("video") });
    }
  }
  const vidRe = /<video[^>]*src="(https:\/\/cdn\d*\.telesco\.pe\/file\/[^"]+)"/g;
  const vids = [...html.matchAll(vidRe)].map((m) => m[1]);
  let vi = 0;
  for (const entry of media) {
    if (entry.v && vi < vids.length) {
      entry.mp4 = vids[vi++];
    }
  }
  return media;
}

async function handleMediaRefresh(uid, env, origin) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid || cleanUid.length > 64) {
    return jsonResp({ error: "Invalid uid" }, 400, env, origin);
  }

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`https://media-cache.internal/v1/${encodeURIComponent(cleanUid)}`);
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const cachedData = await hit.json();
        return jsonResp(cachedData, 200, env, origin);
      }
    } catch {}
  }

  const listings = await kvGetJson(env, KV_LISTINGS_KEY, []);
  const item = listings.find((x) => x.uid === cleanUid);
  if (!item || !item.id) {
    return jsonResp({ error: "Not found" }, 404, env, origin);
  }

  const mSlug = String(item.tg_url || item.tg_link || "").match(/https?:\/\/t\.me\/([^/]+)\/\d+/i);
  const slug = mSlug ? mSlug[1] : (String(env.SOURCE_CHAT_USERNAME || "JerryapartmentinDANANG").replace(/^@/, ""));

  try {
    const tgResp = await fetch(`https://t.me/${slug}/${item.id}?embed=1`, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!tgResp.ok) {
      return jsonResp({ error: `Telegram HTTP ${tgResp.status}` }, 502, env, origin);
    }
    const html = await tgResp.text();
    const media = parseEmbedMedia(html);
    const payload = { ok: true, uid: cleanUid, media };
    if (cache && media.length > 0) {
      try {
        await cache.put(
          cacheKey,
          new Response(JSON.stringify(payload), {
            headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" },
          })
        );
      } catch {}
    }
    return jsonResp(payload, 200, env, origin);
  } catch (err) {
    return jsonResp({ error: err?.message || "Media fetch failed" }, 502, env, origin);
  }
}

const MAX_TRACK_BODY_BYTES = 4096;
const MAX_TRACK_ACTIVE_SEC = 14400; // Cap single-session duration at 4h
const MAX_TRACK_EVENTS = 20;

function formatDurationHuman(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  if (!sec) return "0с";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}ч ${m}м`;
  if (m > 0) return `${m}м ${String(s).padStart(2, "0")}с`;
  return `${s}с`;
}

async function handleAnalyticsTrack(request, env, origin, user, auth) {
  if (!env.DANANG_STATS_DB) {
    return jsonResp({ ok: true, disabled: true }, 200, env, origin);
  }
  const allowedOrigin = env.ALLOWED_ORIGIN || "*";
  if (!user && allowedOrigin !== "*" && origin && origin !== allowedOrigin) {
    return jsonResp({ error: "Forbidden origin" }, 403, env, origin);
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return jsonResp({ error: "Invalid body" }, 400, env, origin);
  }
  if (!rawBody || rawBody.length > MAX_TRACK_BODY_BYTES) {
    return jsonResp({ error: "Payload too large" }, 413, env, origin);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResp({ error: "Invalid JSON" }, 400, env, origin);
  }

  const sessionId = String(body?.session_id || "").trim();
  if (!isSafeUid(sessionId)) {
    return jsonResp({ error: "Invalid session_id" }, 400, env, origin);
  }

  const anonId = String(body?.anon_id || "").trim();
  if (!user && !isSafeUid(anonId)) {
    return jsonResp({ error: "Missing visitor id" }, 400, env, origin);
  }

  const visitorKey = user ? `tg:${user.id}` : `anon:${anonId}`;
  const tgUserId = user ? Number(user.id) : null;
  const username = user?.username ? String(user.username).slice(0, 64) : "";
  const firstName = user?.first_name ? String(user.first_name).slice(0, 64) : "";
  const role = user && auth?.allowed ? "admin" : "client";

  const langRaw = String(body?.lang || "").trim().toLowerCase();
  const lang = langRaw === "ru" || langRaw === "vi" || langRaw === "en" ? langRaw : "en";
  const platform = String(body?.platform || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24);
  const activeSec = Math.max(0, Math.min(MAX_TRACK_ACTIVE_SEC, Math.floor(Number(body?.active_sec) || 0)));

  const rawEvents = Array.isArray(body?.events) ? body.events.slice(0, MAX_TRACK_EVENTS) : [];
  const byUid = new Map();
  let batchViews = 0;
  let batchLeads = 0;
  for (const ev of rawEvents) {
    const uid = String(ev?.uid || "").trim();
    const kind = ev?.t === "lead" ? "lead" : (ev?.t === "view" ? "view" : "");
    if (!kind || !isSafeUid(uid)) continue;
    const prev = byUid.get(uid) || { views: 0, leads: 0 };
    if (kind === "lead") {
      prev.leads += 1;
      batchLeads += 1;
    } else {
      prev.views += 1;
      batchViews += 1;
    }
    byUid.set(uid, prev);
  }

  const nowMs = Date.now();
  const dayIct = addDaysIctIso(0);
  const stmts = [
    env.DANANG_STATS_DB.prepare(
      `INSERT INTO sessions (
        session_id, day_ict, visitor_key, tg_user_id, username, first_name,
        role, lang, platform, active_sec, views_count, leads_count, started_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        tg_user_id = COALESCE(sessions.tg_user_id, excluded.tg_user_id),
        username = CASE WHEN excluded.username != '' THEN excluded.username ELSE sessions.username END,
        first_name = CASE WHEN excluded.first_name != '' THEN excluded.first_name ELSE sessions.first_name END,
        role = CASE WHEN sessions.role = 'admin' OR excluded.role = 'admin' THEN 'admin' ELSE 'client' END,
        lang = excluded.lang,
        platform = CASE WHEN excluded.platform != '' THEN excluded.platform ELSE sessions.platform END,
        active_sec = MAX(sessions.active_sec, excluded.active_sec),
        views_count = sessions.views_count + excluded.views_count,
        leads_count = sessions.leads_count + excluded.leads_count,
        last_seen_at = MAX(sessions.last_seen_at, excluded.last_seen_at)`
    ).bind(
      sessionId, dayIct, visitorKey, tgUserId, username, firstName,
      role, lang, platform, activeSec, batchViews, batchLeads, nowMs, nowMs
    ),
  ];

  if (role === "client") {
    for (const [uid, counts] of byUid.entries()) {
      stmts.push(
        env.DANANG_STATS_DB.prepare(
          `INSERT INTO listing_events (day_ict, uid, views, leads) VALUES (?, ?, ?, ?)
           ON CONFLICT(day_ict, uid) DO UPDATE SET
             views = listing_events.views + excluded.views,
             leads = listing_events.leads + excluded.leads`
        ).bind(dayIct, uid, counts.views, counts.leads)
      );
    }
  }

  try {
    await env.DANANG_STATS_DB.batch(stmts);
    return jsonResp({ ok: true }, 200, env, origin);
  } catch (err) {
    console.error("Analytics D1 write error:", err);
    return jsonResp({ ok: false }, 200, env, origin);
  }
}

async function queryWindowStats(db, fromDayIct = null) {
  const where = fromDayIct ? "role = 'client' AND day_ict >= ?" : "role = 'client'";
  const args = fromDayIct ? [fromDayIct] : [];
  const row = await db.prepare(
    `SELECT
       COUNT(*) AS visits,
       COUNT(DISTINCT visitor_key) AS uniques,
       COALESCE(AVG(CASE WHEN active_sec > 0 THEN active_sec END), 0) AS avg_sec,
       SUM(CASE WHEN active_sec > 0 THEN 1 ELSE 0 END) AS engaged,
       COALESCE(SUM(views_count), 0) AS views,
       COALESCE(SUM(leads_count), 0) AS leads
     FROM sessions WHERE ${where}`
  ).bind(...args).first();

  const engaged = Number(row?.engaged || 0);
  let medianSec = 0;
  if (engaged > 0) {
    const offset = Math.floor((engaged - 1) / 2);
    const medRow = await db.prepare(
      `SELECT active_sec AS med FROM sessions WHERE ${where} AND active_sec > 0 ORDER BY active_sec LIMIT 1 OFFSET ?`
    ).bind(...args, offset).first();
    medianSec = Number(medRow?.med || 0);
  }

  return {
    visits: Number(row?.visits || 0),
    uniques: Number(row?.uniques || 0),
    avg_sec: Math.round(Number(row?.avg_sec || 0)),
    median_sec: medianSec,
    views: Number(row?.views || 0),
    leads: Number(row?.leads || 0),
  };
}

async function queryAnalyticsStats(env) {
  if (!env.DANANG_STATS_DB) {
    return { ok: false, error: "D1 DANANG_STATS_DB not bound" };
  }
  const today = addDaysIctIso(0);
  const d7 = addDaysIctIso(-6);
  const d30 = addDaysIctIso(-29);

  const [todayStats, d7Stats, d30Stats, allStats, topRes, langRes, platRes, adminRow] = await Promise.all([
    queryWindowStats(env.DANANG_STATS_DB, today),
    queryWindowStats(env.DANANG_STATS_DB, d7),
    queryWindowStats(env.DANANG_STATS_DB, d30),
    queryWindowStats(env.DANANG_STATS_DB, null),
    env.DANANG_STATS_DB.prepare(
      `SELECT uid, SUM(views) AS views, SUM(leads) AS leads
       FROM listing_events WHERE day_ict >= ?
       GROUP BY uid ORDER BY leads DESC, views DESC LIMIT 5`
    ).bind(d7).all(),
    env.DANANG_STATS_DB.prepare(
      `SELECT lang, COUNT(DISTINCT visitor_key) AS cnt
       FROM sessions WHERE role = 'client' AND day_ict >= ?
       GROUP BY lang ORDER BY cnt DESC LIMIT 5`
    ).bind(d30).all(),
    env.DANANG_STATS_DB.prepare(
      `SELECT COALESCE(NULLIF(platform, ''), 'web') AS platform, COUNT(DISTINCT visitor_key) AS cnt
       FROM sessions WHERE role = 'client' AND day_ict >= ?
       GROUP BY 1 ORDER BY cnt DESC LIMIT 5`
    ).bind(d30).all(),
    env.DANANG_STATS_DB.prepare(
      `SELECT COUNT(*) AS visits, COUNT(DISTINCT visitor_key) AS uniques
       FROM sessions WHERE role = 'admin' AND day_ict >= ?`
    ).bind(d7).first(),
  ]);

  return {
    ok: true,
    today_ict: today,
    windows: { today: todayStats, d7: d7Stats, d30: d30Stats, all: allStats },
    top_listings_7d: topRes?.results || [],
    langs_30d: langRes?.results || [],
    platforms_30d: platRes?.results || [],
    admins_7d: {
      visits: Number(adminRow?.visits || 0),
      uniques: Number(adminRow?.uniques || 0),
    },
  };
}

async function buildStatsReportText(env) {
  const stats = await queryAnalyticsStats(env);
  if (!stats.ok) {
    return "📊 Аналитика (D1) ещё не подключена: проверьте binding DANANG_STATS_DB и выполните schema.sql.";
  }

  const { today, d7, d30, all } = stats.windows;
  const listings = await kvGetJson(env, KV_LISTINGS_KEY, []);
  const byUid = new Map((Array.isArray(listings) ? listings : []).map((x) => [x.uid, x]));

  const fmtLine = (label, w) =>
    `${label}: ${w.uniques} уник. · ${w.visits} откр. · ⏱ ср. ${formatDurationHuman(w.avg_sec)} (мед. ${formatDurationHuman(w.median_sec)}) · 👁 ${w.views} · 💬 ${w.leads}`;

  const topLines = stats.top_listings_7d.length
    ? stats.top_listings_7d.map((r, i) => {
        const it = byUid.get(r.uid);
        const tag = it ? getListingShortId(it) : r.uid;
        const meta = it ? ` (${[it.district, it.price_m ? `${it.price_m}M` : ""].filter(Boolean).join(" · ")})` : "";
        return `${i + 1}. ${tag}${meta} — 👁 ${r.views} · 💬 ${r.leads}`;
      }).join("\n")
    : "• Пока нет данных за 7 дней";

  const langStr = stats.langs_30d.length
    ? stats.langs_30d.map((r) => `${String(r.lang || "en").toUpperCase()}: ${r.cnt}`).join(" · ")
    : "—";
  const platStr = stats.platforms_30d.length
    ? stats.platforms_30d.map((r) => `${r.platform}: ${r.cnt}`).join(" · ")
    : "—";

  return (
    `📊 Статистика Da Nang CRM (${stats.today_ict}, ICT UTC+7)\n` +
    `Только клиенты (без команды админов):\n\n` +
    `${fmtLine("📅 Сегодня", today)}\n` +
    `${fmtLine("📆 7 дней", d7)}\n` +
    `${fmtLine("🗓 30 дней", d30)}\n` +
    `📈 Всего: ${all.uniques} уник. · ${all.visits} откр. · 💬 ${all.leads}\n\n` +
    `🏆 Топ-5 квартир (7 дн.):\n${topLines}\n\n` +
    `🌐 Языки (30 дн.): ${langStr}\n` +
    `📱 Платформы (30 дн.): ${platStr}\n` +
    `🛠 Заходы команды (7 дн.): ${stats.admins_7d.uniques} уник. (${stats.admins_7d.visits} откр.)`
  );
}

function getListingShortId(item) {
  const uid = String(item?.uid || "");
  if (uid.startsWith("j_") && item?.id) return `#${item.id}`;
  return uid ? `#${uid}` : `#${item?.id || "?"}`;
}

function extractListingCandidatesFromMsg(msg) {
  const cands = [];
  const push = (v) => {
    const val = String(v || "").trim().replace(/^#/, "");
    if (val && !cands.includes(val)) cands.push(val);
  };
  const fwdMsgId = msg?.forward_origin?.message_id || msg?.forward_from_message_id;
  if (fwdMsgId) push(`j_${fwdMsgId}`);

  const body = `${msg?.text || ""}\n${msg?.caption || ""}`.trim();
  for (const m of body.matchAll(/(?:t\.me\/[^/\s]+\/|startapp=(?:j_)?)(\d{1,8}|[a-z0-9_-]+)/gi)) {
    push(m[1]);
  }
  for (const m of body.matchAll(/#(j_\d{1,8}|gs_[a-z0-9_-]+|\d{1,8})\b/gi)) {
    push(m[1]);
  }
  for (const m of body.matchAll(/\b(j_\d{1,8}|gs_[a-z0-9_-]+)\b/gi)) {
    push(m[1]);
  }
  const mCmd = body.match(/^\/(?:status|id|find)\s+#?(\S+)/i);
  if (mCmd) push(mCmd[1]);
  const mNum = body.match(/^#?(\d{1,7})$/);
  if (mNum) push(mNum[1]);
  return cands;
}

function findListingByCandidates(listings, cands) {
  for (const raw of cands) {
    const low = raw.toLowerCase();
    const hit = listings.find((x) =>
      String(x.uid || "").toLowerCase() === low ||
      (x.id && String(x.id).toLowerCase() === low) ||
      String(x.uid || "").toLowerCase() === `j_${low}`
    );
    if (hit) return hit;
  }
  return null;
}

function formatBotStatusLine(item, edit, lang = "en") {
  const st = edit?.status ?? item.status ?? "available";
  const avUntil = edit && "available_until" in edit ? edit.available_until : item.available_until;
  const rnUntil = edit && "rented_until" in edit ? edit.rented_until : item.rented_until;
  if (st === "available_until") {
    return lang === "ru"
      ? `⏳ Свободно до ${avUntil || "—"}`
      : lang === "vi"
        ? `⏳ Trống đến ${avUntil || "—"}`
        : `⏳ Free until ${avUntil || "—"}`;
  }
  if (st === "rented") {
    return lang === "ru"
      ? (rnUntil ? `🔒 Сдано до ${rnUntil}` : "🔒 Сдано")
      : lang === "vi"
        ? (rnUntil ? `🔒 Đã thuê đến ${rnUntil}` : "🔒 Đã thuê")
        : (rnUntil ? `🔒 Rented until ${rnUntil}` : "🔒 Rented");
  }
  return lang === "ru" ? "✅ Свободно" : lang === "vi" ? "✅ Đang trống" : "✅ Available";
}

function buildBotListingCard(item, edit, lang, env, notice = "") {
  const shortId = getListingShortId(item);
  const price = item.price_m ? `${item.price_m}M VND` : "—";
  const loc = [item.location, item.district].filter(Boolean).join(" · ");
  const stLine = formatBotStatusLine(item, edit, lang);
  const prefix = notice ? `${notice}\n\n` : "";
  const text = `${prefix}🏠 ${shortId} · ${item.room_type || "Listing"} · ${price}\n📍 ${loc || "Da Nang"}\n${stLine}`;

  const uid = item.uid;
  const rows = [
    [
      { text: lang === "ru" ? "✅ Свободно" : "✅ Available", callback_data: `ls:avail:${uid}` },
      { text: lang === "ru" ? "🔒 Сдано" : "🔒 Rented", callback_data: `ls:rent:${uid}` },
    ],
    [
      { text: lang === "ru" ? "📅 +2 нед" : "+2w", callback_data: `ls:d14:${uid}` },
      { text: lang === "ru" ? "📅 +1 мес" : "+1m", callback_data: `ls:m1:${uid}` },
      { text: lang === "ru" ? "📅 +3 мес" : "+3m", callback_data: `ls:m3:${uid}` },
      { text: lang === "ru" ? "📅 +6 мес" : "+6m", callback_data: `ls:m6:${uid}` },
    ],
    [
      { text: lang === "ru" ? "✏️ Своя дата" : "✏️ Custom date", callback_data: `ls:ask:${uid}` },
      ...(item.tg_url ? [{ text: lang === "ru" ? "✈️ Пост" : "✈️ Post", url: item.tg_url }] : []),
    ],
  ];
  if (env.APP_URL) {
    const sep = env.APP_URL.includes("?") ? "&" : "?";
    rows.push([{
      text: lang === "ru" ? "🗺 Открыть в карте" : "🗺 Open in App",
      web_app: { url: `${env.APP_URL}${sep}id=${encodeURIComponent(uid)}` },
    }]);
  }
  return { text, reply_markup: { inline_keyboard: rows } };
}

function buildHelpText(lang, allowed, isOwner) {
  const userHelp = {
    en:
      "📖 User Guide\n\n" +
      "• Open the map via /start. On mobile switch List/Map at the top; on a computer stretch the window edge to unlock wide views.\n" +
      "• Colors: 🔵 1BR · 🟣 2–3BR / Duplex / Penthouse · 🟢 House / Villa · ⚫ Studio. Dot next to price: 🟢 free now, 🟡 until date, 🔴 rented / freeing soon.\n" +
      "• If a building has several units, tap any price in the stack or '+' at the bottom.\n" +
      "• Use Filters (availability, type, price, beach distance, term) or Search by street/district/ID (like 9433).\n" +
      "• Tap ❤️ to save favorites, write private notes inside a card, and tap Message to send the manager a pre-filled link to that unit.\n\n" +
      "⚙️ Admin capabilities: managers can mark rented dates, auto-hide rented units until 14 days before move-out, see landlord phones & team notes, edit area/amenities, auto-collect new posts, and update statuses via the bot.",
    vi:
      "📖 Hướng dẫn sử dụng\n\n" +
      "• Mở bản đồ qua /start. Trên điện thoại đổi Danh sách/Bản đồ ở trên; trên máy tính kéo rộng cửa sổ để xem chia đôi.\n" +
      "• Màu sắc: 🔵 1PN · 🟣 2–3PN / Duplex / Penthouse · 🟢 Nhà / Villa · ⚫ Studio. Chấm cạnh giá: 🟢 trống, 🟡 trống đến ngày, 🔴 sắp trống.\n" +
      "• Tòa nhà có nhiều căn sẽ xếp thành cột giá — bấm vào giá hoặc nút '+' ở cuối cột.\n" +
      "• Dùng Bộ lọc (trạng thái, loại, giá, gần biển, thời hạn) hoặc Tìm kiếm theo đường/quận/ID (vd: 9433).\n" +
      "• Bấm ❤️ để lưu, viết ghi chú riêng trong thẻ và bấm Nhắn tin để gửi sẵn link mở căn hộ cho quản lý.\n\n" +
      "⚙️ Tính năng quản trị: quản lý đánh dấu ngày hết hạn, tự ẩn căn đã thuê trước 14 ngày hết hạn, xem SĐT chủ nhà & ghi chú nội bộ, sửa diện tích/tiện ích, tự thu thập tin mới và đổi trạng thái qua bot.",
    ru:
      "📖 Руководство по использованию\n\n" +
      "• Откройте карту через /start. На телефоне вверху есть Список/Карта, а на компьютере окно можно растянуть мышкой за край для широкого вида.\n" +
      "• Цвета ценников: 🔵 1 спальня · 🟣 2–3 спальни / Дуплекс / Пентхаус · 🟢 Дом / Вилла · ⚫ Студия.\n" +
      "• Точка слева от цены: 🟢 свободно сейчас · 🟡 свободно до даты · 🔴 занято, но скоро освободится.\n" +
      "• Если в доме несколько квартир, цены идут столбиком — нажмите на нужную цену или кнопку '+' внизу.\n" +
      "• В «Фильтрах» выберите актуальность, бюджет, тип и близость к морю; в «Поиске» можно искать по улице, району и номеру (например, 9433).\n" +
      "• Нажмите ❤️ для избранного, пишите свои заметки внутри карточки (их видите только вы), а кнопка «Написать» сразу отправит менеджеру номер и ссылку на объект.\n\n" +
      "⚙️ Возможности администратора: учёт дат освобождения, автоскрытие сданных объектов с возвратом за 14 дней до выезда, телефоны собственников, заметки команды, редактирование площади/удобств, автосбор постов и смена статуса через бота.",
  };
  let out = userHelp[lang] || userHelp.en;
  if (allowed) {
    const adminHelp = {
      en:
        "\n\n🛠 Admin Guide\n" +
        "• Forward a client message/post or send a number (e.g. 9433) here — the bot sends buttons (+2w, +1m, +3m, +6m, Custom date like 15.01.2027, Open in App).\n" +
        "• Commands: /stats (usage analytics), /logs (sync status & events), /cancel (abort date input)" +
        (isOwner ? ", /admins, /del_admin @username, /group_button." : "."),
      vi:
        "\n\n🛠 Hướng dẫn quản trị\n" +
        "• Chuyển tiếp tin nhắn/bài đăng hoặc gửi số ID (vd: 9433) vào đây để đổi trạng thái ngay bằng nút (+2w, +1m, +3m, +6m, Ngày khác 15.01.2027).\n" +
        "• Lệnh: /stats (thống kê truy cập), /logs (trạng thái đồng bộ & nhật ký), /cancel (hủy nhập ngày)" +
        (isOwner ? ", /admins, /del_admin @username, /group_button." : "."),
      ru:
        "\n\n🛠 Руководство администратора\n" +
        "• Перешлите сюда сообщение клиента/пост из группы или просто напишите номер (напр. 9433) — бот пришлёт кнопки (+2 нед, +1/+3/+6 мес, Своя дата 15.01.2027, Открыть в карте).\n" +
        "• Команды: /stats (статистика посещаемости), /logs (состояние автосинка и события), /cancel (отмена ввода даты)" +
        (isOwner ? ", /admins, /del_admin @ник, /group_button." : "."),
    };
    out += adminHelp[lang] || adminHelp.en;
  }
  return out;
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
    ownerMenuHint: "\n\n⚙️ Admin management: /admins · Logs: /logs · Help: /help\n💡 Forward a post/message or send ID (e.g. 9433) to change status.",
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
    ownerMenuHint: "\n\n⚙️ Quản lý admin: /admins · Nhật ký: /logs · Trợ giúp: /help\n💡 Chuyển tiếp tin nhắn hoặc gửi ID (vd: 9433) để đổi trạng thái.",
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
    ownerMenuHint: "\n\n⚙️ Админы: /admins · Логи: /logs · Справка: /help\n💡 Перешлите пост/сообщение или отправьте ID (напр. 9433), чтобы сменить статус.",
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
  if (!ownerId) return { sent: false };

  const pending = await kvGetJson(env, KV_PENDING_KEY, {});
  const uidKey = String(user.id);
  const existing = pending[uidKey];
  const existingTs = existing ? Date.parse(existing.requested_at || "") : 0;
  if (existing && Number.isFinite(existingTs) && (Date.now() - existingTs) < ACCESS_REQUEST_COOLDOWN_MS) {
    return { sent: false, alreadyPending: true };
  }

  pending[uidKey] = {
    id: user.id,
    username: user.username || "",
    first_name: user.first_name || "",
    last_name: user.last_name || "",
    language_code: user.language_code || "",
    requested_at: new Date().toISOString(),
  };

  // Cap pending dictionary at 200 oldest-evicted entries
  const keys = Object.keys(pending);
  if (keys.length > 200) {
    keys.sort((a, b) => Date.parse(pending[a]?.requested_at || 0) - Date.parse(pending[b]?.requested_at || 0));
    for (const oldKey of keys.slice(0, keys.length - 200)) {
      delete pending[oldKey];
    }
  }

  await kvPutJson(env, KV_PENDING_KEY, pending);
  await appendLog(env, "admin_request", formatUserLabel(user));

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
  return { sent: true };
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
    const rawData = String(cq.data || "");

    // Listing quick status buttons (any authorized admin: owner or approved)
    if (rawData.startsWith("ls:")) {
      const { allowed } = await isAuthorizedAdmin(env, fromId);
      if (!allowed) {
        await tgApi(env.BOT_TOKEN, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Admin access required",
          show_alert: true,
        });
        return new Response("ok");
      }
      const [, op, ...uidParts] = rawData.split(":");
      const uid = uidParts.join(":");
      const [listings, crmState] = await Promise.all([
        kvGetJson(env, KV_LISTINGS_KEY, []),
        kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [] }),
      ]);
      const item = listings.find((x) => x.uid === uid);
      if (!item) {
        await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id, text: "Listing not found", show_alert: true });
        return new Response("ok");
      }

      if (op === "ask") {
        await kvPutJson(env, `${KV_BOT_PROMPT_PREFIX}${fromId}`, { uid, expires_at: Date.now() + 10 * 60 * 1000 });
        await tgApi(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env.BOT_TOKEN, "sendMessage", {
          chat_id: fromId,
          text: cqLang === "ru"
            ? `📅 Пришлите дату, до которой сдан ${getListingShortId(item)} (например 15.01.2027 или 2027-01-15).\nДля отмены: /cancel`
            : `📅 Send rented-until date for ${getListingShortId(item)} (e.g. 15.01.2027 or 2027-01-15).\n/cancel to abort`,
        });
        return new Response("ok");
      }

      let patch = null;
      if (op === "avail") patch = { status: "available", available_until: null, rented_until: null };
      else if (op === "rent") patch = { status: "rented", rented_until: null, available_until: null };
      else if (op === "d14") patch = { status: "rented", rented_until: addDaysIctIso(14), available_until: null };
      else if (op === "m1") patch = { status: "rented", rented_until: addMonthsIctIso(1), available_until: null };
      else if (op === "m3") patch = { status: "rented", rented_until: addMonthsIctIso(3), available_until: null };
      else if (op === "m6") patch = { status: "rented", rented_until: addMonthsIctIso(6), available_until: null };

      if (patch) {
        patch.updated_at = new Date().toISOString().slice(0, 10);
        patch.updated_by = cq.from?.username ? `@${cq.from.username}` : String(fromId);
        crmState.edits = crmState.edits || {};
        crmState.edits[uid] = { ...(crmState.edits[uid] || {}), ...patch };
        crmState.updated_at = new Date().toISOString();
        await kvPutJson(env, KV_STATE_KEY, crmState);
        await appendLog(env, "bot_status", `${getListingShortId(item)} -> ${patch.status}${patch.rented_until ? ` until ${patch.rented_until}` : ""} (${patch.updated_by})`);

        const card = buildBotListingCard(item, crmState.edits[uid], cqLang, env);
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: card.text,
          reply_markup: card.reply_markup,
        });
        await tgApi(env.BOT_TOKEN, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: cqLang === "ru" ? "✅ Статус сохранён" : "✅ Saved",
        });
      }
      return new Response("ok");
    }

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
        await appendLog(env, "admin_approved", formatUserLabel(reqUser));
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
      await appendLog(env, "admin_revoked", `ID ${targetId}`);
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
      const isFreshBatch = !prevSync.pending;
      if (isFreshBatch || (now - (prevSync.last_seen_at || 0)) >= GROUP_KV_COOLDOWN_MS) {
        await kvPutJson(env, KV_GROUP_SYNC_KEY, {
          pending: true,
          first_seen_at: prevSync.pending && prevSync.first_seen_at ? prevSync.first_seen_at : now,
          last_seen_at: now,
          last_message_id: groupMsg.message_id || prevSync.last_message_id || 0,
          chat_id: groupMsg.chat?.id || null,
        });
        if (isFreshBatch) {
          await appendLog(env, "group_post", `#${groupMsg.message_id || "?"} queued (3m debounce)`);
        }
      }
    }
    return new Response("ok");
  }

  // 3. Handle private-chat messages & commands only (ignore non-private chats)
  const msg = update.message;
  if (!msg?.from || msg.chat?.type !== "private") return new Response("ok");
  if (msg.from.is_bot) return new Response("ok");
  const text = String(msg.text || msg.caption || "").trim();
  const hasForward = Boolean(msg.forward_origin || msg.forward_from_message_id);
  if (!text && !hasForward) return new Response("ok");

  const user = msg.from;
  const userLang = normalizeBotLang(user.language_code);
  const { allowed, isOwner } = await isAuthorizedAdmin(env, user.id);

  if (text.startsWith("/help")) {
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: buildHelpText(userLang, allowed, isOwner),
      reply_markup: env.APP_URL ? miniAppButton(env, userLang) : undefined,
    });
    return new Response("ok");
  }

  if (text.startsWith("/stats")) {
    if (!allowed) {
      await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: bt(userLang, "ownerOnly") });
      return new Response("ok");
    }
    const statsText = await buildStatsReportText(env);
    await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: statsText });
    return new Response("ok");
  }

  if (text.startsWith("/logs")) {
    if (!allowed) {
      await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: bt(userLang, "ownerOnly") });
      return new Response("ok");
    }
    const [groupMeta, syncRep, logs] = await Promise.all([
      kvGetJson(env, KV_GROUP_SYNC_KEY, {}),
      kvGetJson(env, KV_SYNC_REPORT_KEY, null),
      kvGetJson(env, KV_LOGS_KEY, []),
    ]);

    const groupLine = groupMeta?.pending
      ? `⏳ Ждёт синка (пост #${groupMeta.last_message_id || "?"}, последн. в ${formatVietnamTime(groupMeta.last_seen_at, false)})`
      : (groupMeta?.last_dispatched_at
        ? `✅ Очередь пуста (последний запуск ${formatVietnamTime(groupMeta.last_dispatched_at)})`
        : "ℹ️ Групповых триггеров ещё не было");

    const syncLine = syncRep
      ? `🔄 Последний sync (${syncRep.mode || "fast"} · ${formatVietnamTime(syncRep.ts)}): +${syncRep.added || 0} / -${syncRep.removed || 0}, всего ${syncRep.total || 0}, cursor #${syncRep.last_scanned_id || "?"}, Groq=${syncRep.llm_enabled ? "ON" : "OFF"}, errors=${syncRep.errors || 0}`
      : "🔄 Отчётов sync_public.py ещё нет";

    const logLines = Array.isArray(logs) && logs.length
      ? logs.slice(0, 15).map((l) => `• [${formatVietnamTime(l.ts)}] ${l.event}: ${l.detail}`).join("\n")
      : "• Логи пока пусты";

    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: `📋 Логи Da Nang CRM (ICT UTC+7)\n\n${groupLine}\n${syncLine}\n\nПоследние события:\n${logLines}`,
    });
    return new Response("ok");
  }

  if (text.startsWith("/group_button")) {
    if (!isOwner) {
      await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: bt(userLang, "ownerOnly") });
      return new Response("ok");
    }
    const argParts = text.trim().split(/\s+/);
    const shortArg = argParts[1] && /^[a-zA-Z0-9_]{2,32}$/.test(argParts[1]) ? argParts[1] : "";
    let botUsername = String(env.BOT_USERNAME || "").replace(/^@/, "");
    if (!botUsername) {
      try {
        const me = await tgApi(env.BOT_TOKEN, "getMe", {});
        if (me?.ok && me.result?.username) botUsername = me.result.username;
      } catch {}
    }
    if (!botUsername) botUsername = "DaNangJerry_bot";

    const miniAppUrl = shortArg
      ? `https://t.me/${botUsername}/${shortArg}`
      : `https://t.me/${botUsername}?startapp=map`;

    const groupMeta = await kvGetJson(env, KV_GROUP_SYNC_KEY, {});
    const slug = String(env.SOURCE_CHAT_USERNAME || "JerryapartmentinDANANG").replace(/^@/, "");
    const targetChat = env.SOURCE_CHAT_ID || groupMeta?.chat_id || (slug ? `@${slug}` : "");
    if (!targetChat) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: "⚠️ Не задан SOURCE_CHAT_ID или SOURCE_CHAT_USERNAME группы.",
      });
      return new Response("ok");
    }

    const postText =
      "🏠 Interactive Map of Available Apartments in Da Nang\n" +
      "🏠 Интерактивная карта свободных квартир в Дананге\n\n" +
      "📍 Filter by district, budget, distance to the beach & real availability\n" +
      "📍 Фильтры по району, бюджету, расстоянию до пляжа и актуальности\n\n" +
      "👇 Tap the button below to open the catalog in Telegram:";

    const pubResp = await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: targetChat,
      text: postText,
      reply_markup: {
        inline_keyboard: [[{ text: "🗺 Open Map / Открыть карту", url: miniAppUrl }]],
      },
    });

    if (pubResp?.ok) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text:
          `✅ Пост с кнопкой опубликован в группе (${slug ? `@${slug}` : targetChat}).\n` +
          `Джерри осталось нажать на сообщение → Закрепить (Pin).\n\n` +
          `🔗 Кнопка ведёт на: ${miniAppUrl}`,
      });
    } else {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text:
          `⚠️ Не удалось отправить пост в группу: ${pubResp?.description || "Telegram error"}\n\n` +
          `Убедитесь, что @${botUsername} добавлен в администраторы группы с правом отправки сообщений, и повторите /group_button.`,
      });
    }
    return new Response("ok");
  }

  if (text.startsWith("/cancel")) {
    await env.DANANG_CRM_KV.delete(`${KV_BOT_PROMPT_PREFIX}${user.id}`);
    await tgApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: userLang === "ru" ? "Отменено." : "Cancelled.",
    });
    return new Response("ok");
  }

  // Handle pending custom date input or forwarded message / listing ID from authorized admin
  if (allowed && !text.startsWith("/start") && !text.startsWith("/help") && !text.startsWith("/stats") && !text.startsWith("/logs") && !text.startsWith("/group_button") && !text.startsWith("/admins") && !text.startsWith("/del_admin") && !text.startsWith("/remove_admin") && !text.startsWith("/admin_request") && !text.startsWith("/request")) {
    const promptKey = `${KV_BOT_PROMPT_PREFIX}${user.id}`;
    const pendingPrompt = await kvGetJson(env, promptKey, null);
    if (pendingPrompt?.uid && pendingPrompt.expires_at > Date.now()) {
      const parsedDate = parseFlexibleDate(text);
      if (parsedDate) {
        const [listings, crmState] = await Promise.all([
          kvGetJson(env, KV_LISTINGS_KEY, []),
          kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [] }),
        ]);
        const item = listings.find((x) => x.uid === pendingPrompt.uid);
        await env.DANANG_CRM_KV.delete(promptKey);
        if (item) {
          const patch = {
            status: "rented",
            rented_until: parsedDate,
            available_until: null,
            updated_at: new Date().toISOString().slice(0, 10),
            updated_by: user.username ? `@${user.username}` : String(user.id),
          };
          crmState.edits = crmState.edits || {};
          crmState.edits[item.uid] = { ...(crmState.edits[item.uid] || {}), ...patch };
          crmState.updated_at = new Date().toISOString();
          await kvPutJson(env, KV_STATE_KEY, crmState);
          await appendLog(env, "bot_status", `${getListingShortId(item)} -> rented until ${parsedDate} (${patch.updated_by})`);

          const card = buildBotListingCard(item, crmState.edits[item.uid], userLang, env, userLang === "ru" ? `✅ Сохранено: сдано до ${parsedDate}` : `✅ Saved: rented until ${parsedDate}`);
          await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: card.text, reply_markup: card.reply_markup });
          return new Response("ok");
        }
      }
    }

    const cands = extractListingCandidatesFromMsg(msg);
    if (cands.length > 0) {
      const [listings, crmState] = await Promise.all([
        kvGetJson(env, KV_LISTINGS_KEY, []),
        kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [] }),
      ]);
      const item = findListingByCandidates(listings, cands);
      if (item) {
        const card = buildBotListingCard(item, crmState.edits?.[item.uid], userLang, env);
        await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: card.text, reply_markup: card.reply_markup });
      } else {
        await tgApi(env.BOT_TOKEN, "sendMessage", {
          chat_id: user.id,
          text: userLang === "ru" ? `⚠️ Объект (${cands[0]}) не найден в базе.` : `⚠️ Listing (${cands[0]}) not found.`,
        });
      }
      return new Response("ok");
    }

    if (pendingPrompt?.uid && pendingPrompt.expires_at > Date.now()) {
      await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: user.id,
        text: userLang === "ru" ? "Не распознал дату. Введите в формате 15.01.2027 (или /cancel):" : "Invalid date. Try 15.01.2027 (or /cancel):",
      });
      return new Response("ok");
    }
  }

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

  // Support `/start <uid|id>` deep-link fallback if Main Mini App is not configured yet
  const startMatch = text.match(/^\/start(?:@\S+)?\s+([^\s]+)/i);
  if (startMatch && env.APP_URL) {
    const startArg = startMatch[1].replace(/^#/, "").trim();
    if (isSafeUid(startArg) || /^\d{1,8}$/.test(startArg)) {
      const listings = await kvGetJson(env, KV_LISTINGS_KEY, []);
      const found = findListingByCandidates(listings, [startArg]);
      if (found) {
        if (allowed) {
          const crmState = await kvGetJson(env, KV_STATE_KEY, { edits: {}, favs: [] });
          const card = buildBotListingCard(found, crmState.edits?.[found.uid], userLang, env);
          await tgApi(env.BOT_TOKEN, "sendMessage", { chat_id: user.id, text: card.text, reply_markup: card.reply_markup });
        } else {
          const sep = env.APP_URL.includes("?") ? "&" : "?";
          await tgApi(env.BOT_TOKEN, "sendMessage", {
            chat_id: user.id,
            text: `🏠 ${getListingShortId(found)} · ${found.room_type || ""} · ${found.price_m ? `${found.price_m}M VND` : ""}`,
            reply_markup: {
              inline_keyboard: [[{
                text: bt(userLang, "openAppBtn"),
                web_app: { url: `${env.APP_URL}${sep}id=${encodeURIComponent(found.uid)}` },
              }]],
            },
          });
        }
        return new Response("ok");
      }
    }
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
    await appendLog(env, "sync_dispatch", `Triggered ${workflow} for #${syncMeta.last_message_id || "?"}`);
    console.log(`Dispatched ${repo}/${workflow} for message #${syncMeta.last_message_id || "?"}`);
  } else {
    const errTxt = await resp.text().catch(() => "");
    await appendLog(env, "sync_dispatch_err", `HTTP ${resp.status}: ${errTxt.slice(0, 100)}`, "error");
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

    if (url.pathname === "/internal/sync-log" && request.method === "POST") {
      const secretHdr = request.headers.get("X-Sync-Secret") || "";
      if (!env.SYNC_SECRET || !timingSafeEqualHex(secretHdr, env.SYNC_SECRET)) {
        return jsonResp({ error: "Forbidden" }, 403, env, origin);
      }
      const rep = await request.json();
      await kvPutJson(env, KV_SYNC_REPORT_KEY, rep);
      if (rep.added > 0 || rep.removed > 0 || rep.errors > 0 || rep.mode === "full" || rep.sheets_changed) {
        const summary = `${rep.mode || "fast"} +${rep.added || 0}/-${rep.removed || 0} total=${rep.total || 0} #${rep.last_scanned_id || "?"}${rep.errors ? ` err=${rep.errors}` : ""}`;
        await appendLog(env, rep.errors ? "sync_warn" : "sync_ok", summary, rep.errors ? "warn" : "info");
      }
      return jsonResp({ ok: true }, 200, env, origin);
    }

    // Public media refresh endpoint for expired telesco.pe CDN URLs (edge-cached 6h)
    if (url.pathname.startsWith("/api/media/") && request.method === "GET") {
      const uid = decodeURIComponent(url.pathname.slice("/api/media/".length));
      return handleMediaRefresh(uid, env, origin);
    }

    // All /api/* routes handle Telegram WebApp initData (public client read + admin-only writes)
    if (url.pathname.startsWith("/api/")) {
      const initData = request.headers.get("X-Telegram-Init-Data") || "";
      const user = initData ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
      const auth = user ? await isAuthorizedAdmin(env, user.id) : { allowed: false, isOwner: false };

      // Lightweight session & engagement analytics stored in D1 (separate from KV quota)
      if (url.pathname === "/api/track" && request.method === "POST") {
        return handleAnalyticsTrack(request, env, origin, user, auth);
      }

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
        if (!isSafeUid(uid)) return jsonResp({ error: "Invalid uid" }, 400, env, origin);

        const key = `${KV_CLIENT_PREFIX}${user.id}`;
        const clientState = await kvGetJson(env, key, { favs: [], notes: {} });
        const favSet = new Set(Array.isArray(clientState.favs) ? clientState.favs : []);
        if (body?.active) {
          if (!favSet.has(uid) && favSet.size >= MAX_CLIENT_ITEMS) {
            return jsonResp({ error: "Favorites limit reached" }, 400, env, origin);
          }
          favSet.add(uid);
        } else {
          favSet.delete(uid);
        }
        clientState.favs = [...favSet];
        await kvPutJson(env, key, clientState);
        return jsonResp({ ok: true, favs: clientState.favs }, 200, env, origin);
      }

      if (url.pathname === "/api/client-note" && request.method === "POST") {
        if (!user) return jsonResp({ error: "Telegram auth required" }, 401, env, origin);
        const body = await request.json();
        const uid = String(body?.uid || "").trim();
        if (!isSafeUid(uid)) return jsonResp({ error: "Invalid uid" }, 400, env, origin);

        const note = String(body?.note ?? "").trim().slice(0, 1000);
        const key = `${KV_CLIENT_PREFIX}${user.id}`;
        const clientState = await kvGetJson(env, key, { favs: [], notes: {} });
        clientState.notes = clientState.notes && typeof clientState.notes === "object" ? clientState.notes : {};
        if (note) {
          if (!Object.hasOwn(clientState.notes, uid) && Object.keys(clientState.notes).length >= MAX_CLIENT_ITEMS) {
            return jsonResp({ error: "Notes limit reached" }, 400, env, origin);
          }
          clientState.notes[uid] = note;
        } else {
          delete clientState.notes[uid];
        }
        await kvPutJson(env, key, clientState);
        return jsonResp({ ok: true }, 200, env, origin);
      }

      if (!user) {
        return jsonResp({ error: "Invalid or missing Telegram initData" }, 401, env, origin);
      }

      if (url.pathname === "/api/request-access" && request.method === "POST") {
        if (auth.allowed) return jsonResp({ ok: true, role: "admin", isOwner: auth.isOwner }, 200, env, origin);
        const res = await sendAccessRequestToOwner(env, user);
        return jsonResp({ ok: true, requested: true, alreadyPending: Boolean(res?.alreadyPending) }, 200, env, origin);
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

      if (url.pathname === "/api/stats" && request.method === "GET") {
        const stats = await queryAnalyticsStats(env);
        return jsonResp(stats, stats.ok ? 200 : 503, env, origin);
      }

      if (url.pathname === "/api/edit" && request.method === "POST") {
        const body = await request.json();
        const uid = String(body?.uid || "").trim();
        if (!isSafeUid(uid)) {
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
