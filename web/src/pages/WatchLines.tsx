// Watch player: the transcript reader's parts:
// a line's words with furigana / romaji and its English, the word card, the Explain sheet (with Ask), line search,
// the reader settings and the bottom line bar. The player itself (Watch.tsx) owns the video, the state and the data.
import { useEffect, useRef, useState } from "preact/hooks";
import type { AiResult, LineCue, LineExplain, LineToken, MineStatus, WordExplain } from "@/lib/contract";
import { api } from "../api";
import { PlayMotion } from "../components/PlayMotion";
import { SearchField } from "../components/SearchField";
import { SheetHead } from "../components/SheetHead";
import { WordHead } from "../components/WordHead";
import { useHeartMotion, usePopupExit } from "../motion";
import { clock, markWords, SPEEDS } from "../watch";
import { highlight, isWord, rubyParts, searchCues, tokenRomaji, type Furigana, type LineSettings, type TapMode } from "../lines";

// ---------- icons (stroke, as in the prototype) ----------

const Ico = ({ d, children }: { d?: string; children?: preact.ComponentChildren }) => (
  <svg className="lico" viewBox="0 0 24 24" aria-hidden>
    {d && <path d={d} />}
    {children}
  </svg>
);
export const SearchIco = () => (
  <Ico d="M20 20l-4.5-4.5">
    <circle cx="11" cy="11" r="6" />
  </Ico>
);
export const SlidersIco = () => (
  <Ico d="M4 7h10M18 7h2M4 17h4M12 17h8">
    <circle cx="16" cy="7" r="2" />
    <circle cx="10" cy="17" r="2" />
  </Ico>
);
export const ExplainIco = () => (
  <Ico d="M20 20l-5.5-5.5M10 7v6M7 10h6">
    <circle cx="10" cy="10" r="6" />
  </Ico>
);
export const PrevIco = () => <Ico d="M6 5v14M19 12H9M13 8l-4 4 4 4" />;
export const NextIco = () => <Ico d="M18 5v14M5 12h10M11 8l4 4-4 4" />;
const SpeakIco = () => <Ico d="M4 10v4h4l5 4V6L8 10zM16 9a4 4 0 010 6M18.5 6.5a8 8 0 010 11" />;
const LinePlayIco = () => <Ico d="M8 5v14l11-7z" />;
const HeartIco = () => <Ico d="M12 20s-7-4.4-7-10a4 4 0 017-2.6A4 4 0 0119 10c0 5.6-7 10-7 10z" />;
const SendIco = () => <Ico d="M12 19V5M6 11l6-6 6 6" />;
const EnIco = () => (
  <svg className="lico" viewBox="0 0 24 24" aria-hidden>
    <text x="12" y="15.2" text-anchor="middle" font-size="7.5" font-weight="700" font-family="Inter, system-ui, sans-serif" fill="currentColor" stroke="none">
      EN
    </text>
    <rect x="3" y="5" width="18" height="14" rx="3" />
  </svg>
);

/** Escape closes the topmost card or sheet (each one registers while it is open). */
function useEscape(onClose: () => void) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
}

// ---------- a line's words ----------

/** Whether a token is (a form of) one of the video's card words, shown bold amber like the old transcript. */
const isCardWord = (t: LineToken, words: string[]) => words.some((w) => w && (t.surface === w || t.base === w || (w.length > 1 && t.surface.includes(w))));

/** The Japanese of a line: its words (tappable, furigana, romaji) when the routine has written them, else the plain
 *  text with the card words bold as before. `data-k` marks a word the line's tap handler opens a card for. */
export function LineJapanese({ cue, words, open, romaji, mark }: { cue: LineCue; words: string[]; open: number | null; romaji: boolean; mark?: { k: number; status: MineStatus } | null }) {
  if (!cue.tokens) return <span className="ja">{markWords(cue.text, words).map(([s, w], k) => (w ? <b key={k}>{s}</b> : s))}</span>;
  return (
    <span className="ja" lang="ja">
      {cue.tokens.map((t, k) => {
        const word = isWord(t.surface);
        const marked = mark?.k === k;
        const cls = `w${word ? " tap" : ""}${t.new ? " new" : ""}${isCardWord(t, words) ? " cw" : ""}${open === k ? " open" : ""}${marked ? ` mine-mark ${mark.status}` : ""}`;
        const rm = romaji && word ? tokenRomaji(t) : "";
        return (
          <span key={k} className={cls} data-k={word ? k : undefined}>
            <span className="wj">
              {rubyParts(t.surface, t.reading).map((p, j) =>
                p.rt ? (
                  <span key={j} className="rb">
                    {p.text}
                    <span className="rt" aria-hidden>
                      {p.rt}
                    </span>
                  </span>
                ) : (
                  p.text
                ),
              )}
              {marked && <span className="mine-symbol" aria-hidden="true">{mark.status === "pending" ? <HeartIco /> : mark.status === "fulfilled" ? "✓" : <span className="have-it">have it</span>}</span>}
            </span>
            {rm && <span className="wr">{rm}</span>}
            {marked && <span className="vh">{mark.status === "pending" ? "Card requested" : mark.status === "fulfilled" ? "Card made" : "You have this card"}</span>}
          </span>
        );
      })}
    </span>
  );
}

/** The English under a line: always (English on), or peeked by a tap. A line without English yet says so quietly. */
export function LineEnglish({ cue, show, peek }: { cue: LineCue; show: boolean; peek: boolean }) {
  if (!show && !peek) return null;
  return <span className={`en${peek && !show ? " peek" : ""}${cue.en ? "" : " none"}`}>{cue.en ?? "No English yet"}</span>;
}

// ---------- word card ----------

const speak = (text: string) => {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP";
    u.rate = 0.9;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch {
    /* no speech synthesis */
  }
};

/** An answer that did not come: plain words and a button that asks again. */
export const AiError = ({ text, again }: { text: string; again: () => void }) => (
  <div className="ai-error" role="alert">
    <p className="error">{text}</p>
    <button type="button" className="btn sm" onClick={again}>
      Try again
    </button>
  </div>
);

export type WordSave = { state: "can" | "saved" | "card" | "taken" | "replace" | "have"; label: string };

/** The card for one word of a line: reading, romaji, its meaning in this line (Claude, cached per word per line),
 *  hear it, play the line, and Save (a ★ request on the line with this word). */
export function WordCard(p: { videoId: string; cue: LineCue; k: number; save: WordSave; onSave: (word: string) => void; onRemove: () => void; onPlayLine: () => void; onClose: () => void }) {
  const t = p.cue.tokens![p.k];
  const popup = usePopupExit<HTMLDivElement>();
  const heart = useHeartMotion(p.save.state === "saved" || p.save.state === "card" || p.save.state === "have");
  useEscape(p.onClose);
  const [r, setR] = useState<AiResult<WordExplain> | null>(null);
  const [tries, setTries] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setR(null);
    setError(null);
    void api<AiResult<WordExplain>>(`/api/videos/${p.videoId}/lines/${p.cue.i}/word`, { json: { word: t.surface, ...(t.base ? { base: t.base } : {}) } })
      .catch(() => null)
      .then((res) => {
        if (!live) return;
        if (res?.ok) setR(res.body);
        else setError(res?.body.error ?? "Couldn't look it up; check the connection");
      });
    return () => void (live = false);
  }, [p.videoId, p.cue.i, t.surface, t.base, tries]);
  const reading = t.reading ?? r?.result.reading ?? "";
  const rm = tokenRomaji(t) || (r?.result.reading ? tokenRomaji({ surface: t.surface, reading: r.result.reading }) : "");
  const base = r?.result.base && r.result.base !== t.surface ? r.result.base : t.base;
  return (
    <div className="wcard-layer" onClick={(e) => e.target === e.currentTarget && p.onClose()}>
      <div ref={popup} className="wordcard" role="dialog" aria-label={`Word: ${t.surface}`} data-testid="word-card">
        <WordHead reading={reading !== t.surface ? reading : ""} word={t.surface} onClose={p.onClose} />
        {rm && <div className="rm">{rm}</div>}
        <div className="gl">
          {r ? (
            <>
              <b data-testid="word-meaning">{r.result.meaning}</b>
              {base && (
                <span className="base" lang="ja">
                  {" "}
                  · {base}
                </span>
              )}
              {r.result.note && <p>{r.result.note}</p>}
            </>
          ) : error ? (
            <AiError text={error} again={() => setTries((n) => n + 1)} />
          ) : (
            <span className="muted">Looking it up…</span>
          )}
          {p.cue.en && <p className="inline">In this line: “{p.cue.en}”</p>}
        </div>
        <div className="acts">
          <button onClick={() => speak(t.base && !t.reading ? t.base : (t.reading ?? t.surface))} aria-label="Hear it">
            <SpeakIco />
          </button>
          <button onClick={p.onPlayLine} aria-label="Play this line">
            <LinePlayIco />
          </button>
          <button ref={heart}
            className={`heart${["saved", "card", "have"].includes(p.save.state) ? " on" : ""}${["card", "have"].includes(p.save.state) ? " madeh" : ""}`}
            onClick={() => p.save.state === "saved" ? p.onRemove() : (p.save.state === "can" || p.save.state === "replace") && p.onSave(t.base ?? t.surface)}
            aria-label={p.save.label}
            title={p.save.label}
            disabled={!["can", "saved", "replace"].includes(p.save.state)}
            data-testid="word-save"
          >
            <HeartIco />
          </button>
        </div>
        <p className="mine-say" role="status">{p.save.label}</p>
      </div>
    </div>
  );
}

// ---------- Explain (+ Ask) ----------

type Asked = { q: string; a: string | null; error?: string };

/** The current line explained: its English, then Claude's translation, key vocabulary and a note (cached per line);
 *  Ask takes a free question (not cached). */
function VocabHeart({ save, word, onWord }: { save: WordSave; word: string; onWord: (word: string) => void }) {
  const on = ["saved", "card", "have"].includes(save.state);
  const ref = useHeartMotion(on);
  // Taking a heart back is on the word card, so the label here does not offer it.
  const label = save.state === "saved" ? `Hearted: ${word}` : save.label;
  return <button ref={ref} className={`liconbtn heart${on ? " on" : ""}`} onClick={() => (save.state === "can" || save.state === "replace") && onWord(word)} disabled={save.state !== "can" && save.state !== "replace"} aria-label={label} title={label}><HeartIco /></button>;
}

export function ExplainSheet({ videoId, cue, onClose, saveFor, onWord }: { videoId: string; cue: LineCue; onClose: () => void; saveFor: (word: string) => WordSave; onWord: (word: string) => void }) {
  const popup = usePopupExit<HTMLDivElement>();
  const [r, setR] = useState<AiResult<LineExplain> | null>(null);
  const [tries, setTries] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked[]>([]);
  const [q, setQ] = useState("");
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useEscape(onClose);
  useEffect(() => setAsked([]), [videoId, cue.i]); // another line; a second try keeps what they asked
  useEffect(() => {
    let live = true;
    setR(null);
    setError(null);
    void api<AiResult<LineExplain>>(`/api/videos/${videoId}/lines/${cue.i}/explain`, { json: {} })
      .catch(() => null)
      .then((res) => {
        if (!live) return;
        if (res?.ok) setR(res.body);
        else setError(res?.body.error ?? "Couldn't explain it; check the connection");
      });
    return () => void (live = false);
  }, [videoId, cue.i, tries]);
  const ask = async (e: Event) => {
    e.preventDefault();
    const question = q.trim();
    if (!question) return;
    setQ("");
    const n = asked.length;
    setAsked((a) => [...a, { q: question, a: null }]);
    const res = await api<{ answer: string }>(`/api/videos/${videoId}/lines/${cue.i}/ask`, { json: { question } }).catch(() => null);
    setAsked((a) => a.map((x, i) => (i === n ? (res?.ok ? { ...x, a: res.body.answer } : { ...x, error: res?.body.error ?? "Couldn't ask; try again" }) : x)));
    requestAnimationFrame(() => bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: "smooth" }));
  };
  const translation = r?.result.translation ?? cue.en;
  return (
    <div className="sheet-layer" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={popup} className="sheet lsheet" data-no-drag={q || asked.length ? "" : undefined} role="dialog" aria-label="Explanation" data-testid="explain-sheet">
        <div className="grab" />
        <SheetHead title="Explanation" onClose={onClose} />
        <div className="lsb" ref={bodyRef}>
          <div className="quote" lang="ja">
            {cue.text}
            <span className="qt">{clock(cue.start)}</span>
          </div>
          <h3>Translation</h3>
          <p data-testid="explain-translation">{translation ?? (error ? "" : "…")}</p>
          {error && <AiError text={error} again={() => setTries((n) => n + 1)} />}
          {!r && !error && <p className="muted">Explaining…</p>}
          {r && r.result.vocab.length > 0 && (
            <>
              <h3>Key vocabulary</h3>
              {r.result.vocab.map((v, i) => {
                const save = saveFor(v.word);
                return (
                <div key={`${v.word}-${i}`} className="vocab" data-testid="explain-vocab">
                  <div>
                    <b lang="ja">{v.word}</b>{" "}
                    <span className="muted" lang="ja">
                      {v.reading}
                    </span>{" "}
                    — {v.meaning}
                  </div>
                  <VocabHeart save={save} word={v.word} onWord={onWord} />
                </div>
                );
              })}
            </>
          )}
          {r?.result.note && (
            <>
              <h3>Note</h3>
              <p>{r.result.note}</p>
            </>
          )}
          {asked.map((x, i) => (
            <div key={i}>
              <div className="bubble me">{x.q}</div>
              <div className="bubble" data-testid="ask-answer">
                {x.a ?? (x.error ? <span className="error">{x.error}</span> : <span className="muted">Thinking…</span>)}
              </div>
            </div>
          ))}
        </div>
        <form className="ask" onSubmit={(e) => void ask(e)}>
          <input value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Ask a question about this line…" aria-label="Ask a question about this line" autoComplete="off" />
          <button aria-label="Send" disabled={!q.trim()}>
            <SendIco />
          </button>
        </form>
      </div>
    </div>
  );
}

// ---------- search ----------

const Marked = ({ text, q }: { text: string; q: string }) => (
  <>
    {highlight(text, q).map(([s, m], i) => (m ? <mark key={i}>{s}</mark> : s))}
  </>
);

export function SearchSheet({ cues, onPick, onClose }: { cues: LineCue[]; onPick: (c: LineCue) => void; onClose: () => void }) {
  const popup = usePopupExit<HTMLDivElement>();
  const [q, setQ] = useState("");
  useEscape(onClose);
  const hits = searchCues(cues, q);
  return (
    <div className="sheet-layer" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={popup} className="sheet lsheet lsearch" role="dialog" aria-label="Find a line" data-testid="search-sheet">
        <div className="grab" />
        <SheetHead title="Find a line" onClose={onClose} />
        <SearchField autoFocus autoComplete="off" value={q} onInput={setQ} placeholder="Search Japanese or English" />
        <div className="lsb">
          {q.trim() && !hits.length && <p className="empty">No line has “{q.trim()}”.</p>}
          {hits.map(({ cue }) => (
            <button key={cue.i} className="hit" onClick={() => onPick(cue)} data-testid="search-hit">
              <span className="tm">{clock(cue.start)}</span>
              <span className="hx">
                <span className="j" lang="ja">
                  <Marked text={cue.text} q={q} />
                </span>
                {cue.en && (
                  <span className="e">
                    <Marked text={cue.en} q={q} />
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------- settings ----------

const Switch = ({ on, set, label }: { on: boolean; set: (v: boolean) => void; label: string }) => (
  <button className={`sw${on ? " on" : ""}`} role="switch" aria-checked={on} aria-label={label} onClick={() => set(!on)} />
);
function Seg<T extends string>({ value, options, set, label }: { value: T; options: [T, string][]; set: (v: T) => void; label: string }) {
  return (
    <div className="lseg" role="radiogroup" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v} role="radio" aria-checked={value === v} className={value === v ? "on" : undefined} onClick={() => set(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

export function SettingsSheet({ s, set, speed, setSpeed, hasNew, onClose }: { s: LineSettings; set: (p: Partial<LineSettings>) => void; speed: number; setSpeed: (n: number) => void; hasNew: boolean; onClose: () => void }) {
  const popup = usePopupExit<HTMLDivElement>();
  useEscape(onClose);
  return (
    <div className="sheet-layer" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={popup} className="sheet lsheet" role="dialog" aria-label="Transcript settings" data-testid="settings-sheet">
        <div className="grab" />
        <SheetHead title="Settings" onClose={onClose} />
        <div className="lsb">
          <div className="grp">Display</div>
          <div className="set">
            <div>
              English under each line<small>Off: tap a line to peek its English</small>
            </div>
            <Switch on={s.english} set={(v) => set({ english: v })} label="English under each line" />
          </div>
          <div className="set">
            <div>Tap a line when English is off</div>
            <Seg<TapMode>
              value={s.tap}
              set={(v) => set({ tap: v })}
              label="Tap a line when English is off"
              options={[
                ["both", "Peek + jump"],
                ["peek", "Peek only"],
              ]}
            />
          </div>
          <div className="set">
            <div>
              Hide Japanese<small>English only: check you understood</small>
            </div>
            <Switch on={s.hideJapanese} set={(v) => set({ hideJapanese: v })} label="Hide Japanese" />
          </div>
          <div className="set">
            <div>
              Furigana
              {!hasNew && s.furigana === "new" && <small>This video's words aren't marked new or known yet</small>}
            </div>
            <Seg<Furigana>
              value={s.furigana}
              set={(v) => set({ furigana: v })}
              label="Furigana"
              options={[
                ["all", "All"],
                ["new", "New words"],
                ["off", "Off"],
              ]}
            />
          </div>
          <div className="set">
            <div>Romaji under words</div>
            <Switch on={s.romaji} set={(v) => set({ romaji: v })} label="Romaji under words" />
          </div>
          <div className="grp">Playback</div>
          <div className="set">
            <div>Pause after each line</div>
            <Switch on={s.pauseAfterLine} set={(v) => set({ pauseAfterLine: v })} label="Pause after each line" />
          </div>
          <div className="set col">
            <div>Speed</div>
            <SpeedChips speed={speed} set={setSpeed} />
          </div>
        </div>
      </div>
    </div>
  );
}

export const SpeedChips = ({ speed, set }: { speed: number; set: (n: number) => void }) => (
  <div className="lchips" role="radiogroup" aria-label="Speed">
    {SPEEDS.map((v) => (
      <button key={v} role="radio" aria-checked={speed === v} className={speed === v ? "on" : undefined} onClick={() => set(v)}>
        {v}×
      </button>
    ))}
  </div>
);

// ---------- the line bar ----------

/** Under the transcript: English, Explain, previous line / play / next line, find, settings. Icons only on a phone (the
 *  labels show from 1000px, styles.css), so the play button sits in the middle with three tools either side. Speed is the
 *  pill in the player's button row (and in Settings). */
export function LineBar(p: {
  english: boolean;
  toggleEnglish: () => void;
  playing: boolean;
  togglePlay: () => void;
  prev: () => void;
  next: () => void;
  explain: () => void;
  search: () => void;
  settings: () => void;
}) {
  return (
    <div className="wlbar" data-testid="line-bar">
      <button className={`ltool${p.english ? " on" : ""}`} onClick={p.toggleEnglish} aria-pressed={p.english} aria-label="English under each line" title="English">
        <EnIco />
        <span>English</span>
      </button>
      <button className="ltool" onClick={p.explain} aria-label="Explain this line" title="Explain">
        <ExplainIco />
        <span>Explain</span>
      </button>
      <span className="lmid">
        <button className="liconbtn accent" onClick={p.prev} aria-label="Previous line" title="Previous line">
          <PrevIco />
        </button>
        <button className="lplay" onClick={p.togglePlay} aria-label={p.playing ? "Pause video" : "Play video"}>
          <PlayMotion playing={p.playing} />
        </button>
        <button className="liconbtn accent" onClick={p.next} aria-label="Next line" title="Next line">
          <NextIco />
        </button>
      </span>
      <button className="ltool" onClick={p.search} aria-label="Find a line" title="Find">
        <SearchIco />
        <span>Find</span>
      </button>
      <button className="ltool" onClick={p.settings} aria-label="Transcript settings" title="Settings">
        <SlidersIco />
        <span>Settings</span>
      </button>
    </div>
  );
}
