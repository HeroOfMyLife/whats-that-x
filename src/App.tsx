import { useEffect, useState } from 'react'

const GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Isekai', 'Cultivation', 'Romance', 'Slice of Life', 'Sci-Fi', 'Mecha', 'Horror', 'Mystery', 'Psychological', 'Sports', 'Supernatural', 'Historical', 'Martial Arts', 'Music', 'School']
const FORMATS = ['Anime', 'Donghua', 'Aeni', 'Manga', 'Manhua', 'Manhwa', 'Manfra', 'Comic', 'Light Novel', 'Web Novel', 'Game', 'Visual Novel']
// "Who's that Pokémon?"-style title: a character appears as a silhouette, then is revealed with its format.
// Cut-outs live in public/x/ (made from art-src/ with rembg; see README).
const WHO = [
  { label: 'Manga', img: '/x/manga.webp' },
  { label: 'Manhwa', img: '/x/manhwa.webp' },
  { label: 'Manhua', img: '/x/manhua.webp' },
  { label: 'Donghua', img: '/x/donghua.webp' },
  { label: 'Light Novel', img: '/x/lightnovel.webp' },
  { label: 'Web Novel', img: '/x/webnovel.webp' },
  { label: 'Comic', img: '/x/comic.webp' },
]
const SILHOUETTE_MS = 2200
const REVEAL_MS = 2600

const EXAMPLES = [
  'Guy gets hit by a truck and reborn as a slime, then builds a monster nation',
  'Korean webtoon where a weak hunter gets a game-like system and levels up alone in dungeons',
  'Chinese animation, a cultivator boy with a tiny ring that holds an old master\'s soul',
  'Kids in an orphanage that seems perfect, but they find out they are being raised as food',
  'Game where students fight in a TV world at midnight, and there was an anime of it too',
  'Open-world gacha game with elemental powers, a floating fairy companion and a lost twin',
]

interface Verified {
  source: 'AniList' | 'MyAnimeList' | 'MangaUpdates' | 'Comic Vine' | 'Wikipedia' | 'VNDB'
  url: string
  title: string
  image: string | null
  imageFallback?: string | null
  year: number | null
  summary?: string | null
  links?: { label: string; url: string }[]
}
interface Connection { title: string; format: string; relation: string; note: string; verified: Verified | null }
interface Candidate {
  title: string
  original_title: string
  format: string
  year: number
  confidence: number
  summary: string
  why: string
  mismatches: string
  connections: Connection[]
  lore_tip: string
  verified: Verified | null
  checkBusy?: boolean // the database was rate-limited, so it is unknown, not fake
}
interface Scene { anilistId: number; title: string; episode: number | null; at: number; similarity: number; preview: string }
interface Result { scene: Scene | null; followUp: string | null; candidates: Candidate[]; aiError?: string; provider?: 'claude' | 'gemini' | 'backup' }

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

export default function App() {
  const [description, setDescription] = useState('')
  const [formats, setFormats] = useState<string[]>([])
  const [genres, setGenres] = useState<string[]>([])
  const [image, setImage] = useState<string | null>(null) // data URL
  const [exclude, setExclude] = useState<string[]>([])
  const [answer, setAnswer] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deepDone, setDeepDone] = useState(false) // the last results came from "Search deeper"

  async function identify(opts: { desc?: string; excl?: string[]; deep?: boolean } = {}) {
    const desc = opts.desc ?? description
    const excl = opts.excl ?? exclude
    if (!desc.trim() && !image) return
    setLoading(true); setError(null)
    try {
      const res = await fetch('/api/identify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: desc, formats, genres, exclude: excl, image, deep: opts.deep === true }),
      })
      const json = await res.json().catch(() => ({ error: "The What's That X server is not running. Start it with npm run dev." }))
      if (!res.ok || json.error) throw new Error(json.error ?? `Error ${res.status}`)
      setResult(json)
      setDeepDone(opts.deep === true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  function readImage(file: File | undefined | null) {
    if (!file || !file.type.startsWith('image/')) return
    if (file.size > 20_000_000) { setError('Image must be under 20 MB.'); return }
    setError(null)
    shrinkImage(file).then(setImage).catch(() => setError('Could not read that image. Try a PNG or JPEG.'))
  }

  function notIt(c: Candidate) {
    const excl = [...exclude, c.title]
    setExclude(excl)
    identify({ excl })
  }

  function answerFollowUp(e: React.FormEvent) {
    e.preventDefault()
    if (!answer.trim() || !result?.followUp) return
    const desc = `${description}\nQ: ${result.followUp}\nA: ${answer.trim()}`
    setDescription(desc); setAnswer('')
    identify({ desc })
  }

  function reset() {
    setDescription(''); setImage(null); setExclude([]); setResult(null); setError(null)
  }

  return (
    <>
    {/* Decorative character art down both sides (wide screens only; see .side in index.css) */}
    <div className="side left" aria-hidden="true" />
    <div className="side right" aria-hidden="true" />
    <div className="page" onPaste={(e) => readImage(e.clipboardData.files[0])}>
      <header className="hero">
        <Logo />
        <WhosThat />
        <p>Can't remember the name of that anime, manhwa, novel or game? Describe what you remember, or paste a screenshot.
          You'll also see how it connects across anime, comics, novels and games.</p>
      </header>

      <form className="ask" onSubmit={(e) => { e.preventDefault(); setExclude([]); identify({ excl: [] }) }}>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g. A boy with a scar who can turn into a titan... or a scene, a character, the art style, roughly when you saw it"
          rows={4}
        />

        <div className="row">
          <label
            className={image ? 'drop has' : 'drop'}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); readImage(e.dataTransfer.files[0]) }}
          >
            {image ? <img src={image} alt="Your screenshot" /> : <span>📷 Drop, paste or pick a screenshot (optional)</span>}
            <input type="file" accept="image/*" hidden onChange={(e) => readImage(e.target.files?.[0])} />
          </label>
          {image && <button type="button" className="link" onClick={() => setImage(null)}>Remove image</button>}
        </div>

        <div className="chips">
          {FORMATS.map((f) => (
            <button
              type="button" key={f}
              className={formats.includes(f) ? 'chip on' : 'chip'}
              onClick={() => setFormats((cur) => cur.includes(f) ? cur.filter((x) => x !== f) : [...cur, f])}
            >{f}</button>
          ))}
          <span className="hint">{formats.length ? 'Only searching selected formats' : 'Searching all formats'}</span>
        </div>

        <details className="genres" open={genres.length > 0}>
          <summary>Genre (optional){genres.length > 0 && `: ${genres.join(', ')}`}</summary>
          <div className="chips">
            {GENRES.map((g) => (
              <button
                type="button" key={g}
                className={genres.includes(g) ? 'chip on' : 'chip'}
                onClick={() => setGenres((cur) => cur.includes(g) ? cur.filter((x) => x !== g) : [...cur, g])}
              >{g}</button>
            ))}
          </div>
        </details>

        <div className="actions">
          <button className="primary" disabled={loading || (!description.trim() && !image)}>
            {loading ? <Elapsed /> : 'Find it'}
          </button>
          {(result || description) && <button type="button" className="link" onClick={reset}>Start over</button>}
        </div>
      </form>

      {!result && !loading && (
        <div className="examples">
          <span>Try:</span>
          {EXAMPLES.map((ex) => <button key={ex} className="link" onClick={() => setDescription(ex)}>"{ex}"</button>)}
        </div>
      )}

      {error && <p className="error">{error}</p>}

      {result && (
        <section className="results">
          {result.scene && (
            <div className="scene">
              <img src={result.scene.preview} alt="Matching frame" />
              <div>
                <div className="label">Exact scene match · {result.scene.similarity}% similar</div>
                <h3>{result.scene.title}</h3>
                <p>{result.scene.episode != null && <>Episode {result.scene.episode} · </>}at {fmtTime(result.scene.at)}</p>
                <a href={`https://anilist.co/anime/${result.scene.anilistId}`} target="_blank" rel="noreferrer">View on AniList »</a>
              </div>
            </div>
          )}

          {result.aiError && (
            <p className="ai-note">The scene match above came from trace.moe. AI suggestions are unavailable right now: {result.aiError}</p>
          )}

          {result.followUp && (
            <form className="followup" onSubmit={answerFollowUp}>
              <label>🤔 {result.followUp}</label>
              <div className="row">
                <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" />
                <button className="primary" disabled={loading}>Refine</button>
              </div>
            </form>
          )}

          {result.candidates.length === 0 && !result.aiError && <p className="muted">No confident matches. Add more details and try again.</p>}

          {result.candidates.map((c) => {
            const v = c.verified
            // An adaptation's original work, e.g. the Radiant anime -> "Originally a Manfra"
            const source = c.connections.find((x) => x.relation === 'Adapted from')
            return (
              <article key={c.title} className="cand">
                <Cover v={v} format={c.format} alt={`Cover: ${c.title}`} />
                <div className="cand-body">
                  <div className="cand-head">
                    <h3>{c.title}</h3>
                    <span className="fmt">{c.format}{c.year ? ` · ${c.year}` : ''}</span>
                    {source && <span className="fmt origin" title={source.title}>Originally a {source.format}</span>}
                  </div>
                  {c.original_title && c.original_title !== c.title && <div className="muted small">{c.original_title}</div>}
                  <div className="meter" title={`${c.confidence}% match`}>
                    <div style={{ width: `${c.confidence}%` }} className={c.confidence >= 70 ? 'hi' : c.confidence >= 40 ? 'mid' : 'lo'} />
                    <span>{c.confidence}% match</span>
                  </div>
                  {(v?.summary || c.summary) && (
                    <p className="summary">
                      {v?.summary || c.summary}
                      {v?.summary && <span className="muted small"> — {v.source}</span>}
                    </p>
                  )}
                  <p><b>Why it fits:</b> {c.why}</p>
                  {c.mismatches && <p className="mismatch">Doesn't fit: {c.mismatches}</p>}
                  {c.connections.length > 0 && (
                    <div className="connections">
                      <div className="conn-label">Connected works</div>
                      {c.connections.map((x) => (
                        <a key={x.title + x.format} className={x.verified ? 'conn' : 'conn unv'}
                           href={x.verified?.url} target="_blank" rel="noreferrer"
                           title={x.verified ? `Verified on ${x.verified.source}` : 'Not verified, double-check'}>
                          <Cover v={x.verified} format={x.format} alt="" small />
                          <span>
                            <b>{x.relation}</b> · {x.format}<br />
                            {x.title}{!x.verified && ' (?)'}
                            <small>{x.note}</small>
                          </span>
                        </a>
                      ))}
                    </div>
                  )}
                  {c.lore_tip && <p className="lore">📜 {c.lore_tip}</p>}
                  <div className="cand-actions">
                    {v
                      ? <><span className="verified">✓ Verified on {v.source}</span>
                          <a className="btn" href={v.url} target="_blank" rel="noreferrer">That's it!</a>
                          {v.links?.map((l) => (
                            <a key={l.label} className="also" href={l.url} target="_blank" rel="noreferrer">{l.label} ↗</a>
                          ))}</>
                      : c.checkBusy
                        ? <span className="unverified">Couldn't check this title right now (the database is busy). Try again in a minute.</span>
                        : <span className="unverified">Couldn't verify this title. Double-check it.</span>}
                    <button className="link" onClick={() => notIt(c)} disabled={loading}>Not it, try again</button>
                  </div>
                </div>
              </article>
            )
          })}
          {exclude.length > 0 && <p className="muted small">Ruled out: {exclude.join(', ')}</p>}
          {result.provider === 'backup' && (
            <p className="muted small">The main AI is busy, so a backup AI answered. If none of these fit, try again in a few minutes.</p>
          )}
          {result.provider === 'gemini' && !deepDone && (
            <div className="deeper">
              <span><b>None of these?</b> The AI can think it through more carefully. It finds more niche titles (side characters, abilities, older web novels), but takes about 20 seconds.</span>
              <button className="btn" onClick={() => identify({ deep: true })} disabled={loading}>Search deeper</button>
            </div>
          )}
        </section>
      )}

      <footer>
        Suggestions by AI · verified against <a href="https://anilist.co" target="_blank" rel="noreferrer">AniList</a>,{' '}
        <a href="https://vndb.org" target="_blank" rel="noreferrer">VNDB</a>, MyAnimeList, MangaUpdates, Kitsu, Wikipedia and Steam ·
        scene search by <a href="https://trace.moe" target="_blank" rel="noreferrer">trace.moe</a>
      </footer>
    </div>
    </>
  )
}

// Your logo goes in public/logo.png; until then nothing is shown.
function Logo() {
  const [ok, setOk] = useState(true)
  return ok ? <img className="logo" src="/logo.png" alt="What's That X logo" onError={() => setOk(false)} /> : null
}

// The "X" cycles through every format the app covers.
function WhosThat() {
  const [i, setI] = useState(0)
  const [revealed, setRevealed] = useState(false)

  // Preload every character so the reveal never shows a half-loaded image
  useEffect(() => { WHO.forEach((w) => { new Image().src = w.img }) }, [])

  // silhouette -> reveal -> next character
  useEffect(() => {
    const t = setTimeout(() => {
      if (revealed) { setRevealed(false); setI((n) => (n + 1) % WHO.length) } else setRevealed(true)
    }, revealed ? REVEAL_MS : SILHOUETTE_MS)
    return () => clearTimeout(t)
  }, [i, revealed])

  const w = WHO[i]
  return (
    <div className="who">
      <button
        type="button" className={revealed ? 'who-char revealed' : 'who-char'} key={i}
        onClick={() => setRevealed(true)} title={revealed ? w.label : 'Who is it? Click to reveal'}
      >
        <img src={w.img} alt={revealed ? `A ${w.label} character` : 'A mystery character silhouette'} />
      </button>
      <h1>What's that <span className="x" key={`${i}-${revealed}`}>{revealed ? w.label : '???'}</span>?</h1>
    </div>
  )
}

function Cover({ v, format, alt, small }: { v: Verified | null; format: string; alt: string; small?: boolean }) {
  const [src, setSrc] = useState(v?.image ?? null)
  useEffect(() => setSrc(v?.image ?? null), [v])
  if (!src) return <div className={small ? 'nocover sm' : 'nocover'}>{format}</div>
  return (
    <img className={small ? 'sm' : undefined} src={src} alt={alt}
         onError={() => setSrc(v?.imageFallback && src !== v.imageFallback ? v.imageFallback : null)} />
  )
}

// Big screenshots are slow to upload and slow for the AI to read. Scale to at most
// 1280px on the long side and re-encode as JPEG: plenty for recognising a scene.
const MAX_SIDE = 1280
async function shrinkImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  return canvas.toDataURL('image/jpeg', 0.85)
}

// "Thinking… 12s": free-tier AI can occasionally take much longer; a ticking counter shows it's still working.
function Elapsed() {
  const [s, setS] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setS((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  return <>Thinking… {s > 0 && `${s}s`}{s >= 20 && ' (the free AI is slow right now)'}</>
}
