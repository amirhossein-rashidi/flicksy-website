// GET /api/posters : a list of currently popular poster paths for the film-strip background.
// Asks TMDB at most once every 12 hours (the answer is cached at Cloudflare), so the site
// stays fast and the background stays fresh without anyone updating a list by hand.
// If anything fails the answer is an empty list and the pages simply keep their colour cards.

const TMDB_BASE = "https://api.themoviedb.org/3";
const WANTED = 48;
const CACHE_SECONDS = 12 * 3600;

// "reason" is only filled when the list is empty, to show what went wrong (never the token itself).
function answer(list, seconds, reason) {
  return new Response(JSON.stringify(reason ? { posters: list, reason: reason } : { posters: list }), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=" + seconds,
      "x-content-type-options": "nosniff",
    },
  });
}

async function fetchList(token, path, problems) {
  try {
    const res = await fetch(TMDB_BASE + path, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    });
    if (!res.ok) {
      problems.push("tmdb_" + res.status);
      return [];
    }
    const data = await res.json();
    return Array.isArray(data.results) ? data.results : [];
  } catch (e) {
    problems.push("tmdb_unreachable");
    return [];
  }
}

export async function onRequestGet(context) {
  const request = context.request;
  const env = context.env;
  // a space or new line copied along with the token would break it, so trim
  const token = String(env.TMDB_TOKEN || "").trim();
  if (!token) return answer([], 0, "token_not_set");
  // the short "API Key" (32 characters) does not work here; the long "Read Access Token" is needed
  if (/^[0-9a-f]{32}$/i.test(token)) return answer([], 0, "short_api_key_used");

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(new URL("/api/posters", request.url).toString());
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }

  const problems = [];
  const lists = await Promise.all([
    fetchList(token, "/trending/all/week?language=en-US", problems),
    fetchList(token, "/movie/popular?language=en-US&page=1", problems),
    fetchList(token, "/tv/popular?language=en-US&page=1", problems),
    fetchList(token, "/trending/all/week?language=en-US&page=2", problems),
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
  const res = answer(out, ok ? CACHE_SECONDS : 0, ok ? "" : problems[0] || "too_few_posters");
  if (ok && cache && context.waitUntil) context.waitUntil(cache.put(key, res.clone()));
  return res;
}
