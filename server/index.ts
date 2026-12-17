import express from 'express'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { askAI, activeProvider, backupConfigured, AIError, traceMoe, FORMATS, GENRES, MAX_CANDIDATES, type IdentifyInput } from './identify'
import { verifyAll, worksForCharacters, sameWork } from './verify'
import { cacheKey, cacheGet, cacheSet, rateLimit } from './guard'

const app = express()
// Behind Render's proxy, the visitor's address is the first one in X-Forwarded-For. A visitor could fake it
// to get around the rate limit, but trusting only the nearest hop could lump many real users together.
app.set('trust proxy', true)
app.use(express.json({ limit: '8mb' })) // screenshots arrive as base64

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

app.post('/api/identify', async (req, res) => {
  const { description = '', formats = [], genres = [], exclude = [], image, deep = false } = req.body ?? {}
  if (typeof description !== 'string' || (!description.trim() && !image)) {
    return res.status(400).json({ error: 'Describe what you remember, or add a screenshot.' })
  }
  if (description.length > 2000) return res.status(400).json({ error: 'Description is too long (2000 characters max).' })

  let img: IdentifyInput['image']
  if (image) {
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(String(image))
    if (!m || !IMAGE_TYPES.includes(m[1] as (typeof IMAGE_TYPES)[number])) {
      return res.status(400).json({ error: 'Screenshot must be PNG, JPEG, WebP or GIF.' })
    }
    img = { mediaType: m[1] as (typeof IMAGE_TYPES)[number], data: m[2] }
  }

  const input: IdentifyInput = {
    description: description.trim(),
    formats: (formats as string[]).filter((f) => (FORMATS as readonly string[]).includes(f)),
    genres: (Array.isArray(genres) ? genres : []).filter((g) => (GENRES as readonly string[]).includes(g)),
    exclude: (exclude as string[]).slice(0, 30).map(String),
    image: img,
    deep: deep === true,
  }

  // Same search as recently? Send the saved answer: no AI call, and it doesn't count toward the limit.
  const key = cacheKey({ ...input, image: img?.data })
  const saved = cacheGet(key)
  if (saved) {
    console.log('[search] cached answer')
    return res.json(saved)
  }
  const limited = rateLimit(req.ip ?? 'unknown')
  if (limited) {
    res.set('Retry-After', String(limited.retryAfter))
    return res.status(429).json({ error: limited.message })
  }

  // The AI and trace.moe run in parallel and fail independently: an anime frame still
  // gets its exact episode match from trace.moe (free, no key) even if the AI is down.
  // Per-stage timings, logged once per search: "[search] ai 7.1s | trace.moe 2.0s | verify 1.4s".
  const t0 = Date.now()
  const timings: string[] = []
  const timed = <T,>(label: string, p: Promise<T>) =>
    p.finally(() => timings.push(`${label} ${((Date.now() - t0) / 1000).toFixed(1)}s`))
  // Screenshots: trace.moe runs FIRST (~2s, capped at 8s) so its guess can steer the AI.
  // It's free and needs no key, so an anime frame still gets a result if the AI fails.
  const sceneHint = img
    ? await timed('trace.moe', traceMoe(Buffer.from(img.data, 'base64'), img.mediaType)).catch(() => null)
    : null
  const scene = sceneHint?.exact ? sceneHint : null // only show it as fact when it's near-certain
  const [aiResult] = await Promise.allSettled([timed('ai', askAI({ ...input, sceneHint }))])

  if (aiResult.status === 'rejected') {
    const err = aiResult.reason
    if (!(err instanceof AIError)) console.error(err)
    const message = err instanceof AIError ? err.message : 'Something went wrong. Try again.'
    if (scene) return res.json({ scene, followUp: null, candidates: [], aiError: message })
    return res.status(err instanceof AIError ? err.status : 500).json({ error: message })
  }

  try {
    const { provider, ...ai } = aiResult.value
    let candidates = ai.candidates.map((c) => ({ ...c, connections: c.connections.slice(0, 4) }))

    // Character names the user typed are checked on AniList, not taken from the AI's memory:
    // an exact match puts that series first, and a different AI guess is marked down.
    const tc = Date.now()
    const ruledOut = input.exclude ?? []
    const hits = (await worksForCharacters(ai.character_names ?? []).catch(() => []))
      .filter((h) => !ruledOut.some((x) => sameWork([x], h.names)))
    if (hits.length) timings.push(`characters ${((Date.now() - tc) / 1000).toFixed(1)}s`)
    for (const h of [...hits].reverse()) {
      const note = `${h.source} lists ${h.character} as a character in this series.`
      const i = candidates.findIndex((c) => sameWork([c.title, c.original_title], h.names))
      // strong: raise or add at 90%. support: raise an agreeing guess to 80%, or add at 55%.
      // ambiguous: only raise an agreeing guess (never add a series on a shared name).
      if (h.strength === 'ambiguous' && i < 0) continue
      const conf = h.strength === 'strong' ? 90 : i >= 0 ? 80 : 55
      const match = i >= 0
        ? { ...candidates[i], confidence: Math.max(candidates[i].confidence, conf), why: `${note} ${candidates[i].why}` }
        : { title: h.title, original_title: h.original_title, format: h.format as (typeof candidates)[number]['format'],
            year: h.year, confidence: conf, summary: '', why: note, mismatches: '', connections: [], lore_tip: '' }
      candidates = [match, ...candidates.filter((_, k) => k !== i)]
    }
    // Best first (the AI once put 45% above 92%), then keep room for one character-based extra option.
    candidates = candidates.sort((a, b) => b.confidence - a.confidence).slice(0, MAX_CANDIDATES + 1)

    // Verify candidates AND their connections in one pass: flatten, check, then regroup.
    const flat = candidates.flatMap((c) => [c, ...c.connections])
    const tv = Date.now()
    const checked = await verifyAll(flat).catch(() => flat.map((): 'busy' => 'busy'))
    timings.push(`verify ${flat.length} titles ${((Date.now() - tv) / 1000).toFixed(1)}s`)
    console.log(`[search] ${img ? 'image' : 'text'} | ${timings.join(' | ')} | total ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    let k = 0
    const check = (v: (typeof checked)[number]) => v === 'busy' ? { verified: null, checkBusy: true } : { verified: v }
    const body = {
      scene,
      followUp: ai.follow_up_question || null,
      provider,
      candidates: candidates.map((c) => ({
        ...c,
        ...check(checked[k++]),
        connections: c.connections.map((x) => ({ ...x, ...check(checked[k++]) })),
      })),
    }
    // Save it unless a database was too busy to check something (then the next try should re-check).
    if (!checked.some((v) => v === 'busy')) cacheSet(key, body)
    res.json(body)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Something went wrong. Try again.' })
  }
})

// Production (`npm start`): this server also serves the built website from dist/, so the whole app
// runs on one address, and it listens on the host's PORT (Render, Railway etc. set it).
// In development Vite serves the website and proxies /api here; PORT is ignored there because
// dev tools often set PORT for the web server, which would clash.
const PRODUCTION = process.argv.includes('--production')
if (PRODUCTION) {
  const dist = fileURLToPath(new URL('../dist', import.meta.url))
  app.use(express.static(dist))
  app.use((req, res, next) => (req.method === 'GET' && !req.path.startsWith('/api') ? res.sendFile(join(dist, 'index.html')) : next()))
}
const PORT = Number(process.env.API_PORT ?? (PRODUCTION ? process.env.PORT : undefined) ?? 8787)
app.listen(PORT, () => console.log(`What's That X ${PRODUCTION ? 'app' : 'API'} on http://localhost:${PORT}`, '| AI:', activeProvider() ?? (backupConfigured() ? 'backup only' : 'none (add a key)'), activeProvider() && backupConfigured() ? '+ backup' : ''))
