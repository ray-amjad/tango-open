import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ulid } from "ulid";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { cardSnapshots, domainRows, domainScores } from "@/server/domains";
import type { DomainReport, DomainsPage } from "@/lib/domains";
import { DAY_MS } from "@/lib/time";

// 見る domain mastery from real rows in an in-memory D1: which videos count as started, the web API and get_domain_scores.
const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");
const NOW = Date.now();

let proxy: D1Proxy;
let client: Client;
let cookie = "";

const run = (q: string, ...b: unknown[]) => proxy.env.DB.prepare(q).bind(...b).run();

async function addVideo(o: Record<string, unknown>) {
  const id = ulid();
  const yt = id.slice(-11);
  const v = {
    id,
    youtube_id: yt,
    title: "t",
    duration_s: 60,
    domain: "",
    difficulty: "medium",
    video_key: `video/${yt}/${ulid()}.mp4`,
    help_json: '{"segments":[]}',
    transcript_json: '{"cues":[]}',
    created_at: NOW - 2 * DAY_MS,
    updated_at: NOW - 2 * DAY_MS,
    ...o,
  };
  await run(`INSERT INTO videos (${Object.keys(v).join(", ")}) VALUES (${Object.keys(v).map(() => "?").join(", ")})`, ...Object.values(v));
  return id;
}
async function addAnswer(videoId: string, selfRating: string, answeredAt: number) {
  const item = ulid();
  await run("INSERT INTO quiz_items (id, video_id, position, start_s, end_s, question, reference) VALUES (?, ?, 0, 0, 5, 'q', 'r')", item, videoId);
  await run("INSERT INTO quiz_answers (id, quiz_item_id, video_id, answer_text, self_rating, answered_at) VALUES (?, ?, ?, 'a', ?, ?)", ulid(), item, videoId, selfRating, answeredAt);
}

async function call(method: string, p: string, body?: object, withCookie = true) {
  const res = await worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { ...(withCookie ? { cookie } : {}), ...(method !== "GET" ? { origin: ORIGIN, "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }) as unknown as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
  return res;
}

let bank = "";

beforeAll(async () => {
  proxy = await startD1();
  await run("INSERT INTO settings VALUES ('crt_ms', ?)", String(CRT));
  // 銀行・お金: hard, watched and finished yesterday, one got_it → 100 × (0.7 × 1 + 0.3 × 1) = 100.
  bank = await addVideo({ domain: "銀行・お金", difficulty: "hard", watched_s: 50, max_position_s: 60, last_watched_at: NOW - DAY_MS, completed_at: NOW - DAY_MS });
  await addAnswer(bank, "got_it", NOW - DAY_MS + 1000);
  // 料理: one started (40 s), one never opened (0 s: does not count) → finished 0/1, no answers → 0, but data.
  await addVideo({ domain: "料理", watched_s: 40, max_position_s: 30, last_watched_at: NOW - 3600_000 });
  await addVideo({ domain: "料理" });
  // 保険: published, never started → no data.
  await addVideo({ domain: "保険" });
  // An unknown domain gets its own spoke; an empty one is ignored.
  await addVideo({ domain: "旅行", difficulty: "easy", watched_s: 10, last_watched_at: NOW - 40 * DAY_MS, completed_at: NOW - 35 * DAY_MS, created_at: NOW - 41 * DAY_MS });
  await addVideo({ domain: "", watched_s: 10, last_watched_at: NOW });
  const login = await call("POST", "/api/login", { password: PASSWORD }, false);
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  const server = buildMcpServer(db);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

describe("domainRows", () => {
  it("marks a video started only once it has playback, and starts it at its earliest known time", async () => {
    const { videos } = await domainRows(db());
    expect(videos).toHaveLength(6);
    const started = videos.filter((v) => v.startedAt !== null);
    expect(started).toHaveLength(4);
    const travel = videos.find((v) => v.domain === "旅行")!;
    expect(travel.startedAt).toBe(NOW - 40 * DAY_MS);
  });
});

describe("domainScores", () => {
  it("scores live from the DB", async () => {
    const r = await domainScores(db(), CRT, { now: NOW });
    const by = Object.fromEntries(r.domains.map((d) => [d.domain, d]));
    expect(r.domains.map((d) => d.domain).slice(12)).toEqual(["旅行"]);
    expect(by["銀行・お金"]).toMatchObject({ score: 100, hasData: true, answers: 1, started: 1, completed: 1, then: null });
    expect(by["料理"]).toMatchObject({ score: 0, hasData: true, videos: 2, started: 1, completed: 0 });
    expect(by["保険"]).toMatchObject({ score: 0, hasData: false, videos: 1 });
    expect(by["旅行"]).toMatchObject({ score: 100, then: 100 });
    expect(by["電話"]).toMatchObject({ hasData: false, videos: 0 });
  });
});

describe("GET /api/watch/domains", () => {
  it("needs a session", async () => {
    expect((await call("GET", "/api/watch/domains", undefined, false)).status).toBe(401);
  });
  it("returns the report", async () => {
    const res = await call("GET", "/api/watch/domains");
    expect(res.status).toBe(200);
    const r = (await res.json()) as DomainReport;
    expect(r.domains).toHaveLength(13);
    expect(r.weeks.length).toBeGreaterThanOrEqual(5);
    expect(r.domains.find((d) => d.domain === "銀行・お金")!.score).toBe(100);
    expect(r.formula).toMatch(/difficulty/);
  });
});

describe("get_domain_scores (MCP)", () => {
  it("returns snake_case scores, history and the weakest domains first", async () => {
    const res = await client.callTool({ name: "get_domain_scores", arguments: { weeks: 3 } });
    expect(res.isError).toBeFalsy();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = JSON.parse((res.content as { text: string }[])[0].text) as any;
    expect(r.domains).toHaveLength(13);
    const bankRow = r.domains.find((d: { domain: string }) => d.domain === "銀行・お金");
    expect(bankRow).toMatchObject({ score: 100, has_data: true, score_4_weeks_ago: null, quiz: 1, finished: 1, videos: 1, started: 1, completed: 1, answers: 1 });
    expect(bankRow.history).toHaveLength(3);
    expect(bankRow.history[2].score).toBe(100);
    expect(r.weakest_first.slice(-2).sort()).toEqual(["旅行", "銀行・お金"].sort());
    expect(r.weakest_first.indexOf("料理")).toBeGreaterThan(r.weakest_first.indexOf("保険"));
    expect(typeof r.four_weeks_ago).toBe("string");
  });
});


describe("card coverage (record_card_coverage → get_domain_scores, the page API)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: any; text: string }> => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0].text;
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* an error message */
    }
    return { isError: Boolean(res.isError), body, text };
  };
  const today = new Date(NOW + 5 * 3600_000).toISOString().slice(0, 10);
  const back = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
  const entry = (domain: string, coverage: number, missing = [{ word: "口座", count: 84, videos: 9 }]) => ({ domain, coverage, videos: 13, missing_words: missing });

  it("starts empty", async () => {
    const r = await domainScores(db(), CRT, { now: NOW });
    expect(r.cards.latest).toBeNull();
    expect(r.cards.domains.every((c) => c.coverage === null)).toBe(true);
    expect(await cardSnapshots(db())).toEqual([]);
  });

  it("records one row per domain per day, and recording a date again replaces that whole day", async () => {
    const first = await tool("record_card_coverage", { date: back(30), domains: [entry("銀行・お金", 94.2), entry("料理", 96.04), entry("保険", 95)] });
    expect(first.isError).toBe(false);
    expect(first.body).toEqual({ date: back(30), recorded: 3, replaced: 0 });
    const again = await tool("record_card_coverage", { date: back(30), domains: [entry("銀行・お金", 94.5), entry("料理", 96.04)] });
    expect(again.body).toEqual({ date: back(30), recorded: 2, replaced: 3 });
    const rows = await proxy.env.DB.prepare("SELECT date, domain, coverage FROM card_coverage ORDER BY domain").all();
    expect(rows.results).toEqual([
      { date: back(30), domain: "料理", coverage: 96 },
      { date: back(30), domain: "銀行・お金", coverage: 94.5 },
    ]);
    // No date: today in Japan time.
    const now = await tool("record_card_coverage", { domains: [entry("銀行・お金", 94.8, [{ word: "開設", count: 45, videos: 6 }]), entry("料理", 96.2)] });
    expect(now.body).toMatchObject({ date: today, recorded: 2, replaced: 0 });
    await tool("record_card_coverage", { date: back(3), domains: [entry("銀行・お金", 94.6)] });
  });

  it("refuses a bad date, a domain twice, or an out-of-range coverage, and writes nothing", async () => {
    const before = (await cardSnapshots(db())).length;
    expect((await tool("record_card_coverage", { date: "2026-02-30", domains: [entry("料理", 96)] })).text).toMatch(/calendar date/);
    expect((await tool("record_card_coverage", { date: back(1), domains: [entry("料理", 96), entry("料理 ", 95)] })).text).toMatch(/twice/);
    expect((await tool("record_card_coverage", { date: back(1), domains: [entry("料理", 101)] })).isError).toBe(true);
    expect((await tool("record_card_coverage", { date: back(1), domains: [] })).isError).toBe(true);
    expect((await cardSnapshots(db())).length).toBe(before);
  });

  it("get_domain_scores returns card coverage now, 4 weeks back and daily history", async () => {
    const { body: r } = await tool("get_domain_scores", {});
    expect(r.card_coverage.latest_date).toBe(today);
    expect(r.card_coverage.formula).toMatch(/median/);
    const bankCards = r.card_coverage.domains.find((d: { domain: string }) => d.domain === "銀行・お金");
    expect(bankCards).toEqual({
      domain: "銀行・お金",
      coverage: 94.8,
      date: today,
      videos: 13,
      coverage_4_weeks_ago: 94.5,
      compared_to: { date: back(30), coverage: 94.5, full_4_weeks: true },
      missing_words: [{ word: "開設", count: 45, videos: 6 }],
      history: [
        { date: back(30), coverage: 94.5 },
        { date: back(3), coverage: 94.6 },
        { date: today, coverage: 94.8 },
      ],
    });
    expect(r.card_coverage.domains.find((d: { domain: string }) => d.domain === "保険").coverage).toBeNull();
    // The quiz layer is unchanged.
    expect(r.domains.find((d: { domain: string }) => d.domain === "銀行・お金").score).toBe(100);
  });

  it("GET /api/watch/domains carries the card layer on the same spokes", async () => {
    const r = (await (await call("GET", "/api/watch/domains")).json()) as DomainsPage;
    expect(r.cards.domains.map((c) => c.domain)).toEqual(r.domains.map((d) => d.domain));
    expect(r.cards.domains.find((c) => c.domain === "料理")).toMatchObject({ coverage: 96.2, then: 96, full: true });
    expect(r.cards.floor).toBe(90);
  });

  it("a card-only domain gets a spoke in both layers", async () => {
    await tool("record_card_coverage", { date: today, domains: [entry("銀行・お金", 94.8), entry("料理", 96.2), entry("アニメ", 97)] });
    const r = await domainScores(db(), CRT, { now: NOW });
    expect(r.domains.map((d) => d.domain).slice(12)).toEqual(["アニメ", "旅行"]);
    expect(r.cards.domains.at(12)).toMatchObject({ domain: "アニメ", coverage: 97 });
  });

  it("a domain not recorded for 8+ weeks still has its latest coverage as current (and its own 4-week comparison)", async () => {
    await tool("record_card_coverage", { date: back(100), domains: [entry("保険", 94)] });
    await tool("record_card_coverage", { date: back(70), domains: [entry("保険", 95.1)] });
    const r = await domainScores(db(), CRT, { now: NOW });
    expect(r.cards.latest).toBe(today);
    expect(r.cards.domains.find((c) => c.domain === "保険")).toMatchObject({ coverage: 95.1, date: back(70), then: 94, thenDate: back(100), full: true, history: [] });
    expect((await cardSnapshots(db())).filter((x) => x.domain === "保険").map((x) => x.date).sort()).toEqual([back(100), back(70)]);
  });
});
