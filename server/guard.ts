// Keeps the free AI quota from running out: a cache for repeated searches and a per-person rate limit.
// Both live in memory, so they reset when the server restarts (fine on a free instance).
import { createHash } from 'node:crypto'

// ---------- Cache ----------
// The same description (with the same filters) gets the saved answer instead of a new AI call.
// Searches that came back with a busy database check are never saved, so they get a fresh try.
const CACHE_TTL_MS = 12 * 60 * 60 * 1000
const CACHE_MAX = 300
const cache = new Map<string, { at: number; body: unknown }>()

export function cacheKey(parts: {
  description: string; formats?: string[]; genres?: string[]; exclude?: string[]; deep?: boolean; image?: string
}) {
  const norm = (a?: string[]) => [...(a ?? [])].map((s) => s.toLowerCase()).sort()
  return createHash('sha256').update(JSON.stringify({
    d: parts.description.toLowerCase().replace(/\s+/g, ' ').trim(),
    f: norm(parts.formats), g: norm(parts.genres), x: norm(parts.exclude),
    deep: !!parts.deep,
    img: parts.image ? createHash('sha256').update(parts.image).digest('hex') : '',
  })).digest('hex')
}

export function cacheGet(key: string) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return null }
  cache.delete(key); cache.set(key, hit) // most recently used goes to the end
  return hit.body
}

export function cacheSet(key: string, body: unknown) {
  cache.set(key, { at: Date.now(), body })
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!)
}

// ---------- Rate limit ----------
// Per person (by IP address): a few searches a minute and a daily cap, so one person or a bot
// can't use up the free AI quota for everyone. Saved (cached) answers don't count.
const PER_MINUTE = () => Number(process.env.RATE_LIMIT_PER_MINUTE) || 6
const PER_DAY = () => Number(process.env.RATE_LIMIT_PER_DAY) || 60
const hits = new Map<string, number[]>() // ip -> times of recent searches (last 24h)
const DAY = 24 * 60 * 60 * 1000

// Returns null if the search may go ahead, or a message and how many seconds to wait.
export function rateLimit(ip: string): { message: string; retryAfter: number } | null {
  const now = Date.now()
  const times = (hits.get(ip) ?? []).filter((t) => now - t < DAY)
  const lastMinute = times.filter((t) => now - t < 60_000)
  if (lastMinute.length >= PER_MINUTE()) {
    return { message: 'That was a lot of searches in one minute. Wait a moment and try again.',
      retryAfter: Math.ceil((60_000 - (now - lastMinute[0])) / 1000) }
  }
  if (times.length >= PER_DAY()) {
    return { message: "You've reached today's search limit (the app runs on a free AI quota). Try again tomorrow.",
      retryAfter: Math.ceil((DAY - (now - times[0])) / 1000) }
  }
  times.push(now)
  hits.set(ip, times)
  return null
}

// Forget people who haven't searched for a day, so the map doesn't grow forever.
setInterval(() => {
  const now = Date.now()
  for (const [ip, times] of hits) if (!times.some((t) => now - t < DAY)) hits.delete(ip)
}, 60 * 60 * 1000).unref()
