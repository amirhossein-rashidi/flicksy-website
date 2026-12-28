// GET /api/browse          -> this week's trending movies and series
// GET /api/browse?q=words  -> search movies and series
// GET /api/browse?type=movie|tv&id=123 -> one title: description (English), runtime, seasons, cast
// Signed-in people only. The TMDB token stays on the server.

const TMDB = "https://api.themoviedb.org/3";

const GENRES = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary", 18: "Drama",
  10751: "Family", 14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance",
  878: "Sci-Fi", 10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western", 10759: "Action & Adventure",
  10762: "Kids", 10763: "News", 10764: "Reality", 10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk",
  10768: "War & Politics",
};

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

async function signedIn(request, env) {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer fw_") || h.length > 110) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(h.slice(7).trim()));
  const hash = Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, "0")).join("");
  const row = await env.DB.prepare("SELECT 1 AS ok FROM web_sessions WHERE token_hash = ?1 AND expires_at > datetime('now')").bind(hash).first();
  return !!row;
}

function clean(r) {
  if (!r || r.adult || (r.media_type !== "movie" && r.media_type !== "tv") || !r.poster_path) return null;
  const date = r.release_date || r.first_air_date || "";
  return {
    id: r.id,
    type: r.media_type,
    title: r.title || r.name || "",
    year: date ? Number(date.slice(0, 4)) : "",
    rating: Number(r.vote_average) || 0,
    poster: r.poster_path.slice(1),
    backdrop: (r.backdrop_path || "").slice(1),
    genres: (r.genre_ids || []).map((g) => GENRES[g]).filter(Boolean).slice(0, 3),
    overview: r.overview || "",
  };
}

async function detail(type, id, token) {
  const res = await fetch(TMDB + "/" + type + "/" + id + "?language=en-US&append_to_response=credits", {
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) return reply({ error: "tmdb_" + res.status }, 424);
  const d = await res.json();
  const credits = d.credits || {};
  const makers =
    type === "tv"
      ? (d.created_by || []).map((p) => p.name)
      : (credits.crew || []).filter((p) => p.job === "Director").map((p) => p.name);
  return reply({
    overview: d.overview || "",
    tagline: d.tagline || "",
    runtime: d.runtime || 0,
    seasons: d.number_of_seasons || 0,
    director: makers.slice(0, 3),
    genres: (d.genres || []).map((g) => g.name).slice(0, 3),
    cast: (credits.cast || []).slice(0, 20).map((c) => ({
      id: c.id,
      name: c.name || "",
      character: c.character || "",
      photo: c.profile_path ? "https://image.tmdb.org/t/p/w185" + c.profile_path : null,
    })),
  });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  try {
    if (!(await signedIn(request, env))) return reply({ error: "unauthorized" }, 401);
    const token = String(env.TMDB_TOKEN || "").trim();
    if (!token) return reply({ error: "no_tmdb" }, 424);
    const params = new URL(request.url).searchParams;
    const type = params.get("type"), id = Number(params.get("id"));
    if (type || params.get("id")) {
      if ((type !== "movie" && type !== "tv") || !Number.isInteger(id) || id <= 0) return reply({ error: "bad_title" }, 400);
      return await detail(type, id, token);
    }
    const q = (params.get("q") || "").trim().slice(0, 80);
    const path = q
      ? "/search/multi?include_adult=false&language=en-US&query=" + encodeURIComponent(q)
      : "/trending/all/week?language=en-US";
    const res = await fetch(TMDB + path, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      cf: { cacheTtl: 3600, cacheEverything: true },
    });
    if (!res.ok) return reply({ error: "tmdb_" + res.status }, 424);
    const data = await res.json();
    return reply({ results: (data.results || []).map(clean).filter(Boolean) });
  } catch (e) {
    return reply({ error: "server_error" }, 500);
  }
}
