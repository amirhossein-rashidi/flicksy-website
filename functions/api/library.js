// The person's library: list, set status / rating, remove.
// GET /api/library, POST /api/library, DELETE /api/library?tmdb_id=..&media_type=..
// Writes the same rows, the same way, as the Telegram Mini App (src/library.js there).

const TMDB = "https://api.themoviedb.org/3";
const STATUSES = ["want", "watching", "watched", "paused", "dropped"];

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status: status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

const MOODS = ["😍", "😂", "😢", "😱", "🤯", "😴", "😡", "🤔"];

// The three checks below are the Mini App's: undefined = keep, null = clear, false = invalid.
function parseMood(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 3) return false;
  const out = [];
  for (const m of value) {
    if (!MOODS.includes(m)) return false;
    if (!out.includes(m)) out.push(m);
  }
  return out.length ? out : null;
}

function parseActor(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  if (!Number.isInteger(value.id) || value.id <= 0) return false;
  if (typeof value.name !== "string" || !value.name.trim() || value.name.length > 100) return false;
  let photo = null;
  if (value.photo !== undefined && value.photo !== null) {
    if (typeof value.photo !== "string" || value.photo.length > 200) return false;
    if (!value.photo.startsWith("https://image.tmdb.org/")) return false;
    photo = value.photo;
  }
  return { id: value.id, name: value.name.trim(), photo: photo };
}

function validWatchDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + "T12:00:00Z");
  if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return false;
  if (v < "1900-01-01") return false;
  return v <= new Date(Date.now() + 86400000).toISOString().slice(0, 10);
}

// Movie watch history, as in the Mini App: first time one row, "watched again" one more, a date alone corrects the last one.
async function recordWatch(env, user, titleId, wasWatched, watchedOn, rewatch) {
  const day = watchedOn || new Date().toISOString().slice(0, 10);
  const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM watch_log WHERE user_id = ?1 AND title_id = ?2").bind(user.id, titleId).first();
  if (wasWatched && rewatch) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO watch_log (user_id, title_id, watched_on, is_rewatch) VALUES (?1, ?2, ?3, 1)").bind(user.id, titleId, day),
      env.DB.prepare("INSERT INTO activities (actor_id, type, title_id, value, visibility) VALUES (?1, 'status', ?2, 'rewatched', ?3)")
        .bind(user.id, titleId, user.is_private ? "followers" : "public"),
    ]);
  } else if (!cnt || !cnt.n) {
    await env.DB.prepare("INSERT INTO watch_log (user_id, title_id, watched_on, is_rewatch) VALUES (?1, ?2, ?3, 0)").bind(user.id, titleId, day).run();
  } else if (watchedOn) {
    await env.DB.prepare("UPDATE watch_log SET watched_on = ?3 WHERE id = (SELECT MAX(id) FROM watch_log WHERE user_id = ?1 AND title_id = ?2)")
      .bind(user.id, titleId, watchedOn).run();
  }
}

export async function currentUser(request, env) {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer fw_") || h.length > 110) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(h.slice(7).trim()));
  const hash = Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, "0")).join("");
  return await env.DB.prepare(
    "SELECT u.id, u.is_private FROM web_sessions s JOIN users u ON u.id = s.user_id " +
      "WHERE s.token_hash = ?1 AND s.expires_at > datetime('now')"
  ).bind(hash).first();
}

function titleRef(tmdbId, mediaType) {
  const id = Number(tmdbId);
  if (!Number.isInteger(id) || id <= 0 || (mediaType !== "movie" && mediaType !== "tv")) return null;
  return { id: id, type: mediaType };
}

async function tmdbGet(env, path) {
  const res = await fetch(TMDB + path, {
    headers: { Authorization: "Bearer " + String(env.TMDB_TOKEN || "").trim(), Accept: "application/json" },
    cf: { cacheTtl: 86400, cacheEverything: true },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("tmdb_" + res.status);
  return await res.json();
}

// Same columns the Mini App fills, so both show the title correctly (Persian name included).
export async function ensureTitle(env, tmdbId, mediaType) {
  const find = () => env.DB.prepare("SELECT id FROM titles WHERE tmdb_id = ?1 AND media_type = ?2").bind(tmdbId, mediaType).first();
  const found = await find();
  if (found) return found.id;

  const base = "/" + mediaType + "/" + tmdbId;
  const [e, fa] = await Promise.all([
    tmdbGet(env, base + "?language=en-US&append_to_response=external_ids"),
    tmdbGet(env, base + "?language=fa-IR").catch(() => null),
  ]);
  if (!e) return null;
  const f = fa || {};

  const titleEn = e.title || e.name || e.original_title || e.original_name || "Untitled";
  const titleFaRaw = f.title || f.name || "";
  const date = e.release_date || e.first_air_date || "";
  const runtime =
    mediaType === "movie"
      ? e.runtime || null
      : Array.isArray(e.episode_run_time) && e.episode_run_time.length ? e.episode_run_time[0] : null;

  await env.DB.prepare(
    "INSERT OR IGNORE INTO titles " +
      "(tmdb_id, media_type, imdb_id, title, original_title, title_fa, year, overview, " +
      "poster_path, backdrop_path, genres, runtime, tmdb_rating, poster_fa) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"
  )
    .bind(
      tmdbId,
      mediaType,
      e.imdb_id || (e.external_ids && e.external_ids.imdb_id) || null,
      titleEn,
      e.original_title || e.original_name || null,
      titleFaRaw && titleFaRaw !== titleEn ? titleFaRaw : null,
      date ? parseInt(date.slice(0, 4), 10) || null : null,
      f.overview || e.overview || null,
      e.poster_path || f.poster_path || null,
      e.backdrop_path || null,
      Array.isArray(e.genres) ? JSON.stringify(e.genres.map((g) => g.name)) : null,
      runtime,
      typeof e.vote_average === "number" ? e.vote_average : null,
      f.poster_path && f.poster_path !== e.poster_path ? f.poster_path : ""
    )
    .run();

  const row = await find();
  return row ? row.id : null;
}

function genreList(text) {
  try {
    const a = JSON.parse(text);
    return Array.isArray(a) ? a.slice(0, 3) : [];
  } catch (e) {
    return [];
  }
}

async function list(env, user) {
  const rows = await env.DB.prepare(
    "SELECT t.tmdb_id, t.media_type, t.title, t.year, t.tmdb_rating, t.poster_path, t.backdrop_path, t.genres, " +
      "ut.status, ut.rating, ut.mood, ut.fav_actor_id, ut.fav_actor_name, ut.fav_actor_photo, " +
      "(SELECT COUNT(*) FROM watch_log w WHERE w.user_id = ut.user_id AND w.title_id = ut.title_id) AS watch_count, " +
      "(SELECT MAX(w.watched_on) FROM watch_log w WHERE w.user_id = ut.user_id AND w.title_id = ut.title_id) AS last_watched_on FROM user_titles ut JOIN titles t ON t.id = ut.title_id " +
      "WHERE ut.user_id = ?1 ORDER BY ut.updated_at DESC, ut.id DESC LIMIT 500"
  ).bind(user.id).all();
  return reply({
    items: (rows.results || []).map((r) => ({
      id: r.tmdb_id,
      type: r.media_type,
      title: r.title,
      year: r.year || "",
      rating: Number(r.tmdb_rating) || 0,
      poster: (r.poster_path || "").slice(1),
      backdrop: (r.backdrop_path || "").slice(1),
      genres: genreList(r.genres),
      status: r.status,
      my_rating: r.rating,
      mood: r.mood ? r.mood.split(",") : [],
      fav_actor: r.fav_actor_id ? { id: r.fav_actor_id, name: r.fav_actor_name, photo: r.fav_actor_photo } : null,
      watch_count: r.watch_count || 0,
      last_watched_on: r.last_watched_on || null,
    })),
  });
}

async function save(request, env, user) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return reply({ error: "bad_json" }, 400);
  }
  const ref = titleRef(body && body.tmdb_id, body && body.media_type);
  if (!ref) return reply({ error: "bad_title" }, 400);
  const status = body.status;
  if (!STATUSES.includes(status)) return reply({ error: "bad_status" }, 400);
  const sent = body.rating;
  if (sent !== undefined && sent !== null && !(Number.isInteger(sent) && sent >= 1 && sent <= 10)) {
    return reply({ error: "bad_rating" }, 400);
  }

  let watchedOn = null;
  if (body.watched_on) {
    if (!validWatchDate(body.watched_on)) return reply({ error: "bad_date" }, 400);
    watchedOn = body.watched_on;
  }
  const rewatch = body.rewatch === true;
  const moodIn = parseMood(body.mood);
  if (moodIn === false) return reply({ error: "bad_mood" }, 400);
  const actorIn = parseActor(body.actor);
  if (actorIn === false) return reply({ error: "bad_actor" }, 400);

  let titleId;
  try {
    titleId = await ensureTitle(env, ref.id, ref.type);
  } catch (e) {
    return reply({ error: "title_unavailable" }, 424);
  }
  if (!titleId) return reply({ error: "title_not_found" }, 404);

  const existing = await env.DB.prepare(
    "SELECT status, rating, mood, fav_actor_id, fav_actor_name, fav_actor_photo FROM user_titles WHERE user_id = ?1 AND title_id = ?2"
  ).bind(user.id, titleId).first();

  // As in the Mini App: a rating only exists for watched titles. Not sending one keeps the saved one.
  let rating = null;
  let mood = null, actor = null;
  if (status === "watched") {
    rating = sent === undefined ? (existing ? existing.rating : null) : sent;
    if (moodIn === undefined) mood = (existing && existing.mood) || null;
    else mood = moodIn ? moodIn.join(",") : null;
    if (actorIn === undefined) {
      if (existing && existing.fav_actor_id) actor = { id: existing.fav_actor_id, name: existing.fav_actor_name, photo: existing.fav_actor_photo };
    } else actor = actorIn;
  }

  const statements = [
    env.DB.prepare(
      "INSERT INTO user_titles (user_id, title_id, status, rating, mood, fav_actor_id, fav_actor_name, fav_actor_photo, started_at, finished_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, " +
        "CASE WHEN ?3 = 'watching' THEN datetime('now') ELSE NULL END, " +
        "CASE WHEN ?3 = 'watched' THEN datetime('now') ELSE NULL END) " +
        "ON CONFLICT(user_id, title_id) DO UPDATE SET " +
        "status = excluded.status, rating = excluded.rating, mood = excluded.mood, " +
        "fav_actor_id = excluded.fav_actor_id, fav_actor_name = excluded.fav_actor_name, fav_actor_photo = excluded.fav_actor_photo, " +
        "started_at = CASE WHEN excluded.status = 'watching' AND user_titles.started_at IS NULL " +
        "THEN datetime('now') ELSE user_titles.started_at END, " +
        "finished_at = CASE WHEN excluded.status = 'watched' AND user_titles.finished_at IS NULL " +
        "THEN datetime('now') ELSE user_titles.finished_at END, " +
        "updated_at = datetime('now')"
    ).bind(user.id, titleId, status, rating, mood, actor ? actor.id : null, actor ? actor.name : null, actor ? actor.photo : null),
  ];

  const visibility = user.is_private ? "followers" : "public";
  const activity = "INSERT INTO activities (actor_id, type, title_id, value, visibility) VALUES (?1, ?2, ?3, ?4, ?5)";
  if (!existing || existing.status !== status) {
    statements.push(env.DB.prepare(activity).bind(user.id, "status", titleId, status, visibility));
  }
  if (rating !== null && (!existing || existing.rating !== rating)) {
    statements.push(env.DB.prepare(activity).bind(user.id, "rating", titleId, String(rating), visibility));
  }
  await env.DB.batch(statements);

  if (status === "watched" && ref.type === "movie") {
    try {
      await recordWatch(env, user, titleId, !!(existing && existing.status === "watched"), watchedOn, rewatch);
    } catch (e) {}
  }
  const log = await env.DB.prepare("SELECT COUNT(*) AS n, MAX(watched_on) AS last FROM watch_log WHERE user_id = ?1 AND title_id = ?2")
    .bind(user.id, titleId).first();
  return reply({
    ok: true,
    status: status,
    my_rating: rating,
    mood: mood ? mood.split(",") : [],
    fav_actor: actor,
    watch_count: (log && log.n) || 0,
    last_watched_on: (log && log.last) || null,
  });
}

async function remove(url, env, user) {
  const ref = titleRef(url.searchParams.get("tmdb_id"), url.searchParams.get("media_type"));
  if (!ref) return reply({ error: "bad_title" }, 400);
  const which = " WHERE user_id = ?1 AND title_id = (SELECT id FROM titles WHERE tmdb_id = ?2 AND media_type = ?3)";
  await env.DB.prepare("DELETE FROM user_titles" + which).bind(user.id, ref.id, ref.type).run();
  try {
    await env.DB.prepare("DELETE FROM watch_log" + which).bind(user.id, ref.id, ref.type).run();
  } catch (e) {}
  return reply({ ok: true });
}

export async function onRequest(context) {
  const { request, env } = context;
  try {
    const user = await currentUser(request, env);
    if (!user) return reply({ error: "unauthorized" }, 401);
    if (request.method === "GET") return await list(env, user);
    if (request.method === "POST") return await save(request, env, user);
    if (request.method === "DELETE") return await remove(new URL(request.url), env, user);
    return reply({ error: "not_found" }, 404);
  } catch (e) {
    console.error("library", String(e));
    return reply({ error: "server_error" }, 500);
  }
}
