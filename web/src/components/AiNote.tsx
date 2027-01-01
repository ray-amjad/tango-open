import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { usePopupExit } from "../motion";

/** Quick notes, numbered for the keyboard. Each writes a plain sentence, so the sentence-mining skill's
 *  instructions mode reads the field as if it had been typed. */
const GROUPS = [
  { name: "Audio", items: ["Sentence audio is bad", "Audio too slow", "Wrong audio", "Explanation audio missing"] },
  { name: "Card", items: ["Wrong reading / pitch", "Explanation too hard", "Find a better sentence", "Add a picture", "I already know this"] },
];
const QUICK = GROUPS.flatMap((g) => g.items);

const has = (text: string, item: string) => text.includes(`${item}.`);

function toggle(text: string, item: string) {
  const s = `${item}.`;
  if (has(text, item)) return text.replace(s, "").replace(/ {2,}/g, " ").trim();
  return text.trim() ? `${text.trim()} ${s}` : s;
}

const keyboard = () => matchMedia("(hover: hover) and (pointer: fine)").matches;

type Recognition = { lang: string; interimResults: boolean; onresult: (e: { results: { 0: { transcript: string } }[] }) => void; onend: () => void; start(): void; stop(): void };
const Speech = (window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition }).SpeechRecognition ??
  (window as unknown as { webkitSpeechRecognition?: new () => Recognition }).webkitSpeechRecognition;

export const Spark = () => (
  <svg className="spark" viewBox="0 0 16 16" aria-hidden>
    <path d="M8 0l1.6 4.8L14.4 6.4 9.6 8 8 12.8 6.4 8 1.6 6.4 6.4 4.8zM13 10l.8 2.2 2.2.8-2.2.8L13 16l-.8-2.2L10 13l2.2-.8z" />
  </svg>
);

/** The note-for-the-AI sheet (a bottom sheet on phones, a command bar with a keyboard). It edits the whole
 *  ai_instructions field, so a pending note is kept and added to. */
export function AiNote(props: {
  word: string;
  initial: string;
  /** Save and fail the card in one go: only offered on the back. */
  canFail: boolean;
  save: (text: string, fail: boolean) => Promise<string | null>;
  close: () => void;
}) {
  const popup = usePopupExit<HTMLDivElement>();
  const [text, setText] = useState(props.initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [listening, setListening] = useState<Recognition | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);

  async function submit(fail: boolean) {
    if (saving) return;
    setSaving(true);
    listening?.stop();
    const err = await props.save(text.trim(), fail && props.canFail);
    setSaving(false);
    if (err) setError(err);
  }

  // Layout effect: the keys must be live, and see the latest text, as soon as the sheet is on screen.
  useLayoutEffect(() => {
    // On a phone, focusing would raise the keyboard over the chips; with a keyboard, digits toggle until you type.
    const f = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const inText = e.target === ta.current;
      if (e.key === "Escape") {
        e.preventDefault();
        props.close();
      } else if (e.key === "Enter") {
        e.preventDefault();
        void submit(e.shiftKey);
      } else if (!inText && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const item = QUICK[Number(e.key) - 1];
        if (item) setText((t) => toggle(t, item));
      } else if (!inText && e.key.length === 1) {
        // Typing jumps into the text box, after the quick notes and a space.
        // Set synchronously, so the keys that follow land in the focused box.
        const el = ta.current;
        if (!el) return;
        e.preventDefault();
        const v = (text && !/\s$/.test(text) ? `${text} ` : text) + e.key;
        el.value = v;
        el.focus();
        el.setSelectionRange(v.length, v.length);
        setText(v);
      }
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  });

  useEffect(() => () => listening?.stop(), [listening]);

  function dictate() {
    if (listening) return listening.stop();
    if (!Speech) return;
    const r = new Speech();
    r.lang = "en-US";
    r.interimResults = false;
    r.onresult = (e) => setText((t) => [t.trim(), e.results[0][0].transcript.trim()].filter(Boolean).join(" "));
    r.onend = () => setListening(null);
    r.start();
    setListening(r);
  }

  let n = 0;
  return (
    <div className="ai-layer" onClick={(e) => e.target === e.currentTarget && props.close()}>
      <div ref={popup} className="ai-note" data-no-drag={text === props.initial ? undefined : ""} role="dialog" aria-label="Note for the AI">
        <div className="grab" />
        <div className="ai-head">
          <Spark />
          Note for the AI <span className="w">{props.word}</span>
        </div>
        <p className="ai-sub">The card leaves review until the AI fixes it and clears the note</p>
        <textarea
          ref={ta}
          className="ai-text"
          rows={2}
          placeholder="What's wrong with this card?"
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <div className="ai-groups">
          {GROUPS.map((g) => (
            <div key={g.name} className="ai-group">
              <div className="ai-grp">{g.name}</div>
              {g.items.map((item) => {
                const k = ++n;
                return (
                  <button key={item} type="button" className={`ai-chip${has(text, item) ? " on" : ""}`} aria-pressed={has(text, item)} onClick={() => setText((t) => toggle(t, item))}>
                    <kbd className="k" aria-hidden>
                      {k}
                    </kbd>
                    {item}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {error && <p className="ai-error">{error}</p>}
        <div className="sheet-foot ai-actions">
          {Speech && !keyboard() && (
            <button type="button" className={`btn icon ai-mic${listening ? " on" : ""}`} onClick={dictate} aria-label={listening ? "Stop dictation" : "Dictate"}>
              <svg viewBox="0 0 16 16" aria-hidden>
                <path d="M8 10a3 3 0 0 0 3-3V3a3 3 0 1 0-6 0v4a3 3 0 0 0 3 3zm5-3h-1.5a3.5 3.5 0 0 1-7 0H3a5 5 0 0 0 4.25 4.94V14H5v1.5h6V14H8.75v-2.06A5 5 0 0 0 13 7z" />
              </svg>
            </button>
          )}
          <span className="ai-keys">
            <span>
              <kbd className="k">↩</kbd>save
            </span>
            {props.canFail && (
              <span>
                <kbd className="k">⇧↩</kbd>save + fail
              </span>
            )}
            <span>
              <kbd className="k">1–9</kbd>toggle
            </span>
            <span>
              <kbd className="k">esc</kbd>close
            </span>
          </span>
          <span className="grow" />
          <button type="button" className="btn ghost ai-cancel" onClick={props.close}>
            Cancel
          </button>
          <button type="button" className="btn primary ai-save" disabled={saving} onClick={() => void submit(false)}>
            {saving ? "Saving…" : "Save note"}
          </button>
        </div>
      </div>
    </div>
  );
}
