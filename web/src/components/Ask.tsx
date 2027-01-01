import { useLayoutEffect, useRef, useState } from "preact/hooks";

type Question = { title: string; text?: string; yes: string; danger?: boolean };
type Pending = Question & { resolve: (yes: boolean) => void; origin: HTMLElement | null };

let pending: Pending | null = null;
let entry = false;
let closing: { done: Pending; yes: boolean } | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

/** Only one question is live. A replacement cancels the previous question. */
export function ask(question: Question): Promise<boolean> {
  pending?.resolve(false);
  if (closing) { closing.done.resolve(closing.yes); closing = null; }
  const origin = pending?.origin ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  if (!entry || !history.state?.tangoAsk) {
    history.pushState({ ...(history.state ?? {}), tangoAsk: true }, "", location.href);
    entry = true;
  }
  return new Promise((resolve) => {
    pending = { ...question, resolve, origin };
    changed();
  });
}

function finish(yes: boolean, back = false) {
  const done = pending;
  if (!done) return;
  pending = null;
  changed();
  if (done.origin?.isConnected) done.origin.focus();
  if (back) entry = false;
  else if (entry && history.state?.tangoAsk) {
    entry = false;
    closing = { done, yes };
    history.back();
    return;
  }
  entry = false;
  done.resolve(yes);
}

export function AskBox() {
  const [question, setQuestion] = useState<Pending | null>(pending);
  const box = useRef<HTMLDivElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const update = () => setQuestion(pending);
    listeners.add(update);
    update();
    const key = (e: KeyboardEvent) => {
      if (!pending) return;
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (document.activeElement === confirm.current) finish(true);
        else if (document.activeElement === cancel.current) finish(false);
      } else if (e.key === "Tab") {
        const first = pending.danger ? cancel.current : confirm.current;
        const last = pending.danger ? confirm.current : cancel.current;
        e.preventDefault();
        if (!box.current?.contains(document.activeElement)) (e.shiftKey ? last : first)?.focus();
        else (document.activeElement === first ? last : first)?.focus();
      }
    };
    const back = () => {
      if (closing) {
        const { done, yes } = closing;
        closing = null;
        done.resolve(yes);
      } else { entry = false; finish(false, true); }
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("popstate", back);
    return () => {
      listeners.delete(update);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("popstate", back);
    };
  }, []);

  useLayoutEffect(() => {
    if (question) (question.danger ? cancel : confirm).current?.focus();
  }, [question]);

  if (!question) return null;
  return (
    <div className="sheet-layer ask-layer" onClick={(e) => e.target === e.currentTarget && finish(false)}>
      <div ref={box} className="sheet ask-box" role="alertdialog" aria-modal="true" aria-labelledby="ask-title" aria-describedby={question.text ? "ask-text" : undefined}>
        <div className="grab" />
        <h2 id="ask-title">{question.title}</h2>
        {question.text && <p id="ask-text">{question.text}</p>}
        <div className="ask-actions">
          <button ref={confirm} className={`btn ${question.danger ? "danger" : "primary"}`} onClick={() => finish(true)}>{question.yes}</button>
          <button ref={cancel} className="btn" onClick={() => finish(false)}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
