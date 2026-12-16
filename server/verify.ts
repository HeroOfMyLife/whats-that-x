// Checks that every title the AI suggests is a real work, and fetches official cover art + synopsis.
//   Anime / manga / manhwa / manhua / novels -> AniList (one batched GraphQL request)
//        -> MyAnimeList if AniList has no good match (needs a free MAL_CLIENT_ID)
//        -> Wikipedia as a last resort
//   Manfra        -> Wikipedia (AniList barely covers French comics)
//   Games         -> Wikipedia (is it really a game?) + Steam (cover art)
//   Visual novels -> VNDB (with adult-image filtering)
// A search result is only accepted if its NAME matches: a wrong cover is worse than "unverified".

export interface Verified {
  source: 'AniList' | 'MyAnimeList' | 'MangaUpdates' | 'Comic Vine' | 'Wikipedia' | 'VNDB'
  url: string
  title: string
  image: string | null
  imageFallback?: string | null
  year: number | null
  summary?: string | null // official synopsis from the source, when it has one
  links?: { label: string; url: string }[] // the same title on other sites
}

export interface ToVerify { title: string; original_title?: string; format: string; year?: number }

const UA = 'WhatsThatX/0.1 (hackathon prototype)'
const ANIME_FORMATS = ['Anime', 'Donghua', 'Aeni']

export function sourceFor(format: string): 'anilist' | 'game' | 'vn' | 'wiki' {
  if (format === 'Game') return 'game'
  if (format === 'Visual Novel') return 'vn'
  if (format === 'Manfra' || format === 'Comic') return 'wiki'
  return 'anilist'
}

// 'busy' = AniList was rate-limited and no other source found it: unknown, NOT "not real".
export async function verifyAll(items: ToVerify[]): Promise<(Verified | null | 'busy')[]> {
  const out: (Verified | null | 'busy')[] = items.map(() => null)
  let anilistBusy = false
  const anilistIdx = items.map((it, i) => (sourceFor(it.format) === 'anilist' ? i : -1)).filter((i) => i >= 0)

  await Promise.all([
    aniList(anilistIdx.map((i) => items[i]))
      .then((hits) => hits.forEach((h, k) => { out[anilistIdx[k]] = h }))
      .catch((err) => { if (err instanceof AniListBusy) anilistBusy = true })
      // No good AniList match? Try MyAnimeList, then MangaUpdates (print formats), then Wikipedia.
      .then(() => Promise.all(anilistIdx.filter((i) => !out[i]).map(async (i) => {
        out[i] = await myAnimeList(items[i]).catch(() => null)
          ?? await mangaUpdates(items[i]).catch(() => null)
          ?? await wikipediaWork(items[i]).catch(() => null)
          ?? (anilistBusy ? 'busy' : null)
      }))),
    ...items.map(async (it, i) => {
      const kind = sourceFor(it.format)
      try {
        if (kind === 'game') out[i] = await game(it)
        else if (kind === 'vn') out[i] = await visualNovel(it)
        else if (kind === 'wiki') out[i] = await wikipediaWork(it)
          ?? await mangaUpdates(it).catch(() => null)
          ?? await comicVine(it).catch(() => null)
      } catch { /* leave unverified */ }
    }),
  ])
  return out
}

// ---------- matching helpers ----------
// Lowercase, strip accents/punctuation and a leading "The/A/An" ("The Black Moon Chronicles" ~ "Black Moon Chronicles").
const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/^\s*(the|a|an)\s+/, '').replace(/[^a-z0-9]+/g, '')

// 3 = same name; 2 = same main title before a subtitle ("Persona 4: The Animation" ~ "Persona 4"),
// or one contains the other at a similar length; 0 = no match.
// Numbers must agree, so "Persona" never matches "Persona 4" and "Jujutsu Kaisen" never matches "... 0".
// (A looser "shares a prefix" rule matched "Radiant" to "Hundred: Radiant Red Rose", so it was removed.)
const digits = (s: string) => (s.match(/\d+/g) ?? []).join(',')
const mainTitle = (s: string) => s.split(/\s*[:：]\s*|\s+[-–—]\s*/)[0]

function nameScore(names: (string | null | undefined)[], targets: (string | null | undefined)[]) {
  let best = 0
  for (const n of names) for (const t of targets) {
    if (!n || !t) continue
    const a = norm(n), b = norm(t)
    if (!a || !b) continue
    if (a === b) { best = 3; continue }
    if (digits(n) !== digits(t) && norm(mainTitle(n)) !== norm(mainTitle(t))) continue
    if (digits(mainTitle(n)) !== digits(mainTitle(t))) continue
    const [short, long] = a.length <= b.length ? [a, b] : [b, a]
    if (norm(mainTitle(n)) === b || norm(mainTitle(t)) === a) best = Math.max(best, 2)
    // Containment must cover most of the name; short names need more ("Infinity" is NOT "The Infinity War").
    else if (long.includes(short) && short.length / long.length >= (short.length < 12 ? 0.85 : 0.6)) best = Math.max(best, 2)
  }
  return best
}

// Where each format usually comes from, used to break ties ("Radiant" manga vs "Radiant Rewind" manhwa).
const COUNTRY: Record<string, string[]> = {
  Anime: ['JP'], Manga: ['JP'], 'Light Novel': ['JP'],
  Aeni: ['KR'], Manhwa: ['KR'],
  Donghua: ['CN', 'TW'], Manhua: ['CN', 'TW'],
}

const clip = (s: string | null | undefined, n = 320) => {
  if (!s) return null
  const t = s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n).replace(/\s\S*$/, '') + '…' : t
}

// ---------- AniList ----------
interface AniListMedia {
  idMal: number | null
  siteUrl: string
  title: { english: string | null; romaji: string | null; native: string | null }
  synonyms: string[]
  coverImage: { large: string }
  startDate: { year: number | null }
  countryOfOrigin: string | null
  description: string | null
}

// AniList allows 90 requests a minute (30 while it is in "degraded" mode, as in Dec 2026), and a
// search's batched query counts as heavy. In testing, six searches in a row hit the limit and real
// series showed as "not verified". So: answers are cached, a short Retry-After is waited out once,
// a long one pauses AniList calls, and a rate-limited title is reported as "busy", not "not found".
export class AniListBusy extends Error {}
let anilistPausedUntil = 0
async function aniListPost(query: string, variables: Record<string, string>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = anilistPausedUntil - Date.now()
    if (wait > 8000) throw new AniListBusy()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(8000),
    })
    if (res.status !== 429) return res.json().catch(() => ({}))
    const retry = Number(res.headers.get('retry-after')) || 60
    anilistPausedUntil = Date.now() + Math.max(retry, 2) * 1000
    console.warn(`[anilist] rate limited, pausing ${retry}s`)
  }
  throw new AniListBusy()
}
const anilistCache = new Map<string, Verified | null>()
const cacheKey = (it: ToVerify) => `${ANIME_FORMATS.includes(it.format) ? 'A' : 'M'}|${it.format}|${it.title}|${it.original_title ?? ''}|${it.year ?? ''}`

async function aniList(all: ToVerify[]): Promise<(Verified | null)[]> {
  const items = all.filter((it) => !anilistCache.has(cacheKey(it)))
  if (items.length === 0) return all.map((it) => anilistCache.get(cacheKey(it)) ?? null)
  // Search strings go in as GraphQL variables (they come from model output).
  // Page(...), not Media(): one Media() miss makes AniList null out EVERY alias.
  // Each title is searched by its original AND English name (AI romanizations vary),
  // and the top 5 of each are scored, instead of blindly trusting the first result.
  const queries = items.flatMap((it, i) => [
    { alias: `o${i}`, q: it.original_title || it.title, it },
    { alias: `e${i}`, q: it.title, it },
  ])
  const varDefs = queries.map((x) => `$${x.alias}: String`).join(', ')
  const parts = queries.map(({ alias, it }) => {
    const type = ANIME_FORMATS.includes(it.format) ? 'ANIME' : 'MANGA'
    return `${alias}: Page(perPage: 5) { media(search: $${alias}, type: ${type}, isAdult: false) {
      idMal siteUrl title { english romaji native } synonyms coverImage { large }
      startDate { year } countryOfOrigin description(asHtml: false) } }`
  })
  const variables = Object.fromEntries(queries.map((x) => [x.alias, x.q]))
  const json = await aniListPost(`query (${varDefs}) { ${parts.join('\n')} }`, variables)
  if (!json.data) throw new AniListBusy() // an error reply is "couldn't check", not "doesn't exist"
  const data = json.data as Record<string, { media: AniListMedia[] } | null>

  const found = items.map((it, i): Verified | null => {
    const pool = [...(data[`o${i}`]?.media ?? []), ...(data[`e${i}`]?.media ?? [])]
    const m = bestAniList(pool, it)
    if (!m) return null
    const kind = ANIME_FORMATS.includes(it.format) ? 'anime' : 'manga'
    const title = m.title.english || m.title.romaji || ''
    return {
      source: 'AniList', url: m.siteUrl, title, image: m.coverImage.large, year: m.startDate.year,
      summary: clip(m.description),
      links: [
        ...(m.idMal ? [{ label: 'MyAnimeList', url: `https://myanimelist.net/${kind}/${m.idMal}` }] : []),
        animePlanetLink(kind, m.title.romaji || title),
      ],
    }
  })
  if (anilistCache.size > 500) anilistCache.clear()
  items.forEach((it, i) => anilistCache.set(cacheKey(it), found[i]))
  return all.map((it) => anilistCache.get(cacheKey(it)) ?? null)
}

function bestAniList(pool: AniListMedia[], it: ToVerify): AniListMedia | null {
  let best: AniListMedia | null = null
  let bestScore = 0
  for (const m of pool) {
    const name = nameScore([m.title.english, m.title.romaji, m.title.native, ...m.synonyms], [it.title, it.original_title])
    if (name === 0) continue // never accept a result whose name doesn't match
    let score = name
    const want = COUNTRY[it.format]
    if (want && m.countryOfOrigin) score += want.includes(m.countryOfOrigin) ? 1 : -2
    if (it.year && m.startDate.year) score += Math.abs(it.year - m.startDate.year) <= 1 ? 1 : Math.abs(it.year - m.startDate.year) > 3 ? -1 : 0
    if (score > bestScore) { best = m; bestScore = score }
  }
  return best
}

// Anime-Planet has no public API (and blocks automated requests), so link to its search instead.
function animePlanetLink(kind: 'anime' | 'manga', title: string) {
  return { label: 'Anime-Planet', url: `https://www.anime-planet.com/${kind}/all?name=${encodeURIComponent(title)}` }
}

// ---------- MyAnimeList (official API v2) ----------
// Free Client ID: https://myanimelist.net/apiconfig (App Type "web", any URLs). Skipped if not set.
interface MalNode { id: number; title: string; alternative_titles?: { en?: string; synonyms?: string[] }; main_picture?: { large?: string; medium?: string }; start_date?: string; synopsis?: string }

async function myAnimeList(it: ToVerify): Promise<Verified | null> {
  const clientId = process.env.MAL_CLIENT_ID
  if (!clientId) return null
  const kind = ANIME_FORMATS.includes(it.format) ? 'anime' : 'manga'
  for (const q of new Set([it.original_title || it.title, it.title])) {
    const url = `https://api.myanimelist.net/v2/${kind}?limit=5&nsfw=false&fields=start_date,main_picture,alternative_titles,synopsis&q=${encodeURIComponent(q.slice(0, 64))}` // MAL rejects long queries
    const res = await fetch(url, { headers: { 'X-MAL-CLIENT-ID': clientId }, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) continue
    const json = await res.json() as { data: { node: MalNode }[] }
    const n = json.data.map((d) => d.node).find((n) =>
      nameScore([n.title, n.alternative_titles?.en, ...(n.alternative_titles?.synonyms ?? [])], [it.title, it.original_title]) >= 2)
    if (n) return {
      source: 'MyAnimeList', url: `https://myanimelist.net/${kind}/${n.id}`, title: n.alternative_titles?.en || n.title,
      image: n.main_picture?.large ?? n.main_picture?.medium ?? null,
      year: Number(n.start_date?.slice(0, 4)) || null,
      summary: clip(n.synopsis),
      links: [animePlanetLink(kind, n.title)],
    }
  }
  return null
}

// ---------- Wikipedia (Manfra, games, and last-resort fallback) ----------
// Wikipedia's one-line descriptions say what a page is ("French comic book series", "2016 video game").
// Wikipedia names pages predictably ("Infinity (comics)", "Radiant (manfra)"), so those exact names are
// tried first in one batched request; search is the fallback (it misses one-word titles like "Infinity").
const WIKI_SUFFIX: Record<string, string[]> = {
  Anime: ['anime', 'TV series'], Donghua: ['donghua', 'TV series'], Aeni: ['TV series'],
  Manga: ['manga'], Manhwa: ['manhwa', 'webtoon'], Manhua: ['manhua'], Manfra: ['manfra', 'comics'],
  Comic: ['comics', 'comic book', 'comic'], 'Light Novel': ['light novel', 'novel'], 'Web Novel': ['web novel', 'novel'],
  Game: ['video game'],
}

const WIKI_KIND: Record<string, { hint: string; is: RegExp }> = {
  Anime: { hint: 'anime', is: /anime|animated|animation|television series|film/i },
  Donghua: { hint: 'donghua', is: /donghua|animated|animation|television series|web series/i },
  Aeni: { hint: 'animated series', is: /animated|animation|television series/i },
  Manga: { hint: 'manga', is: /manga|comic/i },
  Manhwa: { hint: 'manhwa', is: /manhwa|webtoon|comic/i },
  Manhua: { hint: 'manhua', is: /manhua|comic/i },
  Manfra: { hint: 'manfra', is: /manfra|comic|bande dessin|manga/i },
  Comic: { hint: 'comics', is: /comic|graphic novel|bande dessin|storyline|limited series|crossover/i },
  'Light Novel': { hint: 'light novel', is: /light novel|novel/i },
  'Web Novel': { hint: 'web novel', is: /web novel|novel/i },
  Game: { hint: 'video game', is: /game/i },
}

// Wikipedia's rules (mediawiki.org/wiki/Wikimedia_APIs/Rate_limits): an anonymous client with a generic
// User-Agent gets only 10 requests/minute; one whose User-Agent has a contact URL or email gets 200/minute.
// Set CONTACT_URL (e.g. the project's GitHub page) so the app identifies itself. They also ask for at most
// 3 requests at once and for waiting as long as a 429's Retry-After says (at least 5s).
// One search can need ~15 lookups, so each lookup is a SINGLE request (search + description + cover + intro
// together) and results are cached.
const WIKI_UA = process.env.CONTACT_URL
  ? `WhatsThatX/0.2 (${process.env.CONTACT_URL}) node-fetch`
  : UA
let wikiActive = 0
const wikiQueue: (() => void)[] = []
const wikiCache = new Map<string, unknown>()
let wikiPausedUntil = 0

async function wikiJson<T>(url: string): Promise<T | null> {
  if (wikiCache.has(url)) return wikiCache.get(url) as T
  while (wikiActive >= 3) await new Promise<void>((r) => wikiQueue.push(r))
  wikiActive++
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = wikiPausedUntil - Date.now()
      if (wait > 0) { if (wait > 8_000) return null; await new Promise((r) => setTimeout(r, wait)) }
      try {
        const res = await fetch(url, { headers: { 'User-Agent': WIKI_UA }, signal: AbortSignal.timeout(8_000) })
        if (res.ok) {
          const json = await res.json() as T
          if (wikiCache.size > 500) wikiCache.clear()
          wikiCache.set(url, json)
          return json
        }
        if (res.status === 429) {
          const after = Number(res.headers.get('retry-after')) || 5
          wikiPausedUntil = Date.now() + Math.max(5, after) * 1000 // pause ALL Wikipedia lookups, as asked
          console.warn(`[wikipedia] rate-limited, pausing ${Math.max(5, after)}s${process.env.CONTACT_URL ? '' : ' (set CONTACT_URL for a higher limit)'}`)
          continue
        }
        if (res.status < 500) return null // e.g. 404: a real "no"
      } catch { /* network error or timeout */ }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500))
    }
    return null
  } finally {
    wikiActive--
    wikiQueue.shift()?.()
  }
}

interface WikiPage { title: string; description?: string; extract?: string; thumbnail?: { source: string }; index: number }

// One request: full-text search, returning each hit's description, cover image and intro.
async function wikiSearch(q: string): Promise<WikiPage[]> {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', redirects: '1',
    generator: 'search', gsrsearch: q, gsrlimit: '6',
    // pilicense any: covers are usually fair-use images, which Wikipedia leaves out by default
    prop: 'description|pageimages|extracts', piprop: 'thumbnail', pithumbsize: '400', pilicense: 'any',
    exintro: '1', explaintext: '1', exsentences: '3', exlimit: '6',
  })
  const json = await wikiJson<{ query?: { pages: WikiPage[] } }>(`https://en.wikipedia.org/w/api.php?${params}`)
  return (json?.query?.pages ?? []).sort((a, b) => a.index - b.index)
}

// One request: exact page names (missing ones are simply absent), with the same details as wikiSearch.
async function wikiPages(titles: string[]): Promise<WikiPage[]> {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', redirects: '1', titles: titles.slice(0, 20).join('|'),
    prop: 'description|pageimages|extracts', piprop: 'thumbnail', pithumbsize: '400', pilicense: 'any',
    exintro: '1', explaintext: '1', exsentences: '3', exlimit: '20',
  })
  const json = await wikiJson<{ query?: { pages: (WikiPage & { missing?: boolean })[] } }>(`https://en.wikipedia.org/w/api.php?${params}`)
  return (json?.query?.pages ?? []).filter((p) => !p.missing)
}

async function wikipediaWork(it: ToVerify): Promise<Verified | null> {
  const kind = WIKI_KIND[it.format]
  if (!kind) return null
  // The title plus a format hint ("Radiant manfra") finds the right page first almost always;
  // the original-language title ("Chroniques de la Lune Noire") is the backup.
  const names = [...new Set([it.title, it.original_title].filter(Boolean) as string[])]
  const exact = names.flatMap((n) => [...(WIKI_SUFFIX[it.format] ?? []).map((suf) => `${n} (${suf})`), n])
  const queries = [...new Set([`${it.title} ${kind.hint}`, it.original_title, it.title].filter(Boolean) as string[])].slice(0, 2)
  const lookups: (() => Promise<WikiPage[]>)[] = [() => wikiPages(exact), ...queries.map((q) => () => wikiSearch(q))]
  for (const lookup of lookups) {
    // Best name match wins, not the first acceptable one: an exact "Infinity (comics)" beats a near "The Infinity War".
    // ("Radiant (manfra)" -> "Radiant": names are compared without the disambiguation suffix.)
    let page: WikiPage | undefined
    let bestScore = 1
    for (const p of await lookup()) {
      if (!p.description || !kind.is.test(p.description)) continue
      const score = nameScore([p.title.replace(/\s*\([^)]*\)\s*$/, '')], [it.title, it.original_title])
      if (score > bestScore) { page = p; bestScore = score }
    }
    if (!page) continue
    const kindKey = ANIME_FORMATS.includes(it.format) ? 'anime' : 'manga'
    return {
      source: 'Wikipedia', url: `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`,
      title: page.title.replace(/\s*\([^)]*\)\s*$/, ''),
      year: Number(page.description?.match(/\b(19|20)\d{2}\b/)?.[0]) || null,
      image: page.thumbnail?.source ?? null, summary: clip(page.extract),
      // Anime-Planet only lists anime and Asian comics, so no link for games or Western comics
      links: it.format === 'Game' || it.format === 'Comic' ? [] : [animePlanetLink(kindKey, it.title)],
    }
  }
  return null
}

// ---------- Games: Wikipedia confirms it's a game, Steam supplies a portrait cover ----------
async function game(it: ToVerify): Promise<Verified | null> {
  // Steam only supplies cover art: if it's slow or down, keep the Wikipedia match and use its image.
  const [wiki, steam] = await Promise.all([wikipediaWork(it), steamCover(it.title).catch(() => null)])
  if (!wiki) return null // unverified unless Wikipedia describes it as a game
  return { ...wiki, image: steam?.image ?? wiki.image, imageFallback: steam ? (wiki.image ?? steam.fallback) : null }
}

async function steamCover(q: string) {
  const res = await fetch(`https://store.steampowered.com/api/storesearch/?cc=us&l=en&term=${encodeURIComponent(q)}`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(4_000) })
  if (!res.ok) return null
  const json = await res.json() as { items: { id: number; name: string; type: string; tiny_image: string }[] }
  const n = norm(q)
  const apps = json.items.filter((x) => x.type === 'app' && !x.name.includes(' - ')) // " - " is usually DLC
  const hit = apps.find((x) => norm(x.name) === n) ?? apps.find((x) => norm(x.name).startsWith(n))
  if (!hit) return null // not on Steam (console/mobile exclusive): Wikipedia's image is used instead
  // The portrait cover lives at a standard path for most games; newer listings store it elsewhere,
  // so fall back to the small capsule the search itself returned (always valid).
  const base = `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${hit.id}`
  return { image: `${base}/library_600x900.jpg`, fallback: hit.tiny_image }
}

// ---------- Visual novels: VNDB ----------
async function visualNovel(it: ToVerify): Promise<Verified | null> {
  const res = await fetch('https://api.vndb.org/kana/vn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({
      filters: ['search', '=', it.original_title || it.title],
      fields: 'title, alttitle, released, description, image.url, image.sexual',
      results: 5,
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) return null
  const json = await res.json() as { results: { id: string; title: string; alttitle: string | null; released: string | null; description: string | null; image: { url: string; sexual: number } | null }[] }
  const vn = json.results.find((v) => nameScore([v.title, v.alttitle], [it.title, it.original_title]) >= 1) ?? null
  if (!vn) return null
  return {
    source: 'VNDB', url: `https://vndb.org/${vn.id}`, title: vn.title,
    year: Number(vn.released?.slice(0, 4)) || null,
    image: vn.image && vn.image.sexual < 0.5 ? vn.image.url : null, // never show suggestive covers
    summary: clip(vn.description?.replace(/\[\/?[a-z][^\]]*\]/gi, '')), // strip VNDB's [url=...] markup
  }
}

// ---------- Character names -> their series (AniList character search) ----------
// Added after a user test: the AI matched the side character "Doehring Cowart" to the wrong
// series at 95%, and only found Coiling Dragon from the main character's name. A character
// name the user typed is a hard fact we can check instead of trusting the AI's memory.
export interface CharacterHit {
  character: string // the name as AniList spells it
  title: string
  original_title: string
  names: string[] // every title of the series, for matching against AI candidates
  format: string
  year: number
  // strong: exactly one AniList character has this name. support: one Kitsu character has it.
  // ambiguous: several characters share it ("Bebe" is also a Madoka character's nickname).
  // None of them push the AI's guesses down: names repeat across series (AniList's only "Fang Yuan"
  // is from The Ravages of Time, not Reverend Insanity), so the user sees both and picks.
  strength: 'strong' | 'support' | 'ambiguous'
  source: 'AniList' | 'Kitsu'
  typedIndex?: number
}

const ANILIST_FORMAT = (format: string | null, country: string | null): string | null => {
  const c = country ?? 'JP'
  if (!format) return null
  if (['TV', 'TV_SHORT', 'MOVIE', 'SPECIAL', 'OVA', 'ONA'].includes(format)) return c === 'CN' || c === 'TW' ? 'Donghua' : c === 'KR' ? 'Aeni' : 'Anime'
  if (format === 'MANGA' || format === 'ONE_SHOT') return c === 'CN' || c === 'TW' ? 'Manhua' : c === 'KR' ? 'Manhwa' : c === 'FR' ? 'Manfra' : 'Manga'
  if (format === 'NOVEL') return c === 'JP' ? 'Light Novel' : 'Web Novel'
  return null
}

interface AniListCharacter {
  name: { full: string | null; native: string | null; alternative: (string | null)[] }
  media: { nodes: { format: string | null; countryOfOrigin: string | null; startDate: { year: number | null }; synonyms: string[];
    title: { english: string | null; romaji: string | null; native: string | null } }[] }
}

export async function worksForCharacters(names: string[]): Promise<CharacterHit[]> {
  // Only real names: 3+ letters, at most 3 of them per search.
  const wanted = [...new Set(names.map((n) => n.trim()).filter((n) => norm(n).length >= 3))].slice(0, 3)
  if (wanted.length === 0) return []
  const varDefs = wanted.map((_, i) => `$c${i}: String`).join(', ')
  const parts = wanted.map((_, i) => `c${i}: Page(perPage: 6) { characters(search: $c${i}) {
    name { full native alternative }
    media(perPage: 4, sort: POPULARITY_DESC) { nodes { format countryOfOrigin startDate { year } synonyms title { english romaji native } } } } }`)
  const json = await aniListPost(`query (${varDefs}) { ${parts.join('\n')} }`, Object.fromEntries(wanted.map((n, i) => [`c${i}`, n])))
  const hits: CharacterHit[] = []
  wanted.forEach((typed, i) => {
    const chars: AniListCharacter[] = json.data?.[`c${i}`]?.characters ?? []
    const t = norm(typed)
    const fullNames = (c: AniListCharacter) => [c.name.full, c.name.native, ...c.name.alternative].filter(Boolean) as string[]
    // Exact name (in either name order, e.g. "Baruch Linley"), or a single typed name ("Gabimaru", "Linley")
    // that is one part of exactly one character's name. Loose matches are rejected: AniList's search for
    // "Bebe" returns three unrelated characters.
    const exact = chars.filter((c) => fullNames(c).some((n) => norm(n) === t || norm(n.split(/\s+/).reverse().join(' ')) === t))
    const partial = chars.filter((c) => fullNames(c).some((n) => n.split(/\s+/).some((p) => norm(p) === t)))
    const match = exact[0] ?? (!/\s/.test(typed.trim()) && partial.length === 1 ? partial[0] : null)
    const strength = exact.length > 1 ? 'ambiguous' as const : 'strong' as const
    const m = match?.media.nodes[0]
    const format = m && ANILIST_FORMAT(m.format, m.countryOfOrigin)
    if (!match || !m || !format) return
    hits.push({
      typedIndex: i,
      character: match.name.full ?? typed,
      title: m.title.english || m.title.romaji || '',
      original_title: m.title.romaji || '',
      names: [m.title.english, m.title.romaji, m.title.native, ...m.synonyms].filter(Boolean) as string[],
      format,
      year: m.startDate.year ?? 0,
      strength,
      source: 'AniList',
    })
  })
  // Names AniList doesn't know: try Kitsu (it has Bebe from Coiling Dragon and Yao Lao from
  // Battle Through the Heavens, which AniList lacks). Jikan (MyAnimeList) was tried too but timed out.
  const missing = wanted.filter((n, i) => !hits.some((h) => h.strength === 'strong' && h.typedIndex === i))
  const kitsu = await Promise.all(missing.map((n) => kitsuCharacter(n).catch(() => null)))
  return [...hits, ...kitsu.filter((h): h is CharacterHit => !!h)]
}

const KITSU_FORMAT: Record<string, string> = {
  TV: 'Anime', movie: 'Anime', OVA: 'Anime', ONA: 'Anime', special: 'Anime', music: 'Anime',
  manga: 'Manga', one_shot: 'Manga', manhua: 'Manhua', manhwa: 'Manhwa', novel: 'Light Novel', oel: 'Manga',
}
interface KitsuItem { id: string; type: string; attributes: Record<string, unknown>; relationships?: Record<string, { data?: { id: string; type: string } | { id: string; type: string }[] | null }> }
async function kitsuCharacter(typed: string): Promise<CharacterHit | null> {
  const url = `https://kitsu.io/api/edge/characters?filter[name]=${encodeURIComponent(typed)}&page[limit]=5&include=mediaCharacters.media`
  const res = await fetch(url, { headers: { Accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(5000) })
  if (!res.ok) return null
  const json = (await res.json()) as { data?: KitsuItem[]; included?: KitsuItem[] }
  const t = norm(typed)
  const exact = (json.data ?? []).filter((c) => {
    const names = [c.attributes.canonicalName, ...((c.attributes.otherNames as string[] | undefined) ?? [])].filter(Boolean) as string[]
    return names.some((n) => norm(n) === t || norm(n.split(/\s+/).reverse().join(' ')) === t)
  })
  if (exact.length !== 1) return null // none, or several different characters share the name
  const byKey = new Map((json.included ?? []).map((x) => [`${x.type}/${x.id}`, x]))
  const links = exact[0].relationships?.mediaCharacters?.data
  for (const link of Array.isArray(links) ? links : []) {
    const mc = byKey.get(`mediaCharacters/${link.id}`)
    const ref = mc?.relationships?.media?.data
    const media = ref && !Array.isArray(ref) ? byKey.get(`${ref.type}/${ref.id}`) : undefined
    const a = media?.attributes as { canonicalTitle?: string; titles?: Record<string, string | null>; abbreviatedTitles?: string[] | null; subtype?: string; startDate?: string | null } | undefined
    const format = a?.subtype && KITSU_FORMAT[a.subtype]
    if (!a?.canonicalTitle || !format) continue
    const titles = a.titles ?? {}
    return {
      character: String(exact[0].attributes.canonicalName ?? typed),
      title: titles.en || a.canonicalTitle,
      original_title: titles.en_jp || titles.en_cn || titles.en_kr || a.canonicalTitle,
      names: [a.canonicalTitle, ...Object.values(titles), ...(a.abbreviatedTitles ?? [])].filter(Boolean) as string[],
      format,
      year: Number(a.startDate?.slice(0, 4)) || 0,
      strength: 'support',
      source: 'Kitsu',
    }
  }
  return null
}

export const sameWork = (a: string[], b: string[]) => nameScore(a, b) >= 2

// ---------- MangaUpdates (Baka-Updates): niche manhua, manhwa, novels and manga ----------
// Free public API, no key. Far better than AniList for Chinese and Korean titles and web novels,
// and it lists manfra ("French"). It matches alternate names too: "Reverend Insanity" is listed as
// "Gu Daoist Master", and the search reports which name matched (hit_title).
const MU_TYPES: Record<string, string[]> = {
  Manga: ['Manga'], Manhwa: ['Manhwa'], Manhua: ['Manhua'], Manfra: ['French'],
  'Light Novel': ['Novel'], 'Web Novel': ['Novel'],
}
interface MUResult {
  hit_title: string
  record: { title: string; url: string; description: string | null; type: string; year: string | null
    image?: { url?: { original?: string | null } } | null }
}
const muCache = new Map<string, Verified | null>()
let muActive = 0
async function muSearch(q: string): Promise<MUResult[]> {
  while (muActive >= 2) await new Promise((r) => setTimeout(r, 150)) // be gentle: 2 at a time
  muActive++
  try {
    const res = await fetch('https://api.mangaupdates.com/v1/series/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': WIKI_UA },
      body: JSON.stringify({ search: q, perpage: 8 }),
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return []
    return ((await res.json()) as { results?: MUResult[] }).results ?? []
  } finally { muActive-- }
}

async function mangaUpdates(it: ToVerify): Promise<Verified | null> {
  const types = MU_TYPES[it.format]
  if (!types) return null // print formats only (no anime, games or Western comics)
  const key = `${it.format}|${it.title}|${it.original_title ?? ''}`
  if (muCache.has(key)) return muCache.get(key) ?? null
  const queries = [...new Set([it.title, it.original_title].filter((q): q is string => !!q && q.trim().length > 0))]
  const pool = (await Promise.all(queries.map(muSearch))).flat()
  let best: MUResult | null = null
  let bestScore = 0
  for (const r of pool) {
    if (r.record.type === 'Doujinshi') continue // fan works, never the answer
    const name = nameScore([r.record.title, r.hit_title], [it.title, it.original_title])
    if (name === 0) continue
    let score = name + (types.includes(r.record.type) ? 1 : -1)
    const y = Number(r.record.year)
    if (it.year && y) score += Math.abs(it.year - y) <= 1 ? 1 : Math.abs(it.year - y) > 3 ? -1 : 0
    if (score > bestScore) { best = r; bestScore = score }
  }
  const v: Verified | null = best && {
    source: 'MangaUpdates', url: best.record.url, title: best.record.title.replace(/\s*\(Novel\)$/, ''),
    image: best.record.image?.url?.original ?? null,
    year: Number(best.record.year) || null,
    summary: clip(best.record.description?.replace(/\[\/?[a-z]+[^\]]*\]/gi, '')),
  }
  if (muCache.size > 500) muCache.clear()
  muCache.set(key, v)
  return v
}

// ---------- Comic Vine: Western comics (needs a free key) ----------
// Get one at https://comicvine.gamespot.com/api/ and set COMICVINE_API_KEY. Without it this is skipped.
// Comic Vine allows 200 requests per hour per resource and blocks bursts, so: one at a time, cached,
// and only after Wikipedia (which handles most famous comics) found nothing.
interface CVVolume { name: string; start_year: string | null; site_detail_url: string; deck: string | null
  description: string | null; count_of_issues: number | null; publisher: { name: string } | null
  image: { original_url?: string; medium_url?: string } | null }
const cvCache = new Map<string, Verified | null>()
let cvQueue: Promise<unknown> = Promise.resolve()
async function comicVine(it: ToVerify): Promise<Verified | null> {
  const key = process.env.COMICVINE_API_KEY
  if (!key || it.format !== 'Comic') return null
  const cacheKey = `${it.title}|${it.year ?? ''}`
  if (cvCache.has(cacheKey)) return cvCache.get(cacheKey) ?? null
  const run = cvQueue.then(async () => {
    const url = `https://comicvine.gamespot.com/api/search/?api_key=${encodeURIComponent(key)}&format=json&resources=volume&limit=10&query=${encodeURIComponent(it.title)}`
    const res = await fetch(url, { headers: { 'User-Agent': WIKI_UA }, signal: AbortSignal.timeout(8000) })
    const json = (await res.json().catch(() => ({}))) as { status_code?: number; error?: string; results?: CVVolume[] }
    if (json.status_code !== 1) { console.warn(`[comicvine] ${json.error ?? res.status}`); return null }
    let best: CVVolume | null = null
    let bestScore = 0
    for (const v of json.results ?? []) {
      const name = nameScore([v.name], [it.title, it.original_title])
      if (name === 0) continue
      const y = Number(v.start_year)
      // Prefer the main run: the right year, then more issues (not a one-shot with the same name).
      const score = name + (it.year && y ? (Math.abs(it.year - y) <= 1 ? 1 : -1) : 0) + Math.min(1, (v.count_of_issues ?? 0) / 50)
      if (score > bestScore) { best = v; bestScore = score }
    }
    return best && {
      source: 'Comic Vine' as const, url: best.site_detail_url,
      title: best.publisher ? `${best.name} (${best.publisher.name})` : best.name,
      image: best.image?.original_url ?? best.image?.medium_url ?? null,
      year: Number(best.start_year) || null,
      summary: clip(best.deck || best.description),
    }
  })
  cvQueue = run.catch(() => null)
  const v = await run
  if (cvCache.size > 500) cvCache.clear()
  cvCache.set(cacheKey, v)
  return v
}
