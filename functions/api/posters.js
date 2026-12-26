// GET /api/posters : a list of currently popular poster paths for the film-strip background.
// Asks TMDB at most once every 12 hours (the answer is cached at Cloudflare), so the site
// stays fast and the background stays fresh without anyone updating a list by hand.
// If anything fails the answer is an empty list and the pages simply keep their colour cards.

const TMDB_BASE = "https://api.themoviedb.org/3";
const WANTED = 48;
const CACHE_SECONDS = 12 * 3600;

function answer(list, seconds) {
  return new Response(JSON.stringify({ posters: list }), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=" + seconds,
      "x-content-type-options": "nosniff",
    },
  });
}

async function fetchList(env, path) {
  try {
    const res = await fetch(TMDB_BASE + path, {
      headers: { Authorization: "Bearer " + env.TMDB_TOKEN, Accept: "application/json" },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.results) ? data.results : [];
  } catch (e) {
    return [];
  }
}

export async function onRequestGet(context) {
  const request = context.request;
  const env = context.env;
  if (!env.TMDB_TOKEN) return answer([], 60);

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(new URL("/api/posters", request.url).toString());
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }

  const lists = await Promise.all([
    fetchList(env, "/trending/all/week?language=en-US"),
    fetchList(env, "/movie/popular?language=en-US&page=1"),
    fetchList(env, "/tv/popular?language=en-US&page=1"),
    fetchList(env, "/trending/all/week?language=en-US&page=2"),
  ]);

  // mix the lists one by one so movies and series alternate, keep each poster once
  const seen = {};
  const out = [];
  const longest = Math.max.apply(null, lists.map((l) => l.length));
  for (let i = 0; i < longest && out.length < WANTED; i++) {
    for (const l of lists) {
      const r = l[i];
      if (!r || r.adult || typeof r.poster_path !== "string") continue;
      if (!/^\/[A-Za-z0-9_-]{10,40}\.(jpg|png)$/.test(r.poster_path)) continue;
      if (seen[r.poster_path]) continue;
      seen[r.poster_path] = true;
      out.push(r.poster_path);
      if (out.length >= WANTED) break;
    }
  }

  const ok = out.length >= 12;
  const res = answer(out, ok ? CACHE_SECONDS : 60);
  if (ok && cache && context.waitUntil) context.waitUntil(cache.put(key, res.clone()));
  return res;
}
