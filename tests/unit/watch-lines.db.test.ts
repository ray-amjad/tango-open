import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ulid } from "ulid";
import worker from "@/worker/index";
import { db, setEnv } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { BYOK_ALIAS_HEADER, MODELS } from "@/server/ai";
import { callModel, explain } from "@/server/listen/explain";
import { CRT, startD1, type D1Proxy } from "./support/d1";

// 見る lines end to end on an in-memory D1 + R2: list_video_lines_missing → put_video_lines (validated against the
// line text) → the web API and get_video show them → a republish makes a changed line stale. Then the player's AI
// (Explain, word card, Ask) on a mocked AI binding: Claude Haiku 5.5 through AI Gateway with the BYOK alias header and
// no key, cached in D1 (paid once), Ask not cached; and 聴く's explanation on the same Anthropic path.
const ORIGIN = "https://tango.test";
const YT = "linesYT0001";
const PASSWORD = ["local", "dev", "password"].join("-");

let proxy: D1Proxy;
let client: Client;
let cookie = "";
let videoId = "";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** A fake AI binding: records each gateway run and answers with `reply(call)` as Anthropic's Messages API would. */
function fakeAi(reply: (q: Json) => string) {
  const calls: { gateway: string; data: Json }[] = [];
  const runs: Json[] = [];
  return {
    calls,
    runs,
    binding: {
      gateway: (id: string) => ({
        run: async (data: Json) => {
          calls.push({ gateway: id, data });
          return Response.json({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: reply(data.query) }], stop_reason: "end_turn" });
        },
      }),
      run: async (model: string, inputs: Json) => {
        runs.push({ model, inputs });
        return { response: JSON.stringify({ wordForm: "車", reading: "くるま", dictionaryForm: "車", definitionEn: "car", explanationJa: "くるま", contextEn: "A car." }) };
      },
    },
  };
}

async function call(method: string, p: string, body?: object, envExtra: Record<string, unknown> = {}) {
  const res = await worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { cookie, ...(method !== "GET" ? { origin: ORIGIN } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }) as unknown as Parameters<typeof worker.fetch>[0],
    { ...proxy.env, ...envExtra } as CloudflareEnv,
    proxy.ctx as unknown as ExecutionContext,
  );
  return { status: res.status, headers: res.headers, json: (await res.clone().json().catch(() => null)) as Json };
}
async function mcp<T = Json>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text) as T;
}

const cues = (texts: string[]) => texts.map((text, i) => ({ i, start: i * 4, end: i * 4 + 3, text, speaker: null }));
const TEXTS = ["来月引っ越しするんだけど。", "車どうしようかな。", "売っちゃえば？"];
let videoKey = "";
const pkg = (texts = TEXTS) => ({
  youtube_id: YT,
  title: "引っ越しと車",
  duration_s: 12,
  stats: { difficulty: "easy" },
  video_key: videoKey,
  help_track: { segments: [] },
  transcript: { cues: cues(texts) },
});
const T0 = [
  { surface: "来月", reading: "らいげつ", new: true },
  { surface: "引っ越し", reading: "ひっこし" },
  { surface: "する" },
  { surface: "ん" },
  { surface: "だ" },
  { surface: "けど" },
  { surface: "。" },
];
const T1 = [{ surface: "車", reading: "くるま" }, { surface: "どう" }, { surface: "しよう", base: "する" }, { surface: "か" }, { surface: "な" }, { surface: "。" }];

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_main','Main','dc_1',0)"),
  ]);
  videoKey = `video/${YT}/${ulid()}.mp4`;
  await proxy.env.MEDIA.put(videoKey, new Uint8Array(100), { httpMetadata: { contentType: "video/mp4" } });
  const login = await call("POST", "/api/login", { password: PASSWORD });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  const server = buildMcpServer(db);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  videoId = (await mcp("publish_video", pkg())).id;
}, 60_000);

afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

describe("見る lines over MCP", () => {
  it("lists the tools", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["put_video_lines", "list_video_lines_missing"]));
  });

  it("lists every line as missing at first, for one video and across videos", async () => {
    const one = await mcp("list_video_lines_missing", { video_id: YT });
    expect(one).toMatchObject({ total_missing: 3, listed: 3, truncated: false });
    expect(one.videos[0]).toMatchObject({ video_id: videoId, youtube_id: YT, cue_count: 3, done: 0, stale: [] });
    expect(one.videos[0].missing[1]).toEqual({ index: 1, text: TEXTS[1], start: 4, end: 7 });
    const all = await mcp("list_video_lines_missing", { limit: 2 });
    expect(all).toMatchObject({ total_missing: 3, listed: 2, truncated: true });
    expect(all.videos.map((v: Json) => v.video_id)).toEqual([videoId]);
  });

  it("refuses tokens that don't spell the line, an unknown cue and a repeated index", async () => {
    await expect(mcp("put_video_lines", { video_id: videoId, lines: [{ index: 1, en: "x", tokens: [{ surface: "車" }] }] })).rejects.toThrow(/cue 1: the tokens spell "車", but the line is "車どうしようかな。"/);
    await expect(mcp("put_video_lines", { video_id: videoId, lines: [{ index: 9, en: "x", tokens: [{ surface: "x" }] }] })).rejects.toThrow(/no cue 9/);
    await expect(
      mcp("put_video_lines", {
        video_id: videoId,
        lines: [
          { index: 1, en: "x", tokens: T1 },
          { index: 1, en: "y", tokens: T1 },
        ],
      }),
    ).rejects.toThrow(/same index twice/);
    await expect(mcp("put_video_lines", { video_id: videoId, lines: [{ index: 1, en: "x", tokens: [{ surface: "車", colour: "red" }] }] })).rejects.toThrow();
  });

  it("writes lines (upsert) and the web API and get_video show them", async () => {
    const r = await mcp("put_video_lines", {
      video_id: videoId,
      lines: [
        { index: 0, en: "I'm moving next month.", tokens: T0 },
        { index: 1, en: "draft", tokens: T1 },
      ],
    });
    expect(r).toMatchObject({ video_id: videoId, written: 2, done: 2, cue_count: 3 });
    // Upsert: a second write of line 1 replaces it.
    await mcp("put_video_lines", { video_id: YT, lines: [{ index: 1, en: "What should I do about the car?", tokens: T1 }] });

    const d = await call("GET", `/api/videos/${videoId}`);
    expect(d.status).toBe(200);
    const [c0, c1, c2] = d.json.transcript.cues;
    expect(c0).toMatchObject({ i: 0, text: TEXTS[0], en: "I'm moving next month." });
    expect(c0.tokens[0]).toEqual({ surface: "来月", reading: "らいげつ", new: true });
    expect(c1.en).toBe("What should I do about the car?");
    expect(c1.tokens[2]).toEqual({ surface: "しよう", base: "する" });
    expect(c2).toMatchObject({ en: null, tokens: null });

    const g = await mcp("get_video", { id: videoId });
    expect(g.transcript).toEqual({ cue_count: 3, lines_done: 2 });
    const gt = await mcp("get_video", { id: videoId, include_transcript: true });
    expect(gt.transcript.cues[1]).toMatchObject({ en: "What should I do about the car?", tokens: T1 });

    const left = await mcp("list_video_lines_missing", { video_id: videoId });
    expect(left).toMatchObject({ total_missing: 1 });
    expect(left.videos[0].missing.map((m: Json) => m.index)).toEqual([2]);
    // Across videos, a video with no gaps is left out.
    await mcp("put_video_lines", { video_id: videoId, lines: [{ index: 2, en: "Why not sell it?", tokens: [{ surface: "売っちゃえば", reading: "うっちゃえば", base: "売る" }, { surface: "？" }] }] });
    expect((await mcp("list_video_lines_missing", {})).videos).toEqual([]);
  });

  it("a republish that changes a line makes it stale: listed again, hidden in the player", async () => {
    await mcp("publish_video", pkg([TEXTS[0], "車、どうしよう。", TEXTS[2]]));
    const r = await mcp("list_video_lines_missing", { video_id: videoId });
    expect(r.total_missing).toBe(1);
    expect(r.videos[0].stale).toEqual([{ index: 1, text: "車、どうしよう。", written_from: TEXTS[1], en: "What should I do about the car?" }]);
    expect(r.videos[0].done).toBe(2);
    const d = await call("GET", `/api/videos/${videoId}`);
    expect(d.json.transcript.cues[1]).toMatchObject({ en: null, tokens: null });
    expect(d.json.transcript.cues[0].en).toBe("I'm moving next month.");
    // Writing it again from the new text clears it.
    await mcp("put_video_lines", { video_id: videoId, lines: [{ index: 1, en: "The car, what to do.", tokens: [{ surface: "車", reading: "くるま" }, { surface: "、" }, { surface: "どう" }, { surface: "しよう" }, { surface: "。" }] }] });
    expect((await mcp("list_video_lines_missing", { video_id: videoId })).total_missing).toBe(0);
  });

  it("a word card's Save is a mine request with the word", async () => {
    const r = await call("POST", `/api/videos/${videoId}/mine`, { cue: 0, word: "引っ越し" });
    expect(r.status).toBe(200);
    expect(r.json.request).toMatchObject({ cue: 0, status: "pending", word: "引っ越し" });
    // A second word on the same line replaces the pending first word.
    expect((await call("POST", `/api/videos/${videoId}/mine`, { cue: 0, word: "来月" })).json.request.word).toBe("来月");
    // A whole-line request, then a word on that line: the word fills it in.
    expect((await call("POST", `/api/videos/${videoId}/mine`, { cue: 2 })).json.request.word).toBeNull();
    expect((await call("POST", `/api/videos/${videoId}/mine`, { cue: 2, word: "売る" })).json.request.word).toBe("売る");
    const act = await mcp("list_watch_activity", { since: "2000-01-01" });
    expect(act.mine_requests.map((m: Json) => [m.cue, m.word])).toEqual([
      [0, "来月"],
      [2, "売る"],
    ]);
    expect((await mcp("get_video", { id: videoId })).mine_requests.map((m: Json) => m.word)).toEqual(["来月", "売る"]);
  });
});

describe("見る AI: Claude Haiku 5.5 through AI Gateway (mocked)", () => {
  const LINE = { translation: "I'm moving next month, but…", vocab: [{ word: "引っ越し", reading: "ひっこし", meaning: "moving house" }], note: "けど softens it." };
  const WORD = { word: "引っ越し", reading: "ひっこし", base: "引っ越し", meaning: "moving house", note: "" };

  it("Explain: calls Haiku via the gateway with the BYOK alias and no key, then serves the cache", async () => {
    const ai = fakeAi(() => "```json\n" + JSON.stringify(LINE) + "\n```");
    const r = await call("POST", `/api/videos/${videoId}/lines/0/explain`, {}, { AI: ai.binding });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-ai-cache")).toBe("MISS");
    expect(r.json).toEqual({ result: LINE, cached: false, model: MODELS.haiku });
    expect(ai.calls).toHaveLength(1);
    const { gateway, data } = ai.calls[0];
    expect(gateway).toBe("default");
    expect(data).toMatchObject({ provider: "anthropic", endpoint: "v1/messages" });
    expect(data.headers[BYOK_ALIAS_HEADER]).toBe("default");
    expect(BYOK_ALIAS_HEADER).toBe("cf-aig-byok-alias");
    const headerNames = Object.keys(data.headers).map((h) => h.toLowerCase());
    for (const h of ["x-api-key", "authorization", "cf-aig-authorization"]) expect(headerNames).not.toContain(h);
    expect(data.query.model).toBe("claude-haiku-5-5");
    // Haiku 5.5 answers 400 "`temperature` is deprecated for this model": never send it.
    expect(data.query).not.toHaveProperty("temperature");
    expect(data.query.messages[0].content).toContain(`Line: ${JSON.stringify(TEXTS[0])}`);
    expect(data.query.messages[0].content).toContain("English draft");

    const again = await call("POST", `/api/videos/${videoId}/lines/0/explain`, {}, { AI: ai.binding });
    expect(again.json).toEqual({ result: LINE, cached: true, model: MODELS.haiku });
    expect(again.headers.get("x-ai-cache")).toBe("HIT");
    expect(ai.calls).toHaveLength(1);
    // refresh asks again.
    await call("POST", `/api/videos/${videoId}/lines/0/explain`, { refresh: true }, { AI: ai.binding });
    expect(ai.calls).toHaveLength(2);
    expect(ai.calls[1].data.headers["cf-aig-skip-cache"]).toBe("true");
  });

  it("word card: cached per word per line; a word not in the line is a 400", async () => {
    const ai = fakeAi(() => JSON.stringify(WORD));
    const r = await call("POST", `/api/videos/${videoId}/lines/0/word`, { word: "引っ越し" }, { AI: ai.binding });
    expect(r.json).toEqual({ result: WORD, cached: false, model: MODELS.haiku });
    expect((await call("POST", `/api/videos/${videoId}/lines/0/word`, { word: "引っ越し" }, { AI: ai.binding })).json.cached).toBe(true);
    expect(ai.calls).toHaveLength(1);
    expect((await call("POST", `/api/videos/${videoId}/lines/0/word`, { word: "飛行機" }, { AI: ai.binding })).status).toBe(400);
    expect((await call("POST", `/api/videos/${videoId}/lines/99/word`, { word: "車" }, { AI: ai.binding })).status).toBe(400);
  });

  it("a word's answer that was cut off is asked again by itself; what still fails says so plainly and is not cached", async () => {
    let n = 0;
    const cut = (first: number) => ({
      gateway: () => ({
        run: async (data: Json) => {
          seen.push(data);
          return n++ < first
            ? Response.json({ content: [{ type: "text", text: '{"word": "どうしよう", "read' }], stop_reason: "max_tokens" })
            : Response.json({ content: [{ type: "text", text: JSON.stringify({ ...WORD, word: "どうしよう", meaning: "what should I do" }) }], stop_reason: "end_turn" });
        },
      }),
    });
    const seen: Json[] = [];
    const url = `/api/videos/${videoId}/lines/1/word`;
    const failed = await call("POST", url, { word: "どうしよう" }, { AI: cut(9) });
    expect(failed.status).toBe(502);
    expect(failed.json.error).toBe("Couldn't get the meaning just now.");
    expect(seen).toHaveLength(2);

    n = 0;
    const ok = await call("POST", url, { word: "どうしよう" }, { AI: cut(1) });
    expect(ok.json).toMatchObject({ cached: false, result: { meaning: "what should I do" } });
    expect(seen).toHaveLength(4);
    expect(seen[2].headers).not.toHaveProperty("cf-aig-skip-cache");
    expect(seen[3].headers["cf-aig-skip-cache"]).toBe("true");
    expect(seen[3].query.max_tokens).toBe(3000);
    expect(seen[2].query.max_tokens).toBe(1500);
    expect((await call("POST", url, { word: "どうしよう" }, { AI: cut(9) })).json.cached).toBe(true);
    await proxy.env.DB.prepare("DELETE FROM ai_cache WHERE result_json LIKE '%どうしよう%'").run();
  });

  it("Ask is not cached; a bad model answer is a 502; no binding is a 503", async () => {
    const ai = fakeAi(() => "It means 'next month'.");
    const q = { question: "What does 来月 mean?" };
    expect((await call("POST", `/api/videos/${videoId}/lines/0/ask`, q, { AI: ai.binding })).json).toEqual({ answer: "It means 'next month'.", model: MODELS.haiku });
    await call("POST", `/api/videos/${videoId}/lines/0/ask`, q, { AI: ai.binding });
    expect(ai.calls).toHaveLength(2);
    expect(ai.calls[0].data.query.messages[0].content).toContain("Question: What does 来月 mean?");

    const bad = fakeAi(() => "no json here");
    expect((await call("POST", `/api/videos/${videoId}/lines/1/explain`, {}, { AI: bad.binding })).status).toBe(502);
    expect((await call("POST", `/api/videos/${videoId}/lines/1/explain`, {}, { AI: undefined })).status).toBe(503);
    // Nothing unusable was cached.
    const n = await proxy.env.DB.prepare("SELECT kind, model FROM ai_cache ORDER BY kind").all<Json>();
    expect(n.results).toEqual([
      { kind: "line", model: MODELS.haiku },
      { kind: "word", model: MODELS.haiku },
    ]);
  });

  it("聴く's explanation runs on the same Anthropic path for a Claude model, and on Workers AI for @cf/", async () => {
    const ai = fakeAi(() => JSON.stringify({ wordForm: "車", reading: "くるま", dictionaryForm: "車", definitionEn: "car", explanationJa: "くるまのこと", contextEn: "The car." }));
    setEnv({ ...proxy.env, AI: ai.binding } as unknown as CloudflareEnv);
    try {
      const ctx = { word: "車", previous: "", sentence: "車どうしよう。", next: "" };
      const e = await callModel(MODELS.haiku, ctx);
      expect(e.reading).toBe("くるま");
      expect(ai.calls).toHaveLength(1);
      expect(ai.calls[0].data.headers[BYOK_ALIAS_HEADER]).toBe("default");
      expect(ai.calls[0].data.query.system).toMatch(/concise Japanese dictionary/);
      await callModel(MODELS.gemma, ctx);
      expect(ai.runs.map((r) => r.model)).toEqual([MODELS.gemma]);
      expect(ai.calls).toHaveLength(1);
    } finally {
      setEnv(proxy.env);
    }
  });

  it("聴く's explanation is asked twice, the second time with more room, and then says so plainly", async () => {
    const good = JSON.stringify({ wordForm: "椅子", reading: "いす", dictionaryForm: "椅子", definitionEn: "chair", explanationJa: "すわるもの", contextEn: "A chair." });
    const rooms: number[] = [];
    let cutFirst = 2;
    const AI = {
      gateway: () => ({
        run: async (data: Json) => {
          rooms.push(data.query.max_tokens);
          return cutFirst-- > 0 ? Response.json({ content: [{ type: "text", text: "{" }], stop_reason: "max_tokens" }) : Response.json({ content: [{ type: "text", text: good }], stop_reason: "end_turn" });
        },
      }),
    };
    setEnv({ ...proxy.env, AI } as unknown as CloudflareEnv);
    const ask = () => explain({ word: "椅子", previous: "", sentence: "椅子を売る。", next: "" });
    try {
      await expect(ask()).rejects.toThrow(/^Couldn't get the meaning just now\.$/);
      expect(rooms).toEqual([1500, 3000]);
      cutFirst = 1;
      expect(await ask()).toMatchObject({ cached: false, explanation: { definitionEn: "chair" } });
      expect(rooms).toEqual([1500, 3000, 1500, 3000]);
    } finally {
      setEnv(proxy.env);
      await proxy.env.DB.prepare("DELETE FROM explanation_cache WHERE word = '椅子'").run();
    }
  });

  it("聴く's word + sentence fallback serves rows imported from the old app, never Tango's own (other context)", async () => {
    const ai = fakeAi(() => JSON.stringify({ wordForm: "机", reading: "つくえ", dictionaryForm: "机", definitionEn: "desk", explanationJa: "つくえ", contextEn: "Fresh." }));
    setEnv({ ...proxy.env, AI: ai.binding } as unknown as CloudflareEnv);
    const AB = proxy.env.DB;
    const answer = (contextEn: string) => JSON.stringify({ wordForm: "机", reading: "つくえ", dictionaryForm: "机", definitionEn: "desk", explanationJa: "つくえ", contextEn });
    const row = (key: string, pv: string, sentence: string, contextEn: string) =>
      AB.prepare("INSERT INTO explanation_cache (cache_key, model, provider_version, word, sentence, result_json) VALUES (?, 'm', ?, '机', ?, ?)").bind(key, pv, sentence, answer(contextEn));
    try {
      // Tango's own Haiku and Gemma rows for the same word + sentence but another context: a miss, the model is asked.
      await AB.batch([row("tango-a", `anthropic:${MODELS.haiku}:prompt-v1`, "机を売る。", "Other context (Haiku)."), row("tango-w", `workers-ai:${MODELS.gemma}:prompt-v1`, "机を売る。", "Other context (Gemma).")]);
      const fresh = await explain({ word: "机", previous: "前の行。", sentence: "机を売る。", next: "" });
      expect(fresh.cached).toBe(false);
      expect(fresh.explanation.contextEn).toBe("Fresh.");
      expect(ai.calls).toHaveLength(1);
      // A row imported from the old app is still found by word + sentence.
      await row("old-app", "openrouter:some-model:v3", "机を買う。", "Imported.").run();
      const old = await explain({ word: "机", previous: "", sentence: "机を買う。", next: "" });
      expect(old).toMatchObject({ cached: true, explanation: { contextEn: "Imported." } });
      expect(ai.calls).toHaveLength(1);
    } finally {
      setEnv(proxy.env);
    }
  });

  it("wrangler.jsonc defaults both models to Haiku 5.5", () => {
    expect(proxy.env.EXPLANATION_MODEL).toBe("claude-haiku-5-5");
    expect(proxy.env.WATCH_AI_MODEL).toBe("claude-haiku-5-5");
  });
});
