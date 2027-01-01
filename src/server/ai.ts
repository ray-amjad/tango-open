// The one place model names and the AI path live. Every model call goes through Cloudflare AI Gateway (`AI_GATEWAY_ID`)
// on the Worker's `AI` binding, never to a provider directly:
//   - Anthropic (Claude) models: env.AI.gateway(id).run({provider: "anthropic", endpoint: "v1/messages"}). The gateway holds
//     The learner's Anthropic key as a BYOK provider key (alias `default`, not the gateway's default config), and the request
//     picks it with the `cf-aig-byok-alias` header. No API key is in this code, wrangler.jsonc or the tests.
//   - Workers AI models (`@cf/…`): env.AI.run(model, …, {gateway}) (聴く's original path; src/server/listen/explain.ts).
import { env } from "./env";
import { HttpError } from "./errors";

export const MODELS = {
  /** Claude Haiku 5.5: Watch line/word explain + Ask, and 聴く word explanations (default). */
  haiku: "claude-haiku-5-5",
  /** Workers AI Gemma 4: 聴く's earlier default, still selectable with EXPLANATION_MODEL. */
  gemma: "@cf/google/gemma-4-26b-a4b-it",
} as const;

/** The AI Gateway BYOK alias header (developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/,
 *  "cf-aig-byok-alias"), and the alias of the learner's stored Anthropic key. */
export const BYOK_ALIAS_HEADER = "cf-aig-byok-alias";
export const DEFAULT_BYOK_ALIAS = "default";
export const ANTHROPIC_VERSION = "2023-06-01";

const vars = () => env() as unknown as Record<string, string | undefined>;
export const aiGatewayId = (): string => vars().AI_GATEWAY_ID?.trim() || "default";
export const byokAlias = (): string => vars().AI_GATEWAY_BYOK_ALIAS?.trim() || DEFAULT_BYOK_ALIAS;
/** Watch's model (WATCH_AI_MODEL), Claude Haiku 5.5 by default. */
export const watchAiModel = (): string => vars().WATCH_AI_MODEL?.trim() || MODELS.haiku;
/** 聴く's word-explanation model (EXPLANATION_MODEL): Claude Haiku 5.5 by default; a `@cf/…` name runs on Workers AI. */
export const explanationModel = (): string => vars().EXPLANATION_MODEL?.trim() || MODELS.haiku;
export const isWorkersAiModel = (model: string) => model.startsWith("@cf/");

export const AI_TIMEOUT_MS = 30_000;

/** Unreachable binding (no `wrangler login` in local dev, AI not enabled on the account) rather than a model error. */
export const UNAVAILABLE = /not logged in|login|authenticat|unauthori[sz]ed|remote proxy|binding|CLOUDFLARE_API_TOKEN/i;

type Message = { role: "user" | "assistant"; content: string };
type GatewayRun = (data: { provider: string; endpoint: string; headers: Record<string, string>; query: unknown }, options?: { signal?: AbortSignal }) => Promise<Response>;

/** One Anthropic Messages call through AI Gateway with the stored BYOK key → the text of the answer. 503 without the
 *  binding (or in local dev without `wrangler login`), 504 on timeout, 502 on a provider error, an empty answer or one
 *  cut off at max_tokens. */
export async function anthropicText(o: { model: string; system: string; messages: Message[]; maxTokens: number; skipCache?: boolean }): Promise<string> {
  const ai = (env() as unknown as { AI?: { gateway?: (id: string) => { run: GatewayRun } } }).AI;
  if (!ai?.gateway) throw new HttpError(503, "The AI binding (AI) is not available on this Worker; check `ai` in wrangler.jsonc");
  let res: Response;
  try {
    res = await ai.gateway(aiGatewayId()).run(
      {
        provider: "anthropic",
        endpoint: "v1/messages",
        headers: {
          "content-type": "application/json",
          "anthropic-version": ANTHROPIC_VERSION,
          [BYOK_ALIAS_HEADER]: byokAlias(),
          ...(o.skipCache ? { "cf-aig-skip-cache": "true" } : {}),
        },
        // No `temperature`: Claude Haiku 5.5 rejects it with a 400 ("`temperature` is deprecated for this model").
        query: { model: o.model, max_tokens: o.maxTokens, system: o.system, messages: o.messages },
      },
      { signal: AbortSignal.timeout(AI_TIMEOUT_MS) },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new HttpError(504, `${o.model} did not answer within ${AI_TIMEOUT_MS / 1000} s`);
    if (UNAVAILABLE.test(msg)) throw new HttpError(503, `AI Gateway is unavailable (${msg}). In local dev the AI binding runs on Cloudflare: run \`wrangler login\` first. Cached answers still work.`);
    throw new HttpError(502, `${o.model} through AI Gateway failed: ${msg}`);
  }
  const body = (await res.json().catch(() => null)) as { content?: { type: string; text?: string }[]; stop_reason?: string; error?: { message?: string } } | null;
  if (!res.ok) throw new HttpError(502, `${o.model} through AI Gateway answered ${res.status}: ${body?.error?.message ?? "no details"}`);
  // A cut-off answer is never a usable one (half a JSON object, half a sentence): say so instead of "not JSON".
  if (body?.stop_reason === "max_tokens") throw new HttpError(502, `${o.model} ran out of room (max_tokens ${o.maxTokens}) before finishing its answer; try again`);
  const text = (body?.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("")
    .trim();
  if (!text) throw new HttpError(502, `${o.model} returned no text`);
  return text;
}

/** Asks once more by itself after an unusable, cut-off or failed answer (past the gateway's own cache, which could hold
 *  the bad one, and with more room). What still fails is logged in full, and the learner reads `sorry`. */
export async function askTwice<T>(sorry: string, ask: (again: boolean) => Promise<T>): Promise<T> {
  try {
    return await ask(false).catch((e) => {
      console.warn(`AI, asking again: ${e instanceof Error ? e.message : String(e)}`);
      return ask(true);
    });
  } catch (e) {
    console.error(`AI failed: ${e instanceof Error ? e.message : String(e)}`);
    throw new HttpError(e instanceof HttpError ? e.status : 502, sorry);
  }
}

/** max_tokens for a try: the second one gets twice the room, up to what fits in AI_TIMEOUT_MS. */
export const roomFor = (tokens: number, again: boolean): number => (again ? Math.min(tokens * 2, 4000) : tokens);

/** The first JSON object in a model's answer (tolerates code fences or prose around it). */
export function firstJsonObject(content: string): unknown {
  const json = content.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("The model did not return a JSON object");
  return JSON.parse(json);
}

/** Hex sha256 of a value's JSON. */
export async function sha256Hex(v: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(v)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
