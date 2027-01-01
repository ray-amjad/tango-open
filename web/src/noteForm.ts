import type { NoteView } from "./types";

/** The note editor's form: every field as the text in its input. */
export type NoteForm = { word_form: string; reading: string; sentence: string; explanation: string; english: string; source_url: string; tags: string; pitch: string };

export const formOf = (note: NoteView): NoteForm => ({
  word_form: note.wordForm,
  reading: note.reading,
  sentence: note.sentenceHtml,
  explanation: note.explanationHtml,
  english: note.englishHtml,
  source_url: note.sourceUrl ?? "",
  tags: note.tags.join(" "),
  pitch: note.pitch?.accents.join(",") ?? "",
});

const accents = (s: string) => (s.trim() ? s.trim().split(/[,\s]+/).map(Number) : null);
const tags = (s: string) => s.split(/\s+/).filter(Boolean);

/** The PATCH body for what changed since `base` (the form as loaded or last saved). Only changed fields are sent,
 *  because the server releases a card held for the AI when a shown field is passed: a tags or source-only save must
 *  not pass the sentence along with it. The pitch goes along with a word or reading change, so the accents in the
 *  form apply to the new reading (instead of a fresh lookup), as before. */
export function noteChanges(base: NoteForm, form: NoteForm) {
  const out: Record<string, unknown> = {};
  for (const k of ["word_form", "reading", "sentence", "explanation", "english", "source_url"] as const) if (form[k] !== base[k]) out[k] = form[k];
  if (tags(form.tags).join(" ") !== tags(base.tags).join(" ")) out.tags = tags(form.tags);
  const p = accents(form.pitch);
  if (JSON.stringify(p) !== JSON.stringify(accents(base.pitch)) || "word_form" in out || "reading" in out) out.pitch_accents = p;
  return out;
}

type Api = (path: string, init?: { method?: string; json?: unknown }) => Promise<{ status: number; ok: boolean; body: { error?: string } & Record<string, unknown> }>;
/** What putting a note back did: `released` when its card is no longer held (ai_instructions is now empty); `kept`
 *  when the note for the AI had changed since the save, so it was left as it is. */
export type Restored = { released: boolean; kept: boolean };

/** Undo of a save + Fail: puts the note's ai_instructions back to `before`, but only while it still holds `wrote`
 *  (what the save stored). If the AI or the editor changed it since, the newer value wins and is kept. The check is a
 *  read, then a PATCH locked to the note version that read saw, so a write in between makes the PATCH 409 and the
 *  check runs again. The version from the save itself cannot be used: the Fail can tag the note as a leech and its
 *  undo takes the tag off, and both bump the note version. Resolves to what happened, or an error message. */
export async function restoreAiNote(api: Api, noteId: string, wrote: string, before: string): Promise<Restored | string> {
  for (let tries = 0; tries < 3; tries++) {
    const got = await api(`/api/notes/${noteId}`).catch(() => null);
    if (!got) return "Offline";
    if (!got.ok) return got.body.error ?? "Could not read the note";
    const raw = got.body.raw as { aiInstructions: string; version: number };
    if (raw.aiInstructions !== wrote) return { released: !raw.aiInstructions, kept: true };
    const res = await api(`/api/notes/${noteId}`, { method: "PATCH", json: { ai_instructions: before, version: raw.version } }).catch(() => null);
    if (!res) return "Offline";
    if (res.ok) return { released: !before, kept: false };
    if (res.status !== 409) return res.body.error ?? "Save failed";
  }
  return "The note keeps changing";
}
