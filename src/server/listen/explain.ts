import { z } from "zod";
import type { ExplainResponse, Explanation } from "@/lib/listen";
import { env } from "../env";
import { HttpError } from "../errors";
import { AI_TIMEOUT_MS, anthropicText, askTwice, firstJsonObject, isWorkersAiModel, roomFor, UNAVAILABLE } from "../ai";
import { abDb, aiGatewayId, explanationModel } from "./env";

// Word explanations, ported from the earlier audiobook app's src/server/explanations.ts: same prompt, schema and cache. The
// model is EXPLANATION_MODEL (src/server/ai.ts): Claude Haiku 5.5 through AI Gateway with the learner's stored Anthropic key by
// default, or a Workers AI `@cf/…` model (Gemma 4 before) through the same gateway. The cache is the
// explanation_cache table, keyed by model + context. The model is in the key, so the switch to Haiku misses
// every Gemma answer cached before it: each word is paid for once more, on its first look-up with Haiku (accepted,
// The learner asked for the switch). Rows Tango writes carry a `workers-ai:` or `anthropic:` provider_version; anything else
// is a row imported from the earlier audiobook app, which is still found by word + sentence (see `cached`).

export const PROMPT_VERSION = "prompt-v1";
export const SYSTEM_PROMPT = "You are a concise Japanese dictionary. Return only one compact JSON object with exactly these string fields: wordForm, reading, dictionaryForm, definitionEn, explanationJa, contextEn. Copy wordForm exactly. Use kana for reading. definitionEn at most 8 words; explanationJa at most 40 Japanese characters; contextEn one short sentence. No markdown.";

export const explanationSchema = z.object({
  wordForm: z.string().min(1),
  reading: z.string().min(1),
  dictionaryForm: z.string().min(1),
  definitionEn: z.string().min(1),
  explanationJa: z.string().min(1),
  contextEn: z.string().min(1),
}) satisfies z.ZodType<Explanation>;

export interface ExplanationContext {
  word: string;
  previous: string;
  sentence: string;
  next: string;
}

const prefix = (value: string, length: number) => (value.length <= length ? value : `${value.slice(0, length)}…`);
const suffix = (value: string, length: number) => (value.length <= length ? value : `…${value.slice(-length)}`);

function aroundWord(value: string, word: string, length: number) {
  if (value.length <= length) return value;
  const index = value.indexOf(word);
  if (index < 0) return prefix(value, length);
  const start = Math.max(0, index - Math.floor((length - word.length) / 2));
  const end = Math.min(value.length, start + length);
  return `${start > 0 ? "…" : ""}${value.slice(start, end)}${end < value.length ? "…" : ""}`;
}

export function explanationPrompt(input: ExplanationContext) {
  return `Expression: ${JSON.stringify(input.word)}
Previous: ${JSON.stringify(suffix(input.previous, 100))}
Sentence: ${JSON.stringify(aroundWord(input.sentence, input.word, 180))}
Next: ${JSON.stringify(prefix(input.next, 100))}`;
}

/** The model's message content → a validated Explanation (tolerates code fences or prose around the JSON). */
export function parseExplanation(content: string): Explanation {
  return explanationSchema.parse(firstJsonObject(content));
}

const TIMEOUT_MS = AI_TIMEOUT_MS;

export const explainInputSchema = z.object({
  word: z.string().min(1).max(100),
  previous: z.string().max(2000).default(""),
  sentence: z.string().min(1).max(4000),
  next: z.string().max(2000).default(""),
  refresh: z.boolean().default(false),
});

const providerVersion = (model: string) => `${isWorkersAiModel(model) ? "workers-ai" : "anthropic"}:${model}:${PROMPT_VERSION}`;

/** Hex sha256 of the model and context, in this key order (the earlier audiobook app's explanation_cache key). */
export async function explanationCacheKey(model: string, c: ExplanationContext): Promise<string> {
  const json = JSON.stringify({ model, word: c.word, previous: c.previous, sentence: c.sentence, next: c.next });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const safeJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/** Provider versions Tango writes itself (providerVersion). Only rows with neither prefix were imported from the old app. */
const TANGO_PROVIDERS = ["workers-ai:%", "anthropic:%"] as const;

/** The exact key, else an explanation imported from the old app for the same word in the same sentence. Tango's own
 *  rows are left out of that fallback: they are keyed by their full context (previous/next lines too), so matching
 *  them on word + sentence alone would hand one context's answer to another. */
async function cached(key: string, c: ExplanationContext): Promise<{ explanation: Explanation; model: string } | null> {
  const a = abDb();
  const row =
    (await a.prepare("SELECT result_json, model FROM explanation_cache WHERE cache_key = ?").bind(key).first<{ result_json: string; model: string }>()) ??
    (await a
      .prepare(
        `SELECT result_json, model FROM explanation_cache WHERE word = ? AND sentence = ? AND provider_version NOT LIKE ? AND provider_version NOT LIKE ?
        ORDER BY updated_at DESC LIMIT 1`,
      )
      .bind(c.word, c.sentence, ...TANGO_PROVIDERS)
      .first<{ result_json: string; model: string }>());
  if (!row) return null;
  const parsed = explanationSchema.safeParse(safeJson(row.result_json));
  return parsed.success ? { explanation: parsed.data, model: row.model } : null;
}

const RESPONSE_FORMAT = { type: "json_schema", json_schema: { name: "explanation", schema: z.toJSONSchema(explanationSchema), strict: true } };

type AiRun = (model: string, inputs: Record<string, unknown>, options: Record<string, unknown>) => Promise<unknown>;

/** One model round trip → a validated Explanation; 503 without the AI binding, 504 on timeout, 502 on a bad answer. */
export async function callModel(model: string, c: ExplanationContext, { refresh = false, again = false } = {}): Promise<Explanation> {
  if (!isWorkersAiModel(model)) {
    const text = await anthropicText({ model, system: SYSTEM_PROMPT, messages: [{ role: "user", content: explanationPrompt(c) }], maxTokens: roomFor(1500, again), skipCache: refresh || again });
    try {
      return parseExplanation(text);
    } catch (e) {
      throw new HttpError(502, `Unusable explanation from ${model}: ${e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : e instanceof Error ? e.message : String(e)}`);
    }
  }
  const ai = (env() as unknown as { AI?: { run: AiRun } }).AI;
  if (!ai?.run) throw new HttpError(503, "The Workers AI binding (AI) is not available on this Worker; check `ai` in wrangler.jsonc");
  let out: unknown;
  try {
    out = await ai.run(
      model,
      {
        messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: explanationPrompt(c) }],
        response_format: RESPONSE_FORMAT,
        max_tokens: roomFor(400, again),
        temperature: 0.2,
        // Qwen 3.x and Gemma 4 think by default; a dictionary lookup doesn't need it, and Gemma 4 spends the whole token budget thinking.
        ...(/qwen3|gemma-4/i.test(model) ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      },
      { gateway: { id: aiGatewayId(), skipCache: refresh || again }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new HttpError(504, `The explanation model did not answer within ${TIMEOUT_MS / 1000} s`);
    if (UNAVAILABLE.test(msg)) throw new HttpError(503, `Workers AI is unavailable (${msg}). In local dev the AI binding runs on Cloudflare: run \`wrangler login\` first. Cached explanations still work.`);
    throw new HttpError(502, `Workers AI ${model} failed: ${msg}`);
  }
  try {
    const o = out as { choices?: { message?: { content?: string | null } }[]; response?: unknown };
    const content = o?.choices?.[0]?.message?.content ?? o?.response;
    if (content && typeof content === "object") return explanationSchema.parse(content);
    if (!content) throw new Error("The model returned no content");
    return parseExplanation(String(content));
  } catch (e) {
    throw new HttpError(502, `Unusable explanation from ${model}: ${e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : e instanceof Error ? e.message : String(e)}`);
  }
}

/** Cache hit unless refresh; otherwise ask the model and store the answer. */
export async function explain(input: ExplanationContext & { refresh?: boolean }): Promise<ExplainResponse> {
  const started = performance.now();
  const model = explanationModel();
  const context = { word: input.word, previous: input.previous, sentence: input.sentence, next: input.next };
  const key = await explanationCacheKey(model, context);
  const hit = input.refresh ? null : await cached(key, context);
  if (hit) return { ...hit, cached: true, durationMs: Math.round(performance.now() - started) };
  const explanation = await askTwice("Couldn't get the meaning just now.", (again) => callModel(model, context, { refresh: input.refresh, again }));
  await abDb()
    .prepare(
      `INSERT INTO explanation_cache (cache_key, model, provider_version, word, sentence, result_json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (cache_key) DO UPDATE SET result_json = excluded.result_json, updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(key, model, providerVersion(model), context.word, context.sentence, JSON.stringify(explanation))
    .run();
  return { explanation, cached: false, durationMs: Math.round(performance.now() - started), model };
}
