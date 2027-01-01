import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { BackIcon } from "../components/Icons";
import { ask } from "../components/Ask";
import { Nav } from "../components/Nav";
import { Skeleton } from "../components/Skeleton";
import { Pitch } from "../components/Pitch";
import { formOf, noteChanges, type NoteForm } from "../noteForm";
import { navigate } from "../router";
import type { NoteView, Settings } from "../types";

type Card = { queue: string; deckId: string; lapses: number; reps: number; stability: number | null; difficulty: number | null };

export function Note({ id, settings }: { id: string; settings: Settings }) {
  return (
    <>
      <Nav on="browse" testDb={settings.testDb} />
      <main className="page note-page">
        <NoteEditor key={id} id={id} />
      </main>
    </>
  );
}

function NoteEditor({ id }: { id: string }) {
  const [note, setNote] = useState<NoteView | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [form, setForm] = useState<NoteForm | null>(null);
  /** The form as loaded or last saved: a save sends only what changed since. */
  const [base, setBase] = useState<NoteForm | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    api<{ note: NoteView; card: Card }>(`/api/notes/${id}`)
      .then((r) => {
        if (!r.ok) return setMsg(r.body.error ?? "Could not load the note");
        const { note, card } = r.body;
        setNote(note);
        setCard(card);
        setForm(formOf(note));
        setBase(formOf(note));
      })
      .catch(() => setMsg("Offline"));
  }, [id]);

  if (msg && !form) return <p className="error">{msg}</p>;
  if (!form || !base || !note) return <Skeleton variant="rows" count={4} />;

  const set = (k: keyof NoteForm) => (e: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => setForm({ ...form, [k]: e.currentTarget.value });

  /** Saves the changed fields. Like MCP update_note, the server clears a note for the AI (releasing the held card)
   *  when a shown field changes; a tags or source-only save keeps it. The held line follows the saved note. */
  async function save() {
    const saving = form!;
    const changes = noteChanges(base!, saving);
    if (!Object.keys(changes).length) return setMsg("Nothing changed");
    const res = await api<{ note: NoteView }>(`/api/notes/${id}`, { method: "PATCH", json: { version: note!.version, ...changes } }).catch(() => null);
    if (!res) return setMsg("Offline · not saved");
    if (!res.ok) return setMsg(res.body.error ?? "Save failed");
    const released = !!note!.aiInstructions && !res.body.note.aiInstructions;
    setNote(res.body.note);
    setBase(saving);
    setMsg(released ? "Saved · released to review" : "Saved");
  }

  /** Clears the note for the AI without changing anything else, which returns the card to review. */
  async function clearAiNote() {
    const res = await api<{ note: NoteView }>(`/api/notes/${id}`, { method: "PATCH", json: { version: note!.version, ai_instructions: "" } }).catch(() => null);
    if (!res) return setMsg("Offline · not saved");
    if (!res.ok) return setMsg(res.body.error ?? "Save failed");
    setNote(res.body.note);
    setMsg("Released to review");
  }

  async function remove() {
    if (!await ask({ title: "Delete this note?", text: "Its card is suspended and hidden; history is kept.", yes: "Delete", danger: true })) return;
    const res = await api(`/api/notes/${id}`, { method: "DELETE" }).catch(() => null);
    if (res?.ok) navigate("/browse");
  }

  const back = () => (history.length > 1 ? history.back() : navigate("/browse"));

  return (
    <div className="note-editor">
      <button type="button" className="back" onClick={back}>
        <BackIcon />
        <span className="t">Back</span>
      </button>
      <h1 className="jp">{note.wordForm}</h1>
      {card && (
        <p className="meta-line">
          {card.queue} · {card.reps} reps · {card.lapses} lapses
          {card.stability != null && ` · S ${card.stability.toFixed(1)}d · D ${card.difficulty?.toFixed(2)}`}
        </p>
      )}
      {note.aiInstructions && (
        <p className="held">
          <span>Held out of review until the AI fixes it: {note.aiInstructions}</span>{" "}
          <button className="btn sm ai" onClick={clearAiNote}>Release</button>
        </p>
      )}
      {note.pitch && <Pitch pitch={note.pitch} />}
      <label className="label" htmlFor="f-word_form">Word</label>
      <input className="input" id="f-word_form" value={form.word_form} onInput={set("word_form")} />
      <label className="label" htmlFor="f-reading">Reading</label>
      <input className="input" id="f-reading" value={form.reading} onInput={set("reading")} />
      <label className="label" htmlFor="f-pitch">Pitch accent downsteps (0 = heiban; comma-separated; blank = none)</label>
      <input className="input" id="f-pitch" value={form.pitch} onInput={set("pitch")} />
      <label className="label" htmlFor="f-sentence">Sentence (HTML)</label>
      <textarea className="input" id="f-sentence" value={form.sentence} onInput={set("sentence")} />
      <label className="label" htmlFor="f-explanation">Explanation (HTML)</label>
      <textarea className="input tall" id="f-explanation" value={form.explanation} onInput={set("explanation")} />
      <label className="label" htmlFor="f-english">English (HTML)</label>
      <textarea className="input ui" id="f-english" value={form.english} onInput={set("english")} />
      <label className="label" htmlFor="f-source_url">Source URL</label>
      <input className="input" id="f-source_url" value={form.source_url} onInput={set("source_url")} />
      <label className="label" htmlFor="f-tags">Tags (space-separated)</label>
      <input className="input" id="f-tags" value={form.tags} onInput={set("tags")} />
      <div className="actions form-actions">
        <button className="btn primary" onClick={save}>Save</button>
        <span className="grow" />
        <button className="btn danger" onClick={remove}>Delete</button>
      </div>
      {msg && <p className={msg.startsWith("Saved") || msg === "Released to review" || msg === "Nothing changed" ? "ok" : "error"}>{msg}</p>}
    </div>
  );
}
