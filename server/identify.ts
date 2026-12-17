// Core feature: turn a half-remembered description (and/or a screenshot)
// into ranked, VERIFIED title matches across ACGN formats.
//
//   1. The AI (Claude, or Gemini's free tier) proposes candidates as structured JSON.
//   2. Each candidate and connection is checked against AniList / Wikipedia+Steam / VNDB (verify.ts).
//   3. A screenshot also goes to trace.moe for an exact anime-scene match.
import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import { GoogleGenAI } from '@google/genai'

// Created on first use so the server still boots (and serves a clear error) without a key.
// Reads ANTHROPIC_API_KEY from .env, or an `ant auth login` profile.
let client: Anthropic | null = null
const getClient = () => (client ??= new Anthropic())

// Genres the user can tick. AniList's genre names, plus Isekai / Cultivation / Martial Arts / School,
// which people commonly use for ACGN works.
// How many guesses the AI writes per search (1-5). Fewer = less text to generate = faster,
// but fewer backup guesses for obscure titles. Set MAX_CANDIDATES in .env to change it.
export const MAX_CANDIDATES = Math.min(5, Math.max(1, Number(process.env.MAX_CANDIDATES) || 3))

export const GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Isekai', 'Cultivation', 'Romance', 'Slice of Life', 'Sci-Fi', 'Mecha', 'Horror', 'Mystery', 'Psychological', 'Sports', 'Supernatural', 'Historical', 'Martial Arts', 'Music', 'School'] as const

export const FORMATS = [
  'Anime', 'Donghua', 'Aeni',
  'Manga', 'Manhua', 'Manhwa', 'Manfra', 'Comic',
  'Light Novel', 'Web Novel',
  'Game', 'Visual Novel',
] as const

export const RELATIONS = [
  'Adapted from', 'Adapted into', 'Prequel', 'Sequel',
  'Spin-off', 'Same universe', 'Crossover',
] as const

// A related work in ANOTHER format: this is how anime and games get linked for lore.
const Connection = z.object({
  title: z.string(),
  format: z.enum(FORMATS),
  relation: z.enum(RELATIONS).describe('How the connected work relates TO the candidate'),
  note: z.string().describe('One short sentence: what lore or story this connection adds'),
})

const Candidate = z.object({
  title: z.string().describe('Most common English title'),
  original_title: z.string().describe('Title in original language/romanization, or empty string'),
  format: z.enum(FORMATS),
  year: z.number().int().describe('First release year, or 0 if unsure'),
  confidence: z.number().int().describe('0-100: how well this matches the description'),
  summary: z.string().describe('2-3 sentence spoiler-free synopsis: premise, main character, setting'),
  why: z.string().describe('One or two sentences tying specific remembered details to this work'),
  mismatches: z.string().describe('Details the user gave that do NOT fit this work, or empty string'),
  connections: z.array(Connection).describe('Up to 4 real related works in OTHER formats (games <-> anime/manga/novels first), or empty'),
  lore_tip: z.string().describe('Where to start / in what order to experience the franchise for the full story, or empty string'),
})

const Result = z.object({
  candidates: z.array(Candidate).describe(`Up to ${MAX_CANDIDATES} candidates, best first`),
  character_names: z.array(z.string()).describe(
    'Character names the USER wrote in their description, copied exactly as typed (never names you add yourself), or empty',
  ),
  follow_up_question: z.string().describe(
    'If confidence is low, ONE short question whose answer would best narrow it down; else empty string',
  ),
})

const SYSTEM = `You identify works across the whole ACGN space: anime, donghua (Chinese animation), aeni (Korean animation), manga, manhua, manhwa, manfra (French manga-style comics), Western comics and graphic novels, light novels, web novels, video games and visual novels. Users give vague, half-remembered descriptions.

Users remember fragments: a scene, a character's look, a boss fight, a plot twist, an art style, roughly when they saw or played it. Descriptions may be wrong in places.
- Propose up to ${MAX_CANDIDATES} real, published works. Never invent titles. If unsure a work exists, leave it out.
- If the same story exists in several formats (e.g. game -> anime, web novel -> manhwa -> anime), list the format the user most likely saw as the candidate, and put the others in "connections".
- "Comic" means Western comics and graphic novels: American comics (Marvel, DC, Dark Horse, Image, IDW, Boom! and others) and European comics / bande dessinée (e.g. Valérian and Laureline, Black Moon Chronicles, Asterix, Tintin). Manga-style French comics like Radiant are "Manfra" instead. For a Western comic, use the series or storyline name as it appears on English Wikipedia (e.g. "Civil War", "The Infinity Gauntlet", "Extremis"), and put the original-language title of a European comic in original_title.
- If the candidate is an adaptation, its connections MUST start with its original source work, relation "Adapted from", in the correct format (e.g. the Radiant anime is adapted from a Manfra by Tony Valente; Solo Leveling's manhwa is adapted from a Web Novel).
- connections are the cross-media lore map: prioritise links between games and anime/manga/novels (adaptations, prequels, side stories that explain backstory). Only list connections you are sure exist; empty is better than wrong.
- For a screenshot: use the art style, character designs, outfits, logos and any visible text. If a "scene search hint" is given, treat it as strong evidence but check that it fits the image.
- lore_tip: practical order to experience the franchise for the full story (e.g. "Play the game first; the anime skips the true route"). Empty if there is nothing useful to say.
- confidence must be honest: a single vague detail should not score above 50.
- If the user names a character you do not clearly recognise, do NOT match on the name's sound or style: keep confidence at 40 or below.
- When your best candidate is below 70 confidence, give ${MAX_CANDIDATES} DIFFERENT candidates (not just one), so the user can pick.
- Respect the user's format filter if given; respect the exclude list.
- Ask a follow_up_question only when the top candidate is below 70 confidence.`

export interface IdentifyInput {
  description: string
  formats?: string[]
  genres?: string[]
  exclude?: string[]
  image?: { mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string } // base64
  sceneHint?: SceneMatch | null // trace.moe's best guess for the screenshot, even if not certain
  deep?: boolean // "Search deeper": use the larger, slower model
}

function buildPrompt(input: IdentifyInput) {
  return [
    `Description: ${input.description || '(none - identify from the image)'}`,
    input.formats?.length ? `Only these formats: ${input.formats.join(', ')}` : '',
    input.genres?.length ? `Genres the user remembers (strong hint, but their memory may be loose): ${input.genres.join(', ')}` : '',
    input.exclude?.length ? `Already ruled out by the user (do not suggest): ${input.exclude.join('; ')}` : '',
    input.sceneHint ? `Scene search hint: this frame looks ${input.sceneHint.similarity}% similar to the anime "${input.sceneHint.title}"${input.sceneHint.episode != null ? ` episode ${input.sceneHint.episode}` : ''}.` : '',
  ].filter(Boolean).join('\n')
}

// A user-facing error from whichever AI provider is active.
export class AIError extends Error {
  constructor(message: string, public status = 502) { super(message) }
}

export type Provider = 'claude' | 'gemini' | 'backup'

// Which AI answers: AI_PROVIDER if set, otherwise whichever key is present (Claude first).
export function activeProvider(): Provider | null {
  const forced = process.env.AI_PROVIDER?.toLowerCase()
  if (forced === 'claude' || forced === 'gemini') return forced
  if (process.env.ANTHROPIC_API_KEY) return 'claude'
  if (process.env.GEMINI_API_KEY) return 'gemini'
  return null
}

export async function askAI(input: IdentifyInput): Promise<z.infer<typeof Result> & { provider: Provider }> {
  const provider = activeProvider()
  if (!provider && !backupConfigured()) throw new AIError('No AI key on the server. Add GEMINI_API_KEY (free) or ANTHROPIC_API_KEY to .env. See README > Setup.', 500)
  let used: Provider = provider ?? 'backup'
  let raw: z.infer<typeof Result>
  try {
    raw = provider === 'claude' ? await askClaude(input) : provider === 'gemini' ? await askGemini(input, input.deep) : await askBackup(input)
  } catch (err) {
    // Quota used up, overloaded or too slow: a free backup AI answers instead of showing an error.
    if (!(provider && backupConfigured() && err instanceof AIError && [429, 503, 504].includes(err.status))) throw err
    console.warn(`[ai] ${provider} unavailable (${err.status}), using the backup AI`)
    raw = await askBackup(input)
    used = 'backup'
  }
  return { ...raw, candidates: raw.candidates.slice(0, MAX_CANDIDATES), provider: used }
}

// ---------- Backup AI (free tier, any OpenAI-compatible service: Groq, OpenRouter, Mistral...) ----------
// Used when the main AI's free quota runs out or it's overloaded. Text only: it doesn't see screenshots,
// but still gets the description and trace.moe's scene hint.
const BACKUP_URL = () => (process.env.BACKUP_AI_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '')
export const backupConfigured = () => Boolean(process.env.BACKUP_AI_KEY && process.env.BACKUP_AI_MODEL)

async function askBackup(input: IdentifyInput) {
  const model = process.env.BACKUP_AI_MODEL!
  let res: Response
  try {
    res = await fetch(`${BACKUP_URL()}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BACKUP_AI_KEY}` },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `${SYSTEM}\n\nReply with ONLY a JSON object that matches this JSON Schema:\n${JSON.stringify(z.toJSONSchema(Result))}` },
          { role: 'user', content: buildPrompt(input) + (input.image ? '\n(The user also attached a screenshot you cannot see: rely on the description and any scene hint.)' : '') },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    })
  } catch {
    throw new AIError('The AI is busy right now. Try again in a minute.', 503)
  }
  if (res.status === 429) throw new AIError('The free AI quota is used up for now. Try again in a few minutes.', 429)
  if (res.status === 401 || res.status === 403) throw new AIError('The backup AI rejected its key. Check BACKUP_AI_KEY.', 500)
  if (res.status === 404 || res.status === 400) throw new AIError(`The backup AI rejected the request (${res.status}). Check BACKUP_AI_MODEL "${model}" and BACKUP_AI_URL.`, 500)
  if (!res.ok) throw new AIError(`Backup AI error (${res.status}).`)
  const json = await res.json().catch(() => null)
  const parsed = Result.safeParse(safeJson(json?.choices?.[0]?.message?.content))
  if (!parsed.success) throw new AIError('Could not read the model response. Try again.')
  return parsed.data
}

// ---------- Claude ----------
async function askClaude(input: IdentifyInput) {
  const content: Anthropic.Beta.BetaContentBlockParam[] = []
  if (input.image) {
    content.push({ type: 'image', source: { type: 'base64', media_type: input.image.mediaType, data: input.image.data } })
  }
  content.push({ type: 'text', text: buildPrompt(input) })

  try {
    const response = await getClient().beta.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'medium', format: betaZodOutputFormat(Result) },
      // On a policy decline, the API retries on a fallback model inside the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      messages: [{ role: 'user', content }],
    })
    if (response.stop_reason === 'refusal') throw new AIError('The model declined this request. Try rephrasing.')
    if (!response.parsed_output) throw new AIError('Could not read the model response. Try again.')
    return response.parsed_output
  } catch (err) {
    if (err instanceof AIError) throw err
    if (err instanceof Anthropic.AuthenticationError) throw new AIError('The Claude API key is invalid. Check ANTHROPIC_API_KEY in .env.', 500)
    if (err instanceof Anthropic.RateLimitError) throw new AIError('Too many requests right now. Wait a moment and try again.', 429)
    if (err instanceof Anthropic.APIError) throw new AIError(`Claude API error (${err.status}).`)
    throw err
  }
}

// ---------- Gemini (free tier) ----------
// Model is configurable because free-tier model names change; pick one in Google AI Studio.
// gemini-3.5-flash-lite: answered in ~5s on a new free key (Dec 2026); bigger models stalled or returned 503 "high demand".
const GEMINI_MODEL = () => process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
// "Search deeper": the same model with high thinking. In a user test (Coiling Dragon described by a
// side character or an ability) low thinking missed 3 of 6 searches; high thinking found all 3 at
// 90-95% in 12-21s. gemini-3.8-flash also found them but took ~40s and its free quota ran out for
// the day after a few searches. High thinking is ~2-3x slower, so it runs only when asked.
const GEMINI_DEEP_MODEL = () => process.env.GEMINI_DEEP_MODEL || GEMINI_MODEL()
const GEMINI_DEEP_THINKING = () => process.env.GEMINI_DEEP_THINKING || 'high'
let gemini: GoogleGenAI | null = null

async function askGemini(input: IdentifyInput, deep = false) {
  const model = deep ? GEMINI_DEEP_MODEL() : GEMINI_MODEL()
  const limit = deep ? 90_000 : 60_000
  gemini ??= new GoogleGenAI({}) // reads GEMINI_API_KEY
  const parts: ({ type: 'text'; text: string } | { type: 'image'; data: string; mime_type: string })[] = [
    { type: 'text', text: buildPrompt(input) },
  ]
  if (input.image) parts.push({ type: 'image', data: input.image.data, mime_type: input.image.mediaType })

  let text: string | undefined
  try {
    // Some models can take minutes (or never answer) on the free tier: give up after 60s (90s when deep).
    const interaction = await Promise.race([
      gemini.interactions.create({
        model: model,
        system_instruction: SYSTEM,
        input: parts,
        response_format: { type: 'text', mime_type: 'application/json', schema: z.toJSONSchema(Result) },
        // Thinking is most of the wait on Flash-Lite; see README > Testing for the measured trade-off.
        generation_config: { thinking_level: deep ? GEMINI_DEEP_THINKING() : process.env.GEMINI_THINKING || 'low' },
      // The SDK's automatic retries turned a used-up quota into a ~40s wait ending in an error.
      // Fail fast for deep searches (the user is already waiting longer).
      }, deep ? { maxRetries: 0 } : undefined),
      new Promise<never>((_, reject) => setTimeout(() => reject(new AIError(
        `Gemini model "${model}" took over ${limit / 1000} seconds. Try a faster model (e.g. a Flash model) in GEMINI_MODEL.`, 504)), limit)),
    ])
    text = interaction.output_text ?? undefined
  } catch (err) {
    if (err instanceof AIError) throw err // our own timeout: keep its message
    const status = (err as { status?: number }).status
    if (status === 400 || status === 401 || status === 403) {
      throw new AIError(`Gemini rejected the request (${status}). Check GEMINI_API_KEY, and that GEMINI_MODEL "${model}" is available to your key in Google AI Studio.`, 500)
    }
    if (status === 404) throw new AIError(`Gemini model "${model}" not found. Set GEMINI_MODEL in .env to a model listed in Google AI Studio.`, 500)
    if (status === 429) throw new AIError(deep ? 'The deeper search has used up its free quota for now. Try again in a few minutes.' : 'Gemini free-tier limit reached. Wait a minute and try again.', 429)
    if (status === 503) throw new AIError(`Gemini model "${model}" is overloaded right now. Try again shortly, or set GEMINI_MODEL to another model.`, 503)
    if (status) throw new AIError(`Gemini API error (${status}).`)
    throw err
  }

  // Gemini's JSON mode is not schema-enforced as strictly, so validate before trusting it.
  const parsed = Result.safeParse(safeJson(text))
  if (!parsed.success) throw new AIError('Could not read the model response. Try again.')
  return parsed.data
}

function safeJson(text: string | undefined) {
  try { return JSON.parse(text ?? '') } catch { return null }
}

// ---------- trace.moe: exact scene lookup for anime screenshots ----------
export interface SceneMatch {
  anilistId: number
  title: string
  episode: number | null
  at: number // seconds into the episode
  similarity: number
  preview: string
  exact: boolean // >= 87% similar: shown to the user as an exact scene match
}

export async function traceMoe(image: Buffer, mediaType: string): Promise<SceneMatch | null> {
  const res = await fetch('https://api.trace.moe/search?anilistInfo&cutBorders', {
    method: 'POST',
    headers: { 'Content-Type': mediaType },
    body: new Uint8Array(image),
    signal: AbortSignal.timeout(8_000), // it runs before the AI now, so never let it hold things up
  })
  if (!res.ok) return null
  const json = await res.json()
  const top = json.result?.[0]
  // Below ~87% is often a wrong match, so it is only passed to the AI as a hint (not shown as fact);
  // below 75% it's noise.
  if (!top || top.similarity < 0.75) return null
  return {
    anilistId: top.anilist.id,
    title: top.anilist.title.english || top.anilist.title.romaji,
    episode: top.episode ?? null,
    at: Math.round(top.from),
    similarity: Math.round(top.similarity * 100),
    preview: top.image,
    exact: top.similarity >= 0.87,
  }
}
