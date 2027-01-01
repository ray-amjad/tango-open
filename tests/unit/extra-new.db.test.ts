import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { ulid } from "ulid";
import worker from "@/worker/index";
import { db, type Db } from "@/server/env";
import { answerCard, buildQueue, deckCounts, listDecks, loadSettings, newLimit, setExtraNew, type AppSettings } from "@/server/study";
import { dayNumber, dayStartMs } from "@/lib/time";

// The + on a Decks row: extra new cards for today only, per deck, against an in-memory D1 (nothing persisted).
const TODAY = dayNumber(Date.now(), CRT);
let clock = dayStartMs(TODAY, CRT) + 8 * 3600_000;
const tick = () => (clock += 1000);

let proxy: D1Proxy;
let d: Db;
let s: AppSettings;
let cookie = "";
const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");

async function call(method: string, p: string, body?: object, origin = ORIGIN) {
  return worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { origin, "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }) as unknown as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
}

const sql = <T = Record<string, unknown>>(q: string, ...binds: unknown[]) =>
  proxy.env.DB.prepare(q).bind(...binds).all<T>().then((r) => r.results);

async function addNew(deck: string, count: number) {
  for (let i = 0; i < count; i++) {
    const noteId = ulid();
    await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES (?, 'w', 'w', 's', 0, 0)", noteId);
    await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES (?, ?, ?, 'new', 'new', ?, 0)", ulid(), noteId, deck, i);
  }
}
const version = async (id: string) => (await sql<{ version: number }>("SELECT version FROM cards WHERE id = ?", id))[0].version;
/** Takes every new card the reviewer serves for `deck`, a queue at a time, answering each Good. */
async function studyAllNew(deck: string) {
  let n = 0;
  for (;;) {
    const q = await buildQueue(d, deck, s, { n: 12, now: clock });
    const fresh = q.cards.filter((c) => c.card.type === "new");
    if (!fresh.length) return n;
    for (const c of fresh) {
      await answerCard(d, s, { cardId: c.card.id, grade: 3, reviewId: ulid(), durationMs: 1000, version: await version(c.card.id) }, { now: tick() });
      n++;
    }
  }
}

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    // newPerDay 5; learn steps long enough that a Good on a new card leaves it learning, not due again inside the test.
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',5,9999,'[600]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_a','A','dc_1',0), ('d_b','B','dc_1',1), ('d_c','C','dc_1',2)"),
  ]);
  d = db();
  s = await loadSettings(d);
  await addNew("d_a", 30);
  await addNew("d_b", 30);
  await addNew("d_c", 8);
  const login = await call("POST", "/api/login", { password: PASSWORD });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

describe("newLimit", () => {
  it("adds today's extra to newPerDay, less what was introduced, capped by unseen", () => {
    expect(newLimit(143, 20, 0, 20)).toEqual({ new: 0, maxExtra: 143 });
    expect(newLimit(143, 20, 10, 20)).toEqual({ new: 10, maxExtra: 143 });
    expect(newLimit(133, 20, 10, 30)).toEqual({ new: 0, maxExtra: 143 });
    expect(newLimit(5, 20, 50, 0)).toEqual({ new: 5, maxExtra: 0 });
    expect(newLimit(30, 20, 0, 5)).toEqual({ new: 15, maxExtra: 15 });
  });
});

describe("extra new cards for today on D1", () => {
  it("raises today's count and the reviewer serves the extra new cards", async () => {
    expect((await deckCounts(d, "d_a", s, clock)).counts.new).toBe(5);
    expect(await studyAllNew("d_a")).toBe(5);
    expect((await deckCounts(d, "d_a", s, clock)).counts.new).toBe(0);

    expect(await setExtraNew(d, "d_a", s, { add: 10 }, clock)).toBe(10);
    const [a] = await listDecks(d, s, clock);
    expect(a).toMatchObject({ id: "d_a", extraNew: 10, unseen: 25, maxExtra: 25, counts: { new: 10 } });
    // The queue fills with new cards up to the raised limit and no further.
    expect(await studyAllNew("d_a")).toBe(10);
    expect((await deckCounts(d, "d_a", s, clock)).counts.new).toBe(0);
    // Other decks are untouched.
    expect((await deckCounts(d, "d_b", s, clock)).counts.new).toBe(5);
  });

  it("ignores another day's extra: yesterday's row does nothing today, today's row does nothing tomorrow", async () => {
    await sql("INSERT INTO deck_day_extras (deck_id, day, extra_new, updated_at) VALUES ('d_b', ?, 15, 0)", TODAY - 1);
    expect((await deckCounts(d, "d_b", s, clock)).counts.new).toBe(5);
    await setExtraNew(d, "d_b", s, { add: 5 }, clock);
    expect((await deckCounts(d, "d_b", s, clock)).counts.new).toBe(10);
    const tomorrow = dayStartMs(TODAY + 1, CRT) + 8 * 3600_000;
    const next = await deckCounts(d, "d_b", s, tomorrow);
    expect(next.counts.new).toBe(5);
    expect((await listDecks(d, s, tomorrow)).find((x) => x.id === "d_b")?.extraNew).toBe(0);
  });

  it("caps the extra at the unseen new cards, and an add never lowers it; set 0 undoes", async () => {
    // d_c: 8 unseen, newPerDay 5, none introduced: at most 3 extra.
    expect(await setExtraNew(d, "d_c", s, { add: 20 }, clock)).toBe(3);
    expect((await deckCounts(d, "d_c", s, clock)).counts.new).toBe(8);
    expect(await setExtraNew(d, "d_c", s, { add: 5 }, clock)).toBe(3);
    expect(await setExtraNew(d, "d_c", s, { set: 0 }, clock)).toBe(0);
    expect((await deckCounts(d, "d_c", s, clock)).counts.new).toBe(5);
    expect(await sql("SELECT extra_new FROM deck_day_extras WHERE deck_id = 'd_c' AND day = ?", TODAY)).toEqual([{ extra_new: 0 }]);
  });

  it("404s for a deck that does not exist", async () => {
    await expect(setExtraNew(d, "nope", s, { add: 5 }, clock)).rejects.toMatchObject({ status: 404 });
  });

  it("POST /api/decks/:id/extra-new adds for today and answers with the recounted deck list", async () => {
    const res = await call("POST", "/api/decks/d_c/extra-new", { add: 2 });
    expect(res.status).toBe(200);
    const { decks } = (await res.json()) as { decks: { id: string; extraNew: number; unseen: number; maxExtra: number; counts: { new: number } }[] };
    expect(decks.find((x) => x.id === "d_c")).toMatchObject({ extraNew: 2, unseen: 8, maxExtra: 3, counts: { new: 7 } });
    const list = (await (await call("GET", "/api/decks")).json()) as { decks: { id: string; extraNew: number }[] };
    expect(list.decks.find((x) => x.id === "d_c")?.extraNew).toBe(2);
    expect((await call("POST", "/api/decks/d_c/extra-new", { set: 0 })).status).toBe(200);

    expect((await call("POST", "/api/decks/d_c/extra-new", { add: 5 }, "https://evil.test")).status).toBe(403);
    expect((await call("POST", "/api/decks/d_c/extra-new", { add: -5 })).status).toBe(400);
    expect((await call("POST", "/api/decks/d_c/extra-new", { add: 5, set: 1 })).status).toBe(400);
    expect((await call("POST", "/api/decks/nope/extra-new", { add: 5 })).status).toBe(404);
    const saved = cookie;
    cookie = "";
    expect((await call("POST", "/api/decks/d_c/extra-new", { add: 5 })).status).toBe(401);
    cookie = saved;
  });
});
