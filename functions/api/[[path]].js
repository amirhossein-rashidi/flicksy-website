// Flicksy web API (Cloudflare Pages Function: runs inside the flicksy-website project,
// answers every /api/* address). Step 2: sign up and sign in with an emailed code.
// Same users table as the Telegram Mini App. A person whose verified email is already
// in `users` (added inside the Mini App) signs in to THAT account, so nothing is ever
// duplicated. A new email creates a web-only account.

const CODE_MINUTES = 10;
const RESEND_SECONDS = 60;
const MAX_SENDS_PER_EMAIL_PER_DAY = 5;
const MAX_WRONG_TRIES = 5;
const DEFAULT_DAILY_LIMIT = 90;
const SESSION_DAYS = 30;
const LANGS = ["en", "fa", "ar", "tr", "ru", "es", "fr", "de"];
const DEFAULT_ORIGINS = ["https://flicksy.cv", "https://www.flicksy.cv"];

// ---------- small helpers ----------

function allowedOrigins(env) {
  const raw = typeof env.ALLOWED_ORIGINS === "string" ? env.ALLOWED_ORIGINS : "";
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

function originOk(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return origin === new URL(request.url).origin || allowedOrigins(env).includes(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (origin && originOk(request, env)) {
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-max-age": "86400",
      vary: "Origin",
    };
  }
  return { vary: "Origin" };
}

function reply(request, env, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status: status,
    headers: Object.assign(
      {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
      corsHeaders(request, env),
      extra
    ),
  });
}

async function readBody(request) {
  try {
    const text = await request.text();
    if (text.length > 4096) return {};
    const b = JSON.parse(text);
    return b && typeof b === "object" ? b : {};
  } catch (e) {
    return {};
  }
}

function validEmail(e) {
  return typeof e === "string" && e.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[A-Za-z]{2,}$/.test(e);
}

function sqlNow(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

function parseSql(s) {
  return Date.parse(String(s).replace(" ", "T") + "Z");
}

function hex(buf) {
  return Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function sha256(text) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function makeCode() {
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  return String(n[0] % 1000000).padStart(6, "0");
}

function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return "fw_" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Web-only people get a made-up NEGATIVE Telegram ID far below anything Telegram uses
// (users, groups and channels), so no real chat can ever match it.
function fakeTelegramId() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return -(1000000000000000 + n);
}

// Light in-memory brake per IP (this copy of the Worker only): 20 code requests / 10 minutes.
const ipHits = new Map();
function ipBlocked(ip) {
  const now = Date.now();
  const arr = (ipHits.get(ip) || []).filter((t) => now - t < 600000);
  arr.push(now);
  ipHits.set(ip, arr);
  if (ipHits.size > 5000) ipHits.clear();
  return arr.length > 20;
}

function changed(result) {
  return !!(result && result.meta && result.meta.changes);
}

// ---------- email ----------

function emailHtml(code) {
  const p = "margin:0;padding:0;font-size:1em;padding-top:0.5em;padding-bottom:0.5em";
  return (
    '<table border="0" width="100%" cellpadding="0" cellspacing="0" role="presentation" align="center"><tbody><tr>' +
    '<td dir="ltr" lang="en" style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Oxygen,Ubuntu,Cantarell,\'Fira Sans\',\'Droid Sans\',\'Helvetica Neue\',sans-serif;font-size:1em;line-height:155%">' +
    '<table align="center" width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%"><tbody><tr><td style="padding:0">' +
    '<p style="' + p + '">Welcome to Flicksy!</p>' +
    '<p style="' + p + '">Your login code is:</p>' +
    '<p style="' + p + ';font-size:2em;font-weight:700;letter-spacing:0.18em">' + code + "</p>" +
    '<p style="' + p + '">This code expires in ' + CODE_MINUTES + " minutes.</p>" +
    '<p style="' + p + '">With Flicksy you can track the films and series you\'ve watched, follow new episodes, and build your own watchlist.</p>' +
    '<p style="' + p + '">If you didn\'t request this email, just ignore it.</p>' +
    '<p style="' + p + '">Flicksy</p>' +
    "</td></tr></tbody></table></td></tr></tbody></table>"
  );
}

async function sendMail(env, to, code) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return { ok: false, reason: "not_configured" };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [to],
        subject: "Your Flicksy code",
        html: emailHtml(code),
        text:
          "Welcome to Flicksy!\n\nYour login code is: " + code + "\n\nThis code expires in " + CODE_MINUTES +
          " minutes.\n\nIf you didn't request this email, just ignore it.\n\nFlicksy",
      }),
    });
    if (res.ok) return { ok: true };
    // Resend says why it refused (for example "domain is not verified"); keep a short copy
    let why = "";
    try {
      const j = await res.json();
      why = String((j && (j.message || j.name)) || "").slice(0, 160);
    } catch (e) {
      // no readable reason
    }
    console.error("resend refused", res.status, why);
    return { ok: false, reason: "resend_" + res.status + (why ? ": " + why : "") };
  } catch (e) {
    console.error("resend unreachable", String(e));
    return { ok: false, reason: "resend_unreachable" };
  }
}

// ---------- users and sessions ----------

const USER_FIELDS = "id, display_name, username, photo_url, public_id, email, app_lang, language_code, is_private, created_at";

function publicUser(u) {
  return {
    id: u.id,
    display_name: u.display_name,
    username: u.username || null,
    photo_url: u.photo_url || null,
    public_id: u.public_id || null,
    email: u.email || null,
    app_lang: u.app_lang || null,
    is_private: !!u.is_private,
    created_at: u.created_at,
  };
}

async function assignPublicId(env, userId) {
  for (let i = 0; i < 6; i++) {
    const n = new Uint32Array(1);
    crypto.getRandomValues(n);
    const id = String(10000000 + (n[0] % 90000000));
    try {
      await env.DB.prepare("UPDATE users SET public_id = ?1 WHERE id = ?2 AND public_id IS NULL").bind(id, userId).run();
      return;
    } catch (e) {
      // that number is taken: try another
    }
  }
}

async function findByEmail(env, email) {
  return await env.DB.prepare("SELECT " + USER_FIELDS + " FROM users WHERE lower(email) = ?1").bind(email).first();
}

async function createWebUser(env, email, lang) {
  const name = email.split("@")[0].slice(0, 40) || "User";
  const appLang = LANGS.includes(lang) ? lang : null;
  for (let i = 0; i < 5; i++) {
    try {
      await env.DB.prepare(
        "INSERT INTO users (telegram_id, display_name, email, email_verified_at, language_code, app_lang, is_private, last_seen_at) " +
          "VALUES (?1, ?2, ?3, datetime('now'), ?4, ?4, 0, datetime('now'))"
      )
        .bind(fakeTelegramId(), name, email, appLang)
        .run();
    } catch (e) {
      // either the made-up ID was taken (try again) or the same email was created a moment ago
      const again = await findByEmail(env, email);
      if (again) return { user: again, isNew: false };
      continue;
    }
    const u = await findByEmail(env, email);
    if (u) {
      if (!u.public_id) await assignPublicId(env, u.id);
      return { user: await findByEmail(env, email), isNew: true };
    }
  }
  return null;
}

async function startSession(env, userId) {
  const token = randomToken();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO web_sessions (token_hash, user_id, created_at, expires_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?3)")
    .bind(await sha256(token), userId, sqlNow(now), sqlNow(now + SESSION_DAYS * 86400000))
    .run();
  return token;
}

async function sessionUser(request, env) {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer fw_")) return null;
  const token = h.slice(7).trim();
  if (token.length < 20 || token.length > 100) return null;
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    "SELECT s.expires_at, s.last_used_at, " + USER_FIELDS.split(", ").map((f) => "u." + f).join(", ") +
      " FROM web_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1"
  ).bind(hash).first();
  if (!row) return null;
  const now = Date.now();
  if (parseSql(row.expires_at) <= now) {
    await env.DB.prepare("DELETE FROM web_sessions WHERE token_hash = ?1").bind(hash).run();
    return null;
  }
  // refresh at most once a day, so a visit costs no write most of the time
  if (!row.last_used_at || now - parseSql(row.last_used_at) > 86400000) {
    await env.DB.prepare("UPDATE web_sessions SET last_used_at = ?2, expires_at = ?3 WHERE token_hash = ?1")
      .bind(hash, sqlNow(now), sqlNow(now + SESSION_DAYS * 86400000))
      .run();
  }
  return { hash, user: row };
}

// ---------- routes ----------

async function handleEmailCode(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "?";
  if (ipBlocked(ip)) return reply(request, env, { error: "slow_down" }, 429);

  const b = await readBody(request);
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!validEmail(email)) return reply(request, env, { error: "bad_email" }, 400);

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const prev = await env.DB.prepare("SELECT last_sent_at, sends_day, sends_today FROM web_login_codes WHERE email = ?1").bind(email).first();
  let sendsToday = 1;
  if (prev) {
    const since = (now - parseSql(prev.last_sent_at)) / 1000;
    if (since < RESEND_SECONDS) {
      return reply(request, env, { error: "wait", retry_after: Math.ceil(RESEND_SECONDS - since) }, 429);
    }
    if (prev.sends_day === today) {
      if (prev.sends_today >= MAX_SENDS_PER_EMAIL_PER_DAY) return reply(request, env, { error: "daily_limit" }, 429);
      sendsToday = prev.sends_today + 1;
    }
  }

  const code = makeCode();
  const codeHash = await sha256(code + ":" + email);
  const expires = sqlNow(now + CODE_MINUTES * 60000);
  // Reserve this email in ONE step, so many requests sent at the same moment send only one email.
  const reserved = prev
    ? await env.DB.prepare(
        "UPDATE web_login_codes SET code_hash = ?2, expires_at = ?3, attempts = 0, last_sent_at = ?4, sends_day = ?5, sends_today = ?6 WHERE email = ?1 AND last_sent_at = ?7"
      ).bind(email, codeHash, expires, sqlNow(now), today, sendsToday, prev.last_sent_at).run()
    : await env.DB.prepare(
        "INSERT OR IGNORE INTO web_login_codes (email, code_hash, expires_at, attempts, last_sent_at, sends_day, sends_today) VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)"
      ).bind(email, codeHash, expires, sqlNow(now), today, sendsToday).run();
  if (!changed(reserved)) return reply(request, env, { error: "wait", retry_after: RESEND_SECONDS }, 429);

  // nothing was sent: give the reserved slot back
  const release = async () => {
    if (!prev) {
      await env.DB.prepare("DELETE FROM web_login_codes WHERE email = ?1").bind(email).run();
      return;
    }
    await env.DB.prepare("UPDATE web_login_codes SET code_hash = '', last_sent_at = ?2, sends_day = ?3, sends_today = ?4 WHERE email = ?1")
      .bind(email, prev.last_sent_at, prev.sends_day, prev.sends_today)
      .run();
  };

  // one shared counter for the whole app (same table the Mini App uses)
  const limit = parseInt(env.EMAIL_DAILY_LIMIT, 10) || DEFAULT_DAILY_LIMIT;
  await env.DB.prepare("INSERT OR IGNORE INTO email_quota (day, sent) VALUES (?1, 0)").bind(today).run();
  const q = await env.DB.prepare("UPDATE email_quota SET sent = sent + 1 WHERE day = ?1 AND sent < ?2").bind(today, limit).run();
  if (!changed(q)) {
    await release();
    return reply(request, env, { error: "email_busy" }, 503);
  }

  const sent = await sendMail(env, email, code);
  if (!sent.ok) {
    await env.DB.prepare("UPDATE email_quota SET sent = sent - 1 WHERE day = ?1 AND sent > 0").bind(today).run();
    await release();
    // not 502/504: Cloudflare replaces those answers with its own error page and hides our message
    return reply(request, env, { error: "email_failed", reason: sent.reason }, 424);
  }
  // The answer is the same whether or not the email already has an account.
  return reply(request, env, { ok: true, expires_in: CODE_MINUTES * 60, resend_in: RESEND_SECONDS });
}

async function handleEmailVerify(request, env) {
  const b = await readBody(request);
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const code = typeof b.code === "string" ? b.code.trim() : "";
  if (!validEmail(email) || !/^[0-9]{6}$/.test(code)) return reply(request, env, { error: "bad_input" }, 400);

  const row = await env.DB.prepare("SELECT code_hash, expires_at FROM web_login_codes WHERE email = ?1").bind(email).first();
  if (!row || !row.code_hash) return reply(request, env, { error: "no_code" }, 400);
  if (parseSql(row.expires_at) <= Date.now()) return reply(request, env, { error: "expired" }, 400);

  // The try is counted in one step, so guesses sent at the same moment cannot pass the limit.
  const tried = await env.DB.prepare(
    "UPDATE web_login_codes SET attempts = attempts + 1 WHERE email = ?1 AND code_hash = ?2 AND attempts < ?3 RETURNING attempts"
  ).bind(email, row.code_hash, MAX_WRONG_TRIES).first();
  if (!tried) return reply(request, env, { error: "too_many" }, 429);
  if (!sameText(row.code_hash, await sha256(code + ":" + email))) {
    return reply(request, env, { error: "wrong_code", tries_left: Math.max(0, MAX_WRONG_TRIES - tried.attempts) }, 400);
  }
  // right code: it can be used only once
  const used = await env.DB.prepare("UPDATE web_login_codes SET code_hash = '' WHERE email = ?1 AND code_hash = ?2").bind(email, row.code_hash).run();
  if (!changed(used)) return reply(request, env, { error: "no_code" }, 400);

  let user = await findByEmail(env, email);
  let isNew = false;
  if (!user) {
    const made = await createWebUser(env, email, typeof b.lang === "string" ? b.lang : "");
    if (!made) return reply(request, env, { error: "try_again" }, 500);
    user = made.user;
    isNew = made.isNew;
  } else {
    await env.DB.prepare("UPDATE users SET last_seen_at = datetime('now') WHERE id = ?1").bind(user.id).run();
  }
  const token = await startSession(env, user.id);
  return reply(request, env, { ok: true, token: token, is_new: isNew, user: publicUser(user) });
}

// A checkup page: says only yes/no for each part of the setup (never any secret value).
async function handleHealth(request, env) {
  const out = { db_bound: !!(env.DB && env.DB.prepare), users_table: false, web_tables: false, email_quota_table: false, resend_key_set: !!env.RESEND_API_KEY, email_from_set: !!env.EMAIL_FROM };
  if (out.db_bound) {
    const check = async (sql) => {
      try {
        await env.DB.prepare(sql).first();
        return true;
      } catch (e) {
        return false;
      }
    };
    out.users_table = await check("SELECT id FROM users LIMIT 1");
    out.email_quota_table = await check("SELECT day FROM email_quota LIMIT 1");
    out.web_tables = (await check("SELECT email FROM web_login_codes LIMIT 1")) && (await check("SELECT token_hash FROM web_sessions LIMIT 1"));
  }
  out.ok = out.db_bound && out.users_table && out.web_tables && out.email_quota_table && out.resend_key_set && out.email_from_set;
  return reply(request, env, out);
}

async function handleMe(request, env) {
  const s = await sessionUser(request, env);
  if (!s) return reply(request, env, { error: "unauthorized" }, 401);
  return reply(request, env, { user: publicUser(s.user) });
}

async function handleLogout(request, env) {
  const s = await sessionUser(request, env);
  if (s) await env.DB.prepare("DELETE FROM web_sessions WHERE token_hash = ?1").bind(s.hash).run();
  return reply(request, env, { ok: true });
}

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });

    // Browsers from other sites may not write: only our own pages may call POST routes.
    const origin = request.headers.get("Origin");
    if (request.method === "POST" && origin && !originOk(request, env)) {
      return reply(request, env, { error: "forbidden" }, 403);
    }

    try {
      if (url.pathname === "/" && request.method === "GET") return reply(request, env, { ok: true, service: "flicksy-web-api" });
      if (url.pathname === "/api/auth/email-code" && request.method === "POST") return await handleEmailCode(request, env);
      if (url.pathname === "/api/auth/email-verify" && request.method === "POST") return await handleEmailVerify(request, env);
      if (url.pathname === "/api/auth/logout" && request.method === "POST") return await handleLogout(request, env);
      if (url.pathname === "/api/me" && request.method === "GET") return await handleMe(request, env);
      if (url.pathname === "/api/health" && request.method === "GET") return await handleHealth(request, env);
      return reply(request, env, { error: "not_found" }, 404);
    } catch (e) {
      return reply(request, env, { error: "server_error" }, 500);
    }
  },
};

// Cloudflare Pages entry point: this file answers /api/*
export async function onRequest(context) {
  return worker.fetch(context.request, context.env);
}
