// 見る AI, live in the Worker: a line's Explain (translation, key vocabulary, a note), a word's card (its meaning in this
// line) and Ask (a free question about the line). Claude (WATCH_AI_MODEL, Haiku 5.5) through AI Gateway with the learner's
// stored key (src/server/ai.ts). Explain and word cards are cached in D1 (ai_cache), keyed by model + prompt version +
// the exact text sent, so each line and each word in a line is paid once; Ask is not cached.
import { eq } from "drizzle-orm";
import { z } from "zod";
import { aiCache } from "@/db/schema";
import type { AiResult, LineExplain, Transcript, WordExplain } from "@/lib/contract";
import { anthropicText, askTwice, firstJsonObject, roomFor, sha256Hex, watchAiModel } from "./ai";
import type { Db } from "./env";
import { HttpError } from "./errors";
import { videoRow } from "./watch";
import { cuesWithLines } from "./watchLines";

export const WATCH_PROMPT_VERSION = "watch-v1";

export const LINE_SYSTEM =
  "You are a concise Japanese tutor for an intermediate learner watching a Japanese video. You get the Line (with the lines before and after for context, and an English draft when there is one). " +
  "Return only one compact JSON object, no markdown: " +
  '{"translation": string, "vocab": [{"word": string, "reading": string, "meaning": string}], "note": string}. ' +
  "translation: natural English for the whole Line, in the speaker's register (keep the draft when it is right). " +
  "vocab: the 3 to 6 words or expressions in the Line most worth learning, as they appear in the Line; reading in hiragana; meaning in English as used here, at most 12 words. " +
  "note: one or two short English sentences on grammar, nuance, register or slang in the Line; empty string when nothing stands out.";

export const WORD_SYSTEM =
  "You are a concise Japanese dictionary for a learner. You get a Word as it appears in a Line of a Japanese video, with the Line and its neighbours. " +
  'Return only one compact JSON object, no markdown: {"word": string, "reading": string, "base": string, "meaning": string, "note": string}. ' +
  "word: copy the Word exactly. reading: its reading in hiragana. base: its dictionary form. meaning: what it means in this Line, in English, at most 10 words. " +
  "note: at most one short English sentence (nuance, conjugation, or how it is used here); empty string when not needed.";

export const ASK_SYSTEM =
  "You are a friendly, concise Japanese tutor. The learner is watching a Japanese video and asks about one Line (given with its neighbours and an English version). " +
  "Answer in English, in at most 120 words, plainly; quote Japanese from the Line where it helps. No markdown headings.";

export const lineExplainSchema = z.object({
  translation: z.string().min(1),
  vocab: z.array(z.object({ word: z.string().min(1), reading: z.string().default(""), meaning: z.string().min(1) })).max(10).default([]),
  note: z.string().default(""),
}) satisfies z.ZodType<LineExplain>;

export const wordExplainSchema = z.object({
  word: z.string().min(1),
  reading: z.string().default(""),
  base: z.string().default(""),
  meaning: z.string().min(1),
  note: z.string().default(""),
}) satisfies z.ZodType<WordExplain>;

export const WordBody = z.object({ word: z.string().trim().min(1).max(60), base: z.string().trim().max(60).optional(), refresh: z.boolean().default(false) });
export const ExplainBody = z.object({ refresh: z.boolean().default(false) });
export const AskBody = z.object({ question: z.string().trim().min(1).max(1000) });

/** The line and its neighbours (and stored English), or a 400 for a cue the video does not have. */
async function lineContext(d: Db, ref: string, cue: number) {
  const v = await videoRow(d, ref);
  const cues = (JSON.parse(v.transcriptJson) as Transcript).cues;
  if (!Number.isInteger(cue) || !cues[cue]) throw new HttpError(400, `No transcript line ${cue}`);
  const lines = await cuesWithLines(d, v.id, cues.slice(Math.max(0, cue - 1), cue + 2));
  const at = (i: number) => lines.find((l) => l.i === i);
  return { videoId: v.id, previous: at(cue - 1)?.text ?? "", line: at(cue)!.text, next: at(cue + 1)?.text ?? "", en: at(cue)!.en ?? "" };
}

const contextPrompt = (c: { previous: string; line: string; next: string; en: string }) =>
  `Previous: ${JSON.stringify(c.previous)}\nLine: ${JSON.stringify(c.line)}\nNext: ${JSON.stringify(c.next)}${c.en ? `\nEnglish draft: ${JSON.stringify(c.en)}` : ""}`;

/** Room for an answer, its thinking included: Haiku 5.5 thinks before it answers, and that counts too (30 Dec 2026: 291
 *  of the 300 tokens a word had). Only what is written is paid for. */
const ROOM = { line: 2500, word: 1500, ask: 1500 } as const;

/** A cached answer, else the model's (validated, then stored: a cut-off or broken one never is). */
async function cachedOrAsk<T>(d: Db, kind: string, keyParts: Record<string, unknown>, schema: z.ZodType<T>, sorry: string, ask: (model: string, skipCache: boolean, again: boolean) => Promise<string>, refresh: boolean): Promise<AiResult<T>> {
  const model = watchAiModel();
  const key = await sha256Hex({ kind, model, v: WATCH_PROMPT_VERSION, ...keyParts });
  if (!refresh) {
    const row = await d.query.aiCache.findFirst({ where: eq(aiCache.key, key) });
    const hit = row ? schema.safeParse(JSON.parse(row.resultJson)) : null;
    if (row && hit?.success) return { result: hit.data, cached: true, model: row.model };
  }
  const result = await askTwice(sorry, async (again) => {
    const text = await ask(model, refresh || again, again);
    try {
      return schema.parse(firstJsonObject(text));
    } catch (e) {
      throw new HttpError(502, `Unusable answer from ${model}: ${e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : e instanceof Error ? e.message : String(e)}`);
    }
  });
  await d
    .insert(aiCache)
    .values({ key, kind, model, resultJson: JSON.stringify(result), createdAt: Date.now() })
    .onConflictDoUpdate({ target: aiCache.key, set: { resultJson: JSON.stringify(result), model, createdAt: Date.now() } });
  return { result, cached: false, model };
}

/** The Explain sheet for one line. */
export async function explainLine(d: Db, ref: string, cue: number, o: { refresh?: boolean } = {}): Promise<AiResult<LineExplain>> {
  const c = await lineContext(d, ref, cue);
  const user = contextPrompt(c);
  return cachedOrAsk(d, "line", { user }, lineExplainSchema, "Couldn't explain this line just now.", (model, skipCache, again) => anthropicText({ model, system: LINE_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: roomFor(ROOM.line, again), skipCache }), !!o.refresh);
}

/** The word card's meaning of one word in one line. */
export async function explainWord(d: Db, ref: string, cue: number, w: { word: string; base?: string; refresh?: boolean }): Promise<AiResult<WordExplain>> {
  const c = await lineContext(d, ref, cue);
  if (!c.line.replace(/\s+/g, "").includes(w.word.replace(/\s+/g, ""))) throw new HttpError(400, `Line ${cue} has no ${JSON.stringify(w.word)}`);
  const user = `Word: ${JSON.stringify(w.word)}${w.base && w.base !== w.word ? `\nDictionary form: ${JSON.stringify(w.base)}` : ""}\n${contextPrompt(c)}`;
  return cachedOrAsk(d, "word", { user }, wordExplainSchema, "Couldn't get the meaning just now.", (model, skipCache, again) => anthropicText({ model, system: WORD_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: roomFor(ROOM.word, again), skipCache }), !!w.refresh);
}

/** Ask: a free question about one line. Not cached. */
export async function askLine(d: Db, ref: string, cue: number, question: string): Promise<{ answer: string; model: string }> {
  const c = await lineContext(d, ref, cue);
  const model = watchAiModel();
  const answer = await askTwice("Couldn't answer just now. Try again in a moment.", (again) =>
    anthropicText({ model, system: ASK_SYSTEM, messages: [{ role: "user", content: `${contextPrompt(c)}\n\nQuestion: ${question}` }], maxTokens: roomFor(ROOM.ask, again), skipCache: again }),
  );
  return { answer, model };
}
