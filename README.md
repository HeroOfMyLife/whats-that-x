# What's That X? Find the anime, comic, novel or game you half-remember

Silicon Valley Buildathon 2026 submission.

## Problem

"What was that anime where…?" Movie fans have tools like *What Is That Movie* and
*FindFilm*. Fans of ACGN (anime, comics, games and novels) don't: anime, donghua, aeni,
manga, manhua, manhwa, manfra, Western comics and graphic novels, light novels, web novels, video games and visual novels. These works have long romanized titles, several
adaptations (web novel → manhwa → anime) and are often seen as clips with no title
attached. Their lore is also spread across media: the backstory to an anime may only exist in a game.
Keyword search fails when all you remember is *"the kid with the ring
that has an old man living in it."*

## What it does

1. **Describe it in your own words.** A plot fragment, a scene, a character, the art
   style, roughly when you saw it.
2. **Or paste a screenshot.** Anime frames are matched to the exact episode and
   timestamp by trace.moe. Any image (including manga and manhwa panels) is also read by the AI,
   with trace.moe's best guess passed along as a hint.
3. **Get up to 3 ranked matches** (configurable), each with:
   - a confidence meter, a **synopsis** from the official source, *why it fits*, and *what doesn't fit*
   - a **✓ Verified** check with real cover art: AniList for anime, comics and novels,
     Wikipedia for Manfra and Western comics, Wikipedia + Steam for games, VNDB for visual novels. Titles that can't be
     verified are flagged, so made-up answers never look real.
   - an **"Originally a …"** badge when it's an adaptation (e.g. the Radiant anime is originally a Manfra)
   - **Connected works:** the same franchise in other formats (game → anime, web novel →
     manhwa → anime, prequel games, spin-offs), each one verified too
   - a **lore tip**: what order to experience the franchise in for the full story
4. **Narrow it down.** "Not it, try again" rules out a title and searches again.
   If the match is weak, the app asks one follow-up question, like the other apps do.

Optional filters: any of the 12 formats (including **Comic**: Marvel, DC, Dark Horse, Image and other American comics, plus European comics like *Valérian* and *Black Moon Chronicles*), and 20 genres (Isekai, Cultivation, Romance…). Genres are a hint to the AI, not a hard filter, because people often misremember them.

## Setup

```
npm install
```

Give the server an AI key. Copy `.env.example` to `.env` and fill in **one** of:

- `GEMINI_API_KEY` — **free**, from [Google AI Studio](https://aistudio.google.com/apikey) (no card).
  If the default model isn't available to your key, set `GEMINI_MODEL` to one listed in AI Studio.
  Note: on Gemini's free tier, Google may use prompts to improve its products.
- `ANTHROPIC_API_KEY` — paid, from [console.anthropic.com](https://console.anthropic.com). Uses Claude Opus 5.5.

Optional, free: `MAL_CLIENT_ID` from [myanimelist.net/apiconfig](https://myanimelist.net/apiconfig)
lets the app check MyAnimeList for titles AniList doesn't have.

Optional, free (non-commercial): `COMICVINE_API_KEY` from [comicvine.gamespot.com/api](https://comicvine.gamespot.com/api/)
lets the app check Western comics that have no English Wikipedia page, with their covers.

Optional: `MAX_CANDIDATES` (1–5, default 3) sets how many guesses the AI may return.

Optional, free: a **backup AI** for when Gemini's free quota runs out or it's overloaded. Any
OpenAI-compatible service works; set `BACKUP_AI_KEY` and `BACKUP_AI_MODEL` (a model name from that
service's model list), plus `BACKUP_AI_URL` if it isn't Groq:

| Service | `BACKUP_AI_URL` | Key from |
|---|---|---|
| Groq (default) | *(leave empty)* | [console.groq.com/keys](https://console.groq.com/keys) |
| OpenRouter (models ending in `:free`) | `https://openrouter.ai/api/v1` | [openrouter.ai/keys](https://openrouter.ai/keys) |
| Mistral | `https://api.mistral.ai/v1` | [console.mistral.ai](https://console.mistral.ai) |

The backup is text only: it doesn't see screenshots, but still gets the description and trace.moe's scene hint.

Optional: `RATE_LIMIT_PER_MINUTE` (default 6) and `RATE_LIMIT_PER_DAY` (default 60) searches per person,
so one person or a bot can't use up the free AI quota for everyone.

Recommended: `CONTACT_URL` (e.g. your GitHub repo URL). Wikipedia gives anonymous apps with no contact
details only 10 requests a minute; with one it allows 200, which matters once several people use the app.

With both AI keys set, Claude is used unless `AI_PROVIDER=gemini`. Keys stay on the server and never reach the browser.
Without any key, screenshot search still works for anime frames (trace.moe is free).

```
npm run dev
```

With the app running, `npm run test:smoke` checks the main features end to end (about 4 minutes).
It runs more than 6 searches a minute, so start the app with `RATE_LIMIT_PER_MINUTE=30` in `.env` first.

Open http://localhost:5174.

**Deploying (Render):** New → Web Service from this repository, Node runtime, build command
`npm ci --include=dev && npm run build`, start command `npm start`, free instance. Add `GEMINI_API_KEY`,
`GEMINI_MODEL` and `CONTACT_URL` as environment variables. Render redeploys on every push to `main`.
The `Dockerfile` runs the same app on any Docker host (it listens on `PORT`, default 7860).

**Logo:** save your logo as `public/logo.png` (transparent PNG). It appears above the title automatically.

## How it's built

| Part | File |
|---|---|
| React UI (describe, screenshot, filters, results, refine loop) | `src/App.tsx` |
| API server (validation, error handling) | `server/index.ts` |
| Answer cache and per-person rate limit | `server/guard.ts` |
| AI prompt + structured output schema (Claude or Gemini, free backup AI), trace.moe | `server/identify.ts` |
| Verification: AniList, MyAnimeList, MangaUpdates, Comic Vine, Wikipedia + Steam, VNDB | `server/verify.ts` |
| Character lookup: AniList, then Kitsu | `server/verify.ts` (`worksForCharacters`) |
| End-to-end smoke test (26 cases) | `scripts/smoke-test.mjs` |

- The AI (**Claude Opus 5.5**, or **Gemini** on the free tier) returns **structured JSON** from one
  shared Zod schema, so either provider gives the same shape. Gemini output is re-validated before use.
- **Keeping it free:** a repeated search (same description and filters, ignoring case and spacing) gets the
  saved answer for 12 hours, with no AI call. Answers where a database was too busy to check a title aren't
  saved. Each person gets 6 new searches a minute and 60 a day. When Gemini's quota is used up, overloaded
  or too slow, a free backup AI answers instead, and the page says so.
- Candidates **and** their connections are verified in one pass: one batched AniList GraphQL request
  plus parallel Wikipedia/Steam/VNDB lookups. Every source is free and needs no key.
- A search result is only accepted if its **name matches** (scored on title, country of origin and year),
  so a wrong cover is never shown. Anything AniList misses falls back to MyAnimeList, then **MangaUpdates**
  (the most complete list of manhua, manhwa and Asian web novels; free, no key), then Wikipedia. Western comics
  go Wikipedia, then **Comic Vine** (if a key is set).
- **Character names** the user typed are looked up on AniList, then on Kitsu for names AniList lacks. A
  name only one AniList character has adds or raises that series to 90%; a Kitsu match raises an agreeing
  guess or adds the series as an extra option; a name several characters share can only raise a guess the AI
  already made. Character matches never push the AI's own guesses down, because names repeat across series.
- Steam only supplies game cover art (4-second limit). If it's slow or down, the game stays verified and
  uses Wikipedia's image.
- Wikipedia lookups follow its rate-limit rules: each lookup is one request (exact page names like
  "Infinity (comics)" first, then search, each returning description, cover and intro together), at most 3
  at a time, results cached, and a 429 pauses all lookups for as long as Wikipedia asks.
- VNDB covers flagged as suggestive are never shown.
- Titles AniList misses are retried on **MyAnimeList** (official API, optional Client ID). Every anime/comic
  result also links to its MyAnimeList page (via AniList's stored MAL ID, no extra request) and to an
  **Anime-Planet** search. Anime-Planet has no public API and blocks automated requests, so it is links only.
- For screenshots, trace.moe runs **first** (~2s, capped at 8s) and its guess is given to the AI as a hint.
  The two fail independently: an anime frame still gets its episode match if the AI is down or has no key.

## Testing and iteration

<!-- Judges score this. Keep it concrete. -->
- **Bug found while building:** AniList returns *nothing* for a batch if any single title
  in it doesn't exist, so one made-up suggestion hid all the real ones. Fixed by
  looking each title up as its own one-result list. Verified with 2 real titles + 1 fake: the real ones were found and the fake one was flagged.
- **Bug found while adding games:** Steam matched "Persona 4" to an upcoming remake whose
  cover images live at a different address, so the card showed no art. Now it prefers exact
  title matches, skips DLC, and falls back to the image Steam's search itself returns.
- **Picking a free model by testing:** the largest Gemini model never answered (over 5 minutes),
  and two Flash models returned "high demand" errors that the SDK silently retried, so the app looked frozen.
  `gemini-3.5-flash-lite` answered a full search in ~15s, so it became the default. Added a 60-second
  limit and clear "model busy" messages so the app can't hang again.
- **Speed:** timing each stage showed the AI took ~21s (text) to ~26s (image); title checks and
  trace.moe were ~2s each. Setting Gemini's thinking level to "low" cut AI time to ~5–8s with the same
  answers. Screenshots are now shrunk to 1280px before upload, and the button shows a live seconds counter
  because the free tier occasionally spikes (one image search took 42s, the next two 7s and 6s).
- **Bug found while timing searches:** the AI romanized Solo Leveling as "Na Honjaman Lebel-eop",
  so the AniList check missed it. Each title is now searched by both its original and English name.
- **Radiant test (real user screenshot):** the app only found Radiant after being told the main
  character's name, then showed another series' cover, no real synopsis, and never said it was originally a
  French Manfra. Causes: the AniList check took the *first* search hit for "Radiant" (wrong series), and AniList
  has no entry for French comics at all. Fixes: results must match by name (scored on title, country and
  year), Manfra is checked on Wikipedia (with its official cover and intro), each result shows a synopsis
  from its source plus an "Originally a …" badge, and trace.moe now runs first so its guess helps the AI read
  the screenshot. After the fix, an anime still alone (no text) gave Radiant at 100%, with the Manfra source verified.
- **Do filters make it faster? (no):** the same manhua search, 3 runs each, took a median 7.8s with no
  filters and 17.1s with format + genre filters. The free tier's swings (6s to 48s for one search) are far
  bigger than any effect of the filters. Both found the right title every time; filters gave one focused
  match instead of a list with look-alikes. So they were kept for accuracy, not sold as a speed feature.
- **Do fewer candidates make it faster? (no):** 12 timed runs across a famous, a mid-known and an obscure
  title, allowing 3 vs 5 guesses. All 12 had the right title at #1, and the AI never used more than 2 slots
  even when allowed 5, so the cap makes no measurable difference (3.8s to 40.7s either way). The default
  is now 3 to cap the worst case. The lesson: AI time is the free tier's queue, not how much we ask for.
- **Bug found by the smoke test (Steam):** one run failed because Genshin Impact showed as "not verified"
  even though the AI was right. Steam's search was slow (7.5s per request); when it timed out, the error
  also discarded the valid Wikipedia match, so a slow Steam could unverify any game. Fixed: Steam failures
  fall back to Wikipedia's cover, Steam's limit dropped from 10s to 4s so it can't hold up searches, and
  Wikipedia lookups retry once. Rechecked with Steam still slow: Genshin and Persona 4 verified, the fake game rejected.
- **Adding Western comics (user request):** a test search for an Avengers comic came back as a *Game* at 40%,
  because the app had no format for Marvel or DC. Added a **Comic** format (American and European comics and
  graphic novels), checked on Wikipedia. Testing it found three more problems:
  - **Rate limit:** checking 16 comics at once got the app blocked by Wikipedia (HTTP 429). Its rules allow
    anonymous apps only 10 requests a minute (200 with contact details in the User-Agent). Fix: one request
    per lookup instead of 2–3, at most 3 at a time, caching, honouring Wikipedia's wait time, and a
    `CONTACT_URL` setting. Before: 16 titles took 18s and 5 lost their check, cover or synopsis. After: 8 titles (comics, Manfra, a game and a fake) took 2.5s, all correct.
  - **Missing covers:** Wikipedia's search API leaves out fair-use images by default, which is nearly every
    comic cover. Fixed by asking for them explicitly.
  - **Wrong comic, with a ✓:** the AI answered "Infinity" (Marvel, 2013) but the check accepted "The Infinity
    War" (1992) as close enough, so the card would have shown the wrong comic's cover. Short names now need a
    near-exact match, the best match wins instead of the first, and exact page names ("Infinity (comics)") are
    tried before search. Rechecked: Infinity, Civil War, Hellboy, Saga and Black Moon Chronicles all verify
    correctly; a fake comic is rejected. "The Black Moon Chronicles" also needed "The" ignored, since Wikipedia lists it without it.
  - Six comic smoke tests (Marvel, DC, Dark Horse, Image, European sci-fi, European fantasy) all pass.
- **Smoke test** (`npm run test:smoke`, 26 cases: one per format, format filter, "Not it", vague input,
  gibberish, prompt injection, lore connections, input validation): **20/20 passed** on Gemini
  Flash-Lite, 4–40s per search. A later run caught the Steam bug above (19/20); after the fix, both game cases pass.
- **User test 1 (a friend, niche web novels):** they searched for *Hell's Paradise* and *Coiling Dragon* six ways
  each: a companion character's description, the companion's ability, the companion's name, the main character's
  description, the MC's ability, and the MC's name. Hell's Paradise was found every time; Coiling Dragon only from the
  MC's name. Reproducing it showed the database checks were fine; the AI simply didn't know the series well:
  it named the wrong series for the companion and abilities, answered "Doehring Cowart" (the companion's name) with
  *The Legendary Moonlight Sculptor* at **95%**, and gave only **one** guess even when it was 40% sure.
- **What changed after it:**
  - **Character names are checked, not guessed.** The AI now reports any character names the user typed, and the
    server looks them up in AniList's character database. An exact match puts that series first (marked "AniList lists
    *X* as a character in this series"), and any other guess is marked down. Loose matches are rejected, because
    AniList's search for "Bebe" returns three unrelated characters.
  - **More guesses when unsure:** below 70% confidence the AI must give 3 different candidates, and it may not match
    on a character name it doesn't recognise.
  - **"Search deeper":** first tried a larger model (gemini-3.8-flash). It found Coiling Dragon from the companion's
    name at 100%, but took ~40s and its free quota ran out *for the day* after a few searches, so it couldn't serve
    real users. Then tested the default model with high thinking: it found Coiling Dragon in all 3 searches that still
    missed (90-95%, 12-21s) on the normal quota. That is now the "Search deeper" button under the results.
  - **Results:** the same six searches now include Coiling Dragon in 4 of 6 on a normal search (was 2 of 6), and the
    other 2 are found with "Search deeper". The full 26-case smoke test still passes (26/26).
- **Bug found while retesting (AniList rate limit):** six searches in a row showed real series as "not verified".
  AniList was in a reduced mode (30 requests a minute) and a rate-limit reply was silently treated as "not found".
  Fixed: AniList answers are cached, a short Retry-After is waited out, a long one pauses AniList calls, and a title
  that couldn't be checked now says "couldn't check right now" instead of looking fake. Also fixed: the AI once listed
  a 45% guess above a 92% one, so results are now sorted by confidence.
- **More sources for niche titles (follow-up to user test 1):**
  - **MangaUpdates** (free, no key) now checks manhua, manhwa, novels and manga that AniList lacks. Before:
    *Dragon Marked War God* showed "not verified". After: verified with cover and synopsis. A made-up web novel
    and *Supreme Magus* (an English-original web novel MangaUpdates doesn't list) are still correctly rejected.
  - **Second character lookup:** Jikan (MyAnimeList's characters) timed out on every request, so **Kitsu** is used.
    It knows *Bebe* (Coiling Dragon's companion mouse) and *Yao Lao* (Battle Through the Heavens). Testing caught
    two traps: AniList's only "Fang Yuan" is from *The Ravages of Time*, not *Reverend Insanity*, and "Bebe" is also
    a Madoka character's nickname. So a character match never pushes the AI's own guesses down, and a name several
    characters share can only raise a guess the AI already made.
  - **Comic Vine** (free key) is wired in for Western comics Wikipedia doesn't cover; without a key it is skipped.
  - Retest: 8 Coiling Dragon searches (the six above, plus the companion mouse and the ghost in the ring): every
    card verified, Coiling Dragon found in 6 of 8 on a normal search and the other 2 with "Search deeper".
    Smoke test 26/26.

## Known limitations

- Obscure Manfra, Western comics and web novels with no AniList entry *and* no English Wikipedia page still show as "not verified" even when real.
- Without `CONTACT_URL`, heavy use can hit Wikipedia's 10-requests-a-minute limit, and some comics, games and Manfra then show as "not verified" until it resets.
- Game covers come from Steam, so console- and mobile-only games (or any game while Steam is slow) show Wikipedia's image instead.
- The cache and rate limit are kept in memory, so they reset when the free server restarts. The rate limit
  goes by the visitor's address, which a determined visitor could fake.
- Free-tier Gemini response times vary a lot (usually 5–15s, occasionally 40s+). A paid model is far more consistent.
- AniList's search sometimes returns a related entry (e.g. an OVA instead of the TV series).
- Scene search (trace.moe) works for anime only. Manga and manhwa panels rely on the AI's vision.
- The AI's knowledge has a cutoff, so very recent releases may be missed.

## Credits

- [Claude API](https://platform.claude.com) by Anthropic or [Gemini API](https://ai.google.dev) by Google for candidate suggestions and image reading
- [AniList API](https://anilist.co), [MyAnimeList API](https://myanimelist.net/apiconfig/references/api/v2), [MangaUpdates API](https://api.mangaupdates.com),
  [Kitsu API](https://kitsu.docs.apiary.io), [Comic Vine API](https://comicvine.gamespot.com/api/), [VNDB API](https://vndb.org), Wikipedia and the Steam store search for
  verification, synopses and cover art (all art and text belong to their publishers and authors)
- [trace.moe](https://trace.moe) for anime scene search
- React, Vite, Express, Zod. Scaffolding assisted by Claude Code.
- Background art (`public/bg/`): *Zombie Loan* (Peach-Pit), *Closers* (Naddic Games),
  *Wonderful Everyday* (KeroQ), and a "Marty and Zane" fan illustration (artist unknown; will credit or remove on request).
- "Who's that…?" title characters (`public/x/`), cut out of their cover or page art with
  [rembg](https://github.com/danielgatis/rembg): Manga: Sinbad from *Magi* (Shinobu Ohtaka); Manhwa: *Yongbi the Invincible*
  (Moon Jung-hoo, Ryu Ki-woon); Manhua: *Song of the Sky Pacers* (Xia Da); Light Novel: *Behind the Battle of the
  Hero and the Demon King* manga cover; Web Novel: Fang Yuan from *Reverend Insanity* (Gu Zhen Ren); Comic: *Spider-Man*
  (John Romita Jr., Marvel); Donghua: X from *To Be Hero X* (Li Haoling, bilibili).
- All artwork belongs to its creators and is used here for a non-commercial prototype.

## License

MIT © 2026 HeroOfMyLife. The license covers this code only: covers, synopses and titles shown in the app
are fetched live from the sources above and belong to their owners.

## Team

Solo project by HeroOfMyLife: idea, design, all code (frontend, server, verification pipeline), testing and
deployment, built with Claude Code as a coding assistant.
