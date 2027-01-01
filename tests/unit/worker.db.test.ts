import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { ulid } from "ulid";
import worker from "@/worker/index";
import { dayNumber, dayStartMs } from "@/lib/time";

// The Worker's HTTP surface against an in-memory D1 + R2, with D1 calls counted.
const TODAY = dayNumber(Date.now(), CRT);
const ORIGIN = "https://anki.test";

let proxy: D1Proxy;
let env: CloudflareEnv;
let cookie = "";
const calls: string[] = [];

/** Wraps D1 so every statement execution and batch is recorded (one entry per round trip to D1). */
function counted(DB: D1Database): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (st: D1PreparedStatement, q: string): D1PreparedStatement => {
    const p = new Proxy(st, {
      get(t, k) {
        if (k === "bind") return (...a: unknown[]) => wrap(t.bind(...a), q);
        const v = Reflect.get(t, k);
        if (typeof v !== "function") return v;
        return ["first", "all", "run", "raw"].includes(k as string) ? (...a: unknown[]) => (calls.push(q), v.apply(t, a)) : v.bind(t);
      },
    });
    real.set(p, st);
    return p;
  };
  return new Proxy(DB, {
    get(t, k) {
      if (k === "prepare") return (q: string) => wrap(t.prepare(q), q);
      if (k === "batch") return (sts: D1PreparedStatement[]) => (calls.push(`batch(${sts.length})`), t.batch(sts.map((x) => real.get(x) ?? x)));
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { cookie, ...(method !== "GET" ? { origin: ORIGIN } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }) as unknown as Parameters<typeof worker.fetch>[0],
    env,
    proxy.ctx as unknown as ExecutionContext,
  );
  return { status: res.status, headers: res.headers, json: (await res.clone().json().catch(() => null)) as Json, res };
};
/** D1 round trips excluding the session lookup, which runs in parallel with the first read. */
const trips = () => calls.filter((q) => !/from "sessions"/i.test(q)).length;
const sql = (q: string, ...binds: unknown[]) => proxy.env.DB.prepare(q).bind(...binds).run();

beforeAll(async () => {
  // Not the server env: the Worker sets its own per request (withEnv), with D1 calls counted.
  proxy = await startD1({ serverEnv: false });
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_a','A','dc_1',0), ('d_b','B','dc_1',1)"),
  ]);
  for (let i = 0; i < 15; i++) {
    const n = ulid();
    await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES (?, ?, 'w', 's', 0, 0)", n, `w${i}`);
    await sql(
      "INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, new_position, interval_days, stability, difficulty, last_review_at, reps, updated_at) VALUES (?, ?, 'd_a', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
      ulid(), n, ...(i < 5 ? ["review", "review", TODAY, null, 5, 6, 5, dayStartMs(TODAY - 5, CRT), 3] : ["new", "new", null, i, 0, null, null, null, 0]),
    );
  }
  env = { ...proxy.env, DB: counted(proxy.env.DB) };
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

describe("worker API", () => {
  it("guards sessions, origins and bearer tokens", async () => {
    expect(await call("GET", "/api/me")).toMatchObject({ status: 401, json: { error: "Not signed in" } });
    expect((await call("POST", "/api/login", { password: "nope" })).status).toBe(401);
    const ok = await call("POST", "/api/login", { password: "local-dev-password" });
    expect(ok.json).toEqual({ ok: true });
    cookie = ok.headers.get("set-cookie")!.split(";")[0];
    expect(await call("GET", "/api/me")).toMatchObject({ status: 200, json: { settings: { buttonMode: "pass_fail", testDb: false } } });
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect((await call("POST", "/api/review/undo", undefined, { origin: "https://evil.test" })).status).toBe(403);
    expect((await call("PATCH", "/api/settings", { buttonMode: "four" })).json).toEqual({ ok: true });
    expect((await call("GET", "/api/me")).json.settings.buttonMode).toBe("four");
    expect((await call("GET", "/api/me")).json.settings.revealAudio).toBe("explanation");
    expect((await call("PATCH", "/api/settings", { revealAudio: "both" })).json).toEqual({ ok: true });
    expect((await call("GET", "/api/me")).json.settings).toMatchObject({ buttonMode: "four", revealAudio: "both" });
    expect((await call("PATCH", "/api/settings", { revealAudio: "loud" })).status).toBe(400);
    expect((await call("PATCH", "/api/settings", {})).status).toBe(400);
    expect((await call("POST", "/api/mcp", {}, { authorization: "Bearer wrong" })).headers.get("www-authenticate")).toContain("Bearer");
    expect((await call("GET", "/api/mcp")).status).toBe(405);
    expect((await call("POST", "/api/admin/import", { op: "count" })).status).toBe(401);
    expect((await call("GET", "/api/nope")).status).toBe(404);
    expect((await call("GET", "/m/media/none.png")).status).toBe(404);
    expect((await call("GET", "/m/%E0%A4%A")).status).toBe(400);
    expect((await call("GET", "/m/media/none.png", undefined, { cookie: "" })).status).toBe(401);
  });

  it("serves the queue in at most 3 D1 round trips and answer + queue in at most 5", async () => {
    calls.length = 0;
    const decks = await call("GET", "/api/decks");
    expect(decks.json.decks).toEqual([
      { id: "d_a", name: "A", counts: { new: 10, learning: 0, review: 5 }, extraNew: 0, unseen: 10, maxExtra: 0 },
      { id: "d_b", name: "B", counts: { new: 0, learning: 0, review: 0 }, extraNew: 0, unseen: 0, maxExtra: 0 },
    ]);
    expect(trips()).toBeLessThanOrEqual(2);

    calls.length = 0;
    const q = await call("GET", "/api/review/queue?deck=d_a&n=6");
    expect(trips()).toBeLessThanOrEqual(3);
    expect(q.json.cards).toHaveLength(6);
    expect(q.json.counts).toEqual({ new: 10, learning: 0, review: 5 });
    const [first, ...rest] = q.json.cards as { card: { id: string; version: number } }[];

    calls.length = 0;
    const body = { cardId: first.card.id, grade: 3, reviewId: ulid(), durationMs: 900, version: first.card.version, deck: "d_a", exclude: [first.card.id, ...rest.map((x) => x.card.id)], n: 8 };
    const a = await call("POST", "/api/review/answer", body);
    expect(trips()).toBeLessThanOrEqual(5);
    expect(a.json).toMatchObject({ ok: true, buried: false, leech: false });
    const after = a.json.queue.cards.map((x: { card: { id: string } }) => x.card.id);
    expect(after.some((id: string) => body.exclude.includes(id))).toBe(false);
    expect(a.json.queue.counts.new + a.json.queue.counts.review).toBe(14);

    // A retry with the same review id is acknowledged, not applied twice; a stale version is a 409.
    expect((await call("POST", "/api/review/answer", body)).json).toMatchObject({ ok: true, duplicate: true, queue: { cards: expect.any(Array) } });
    expect((await call("POST", "/api/review/answer", { ...body, reviewId: ulid() })).status).toBe(409);
    expect((await call("POST", "/api/review/answer", { ...body, grade: 7 })).status).toBe(400);

    const undo = await call("POST", "/api/review/undo");
    expect(undo.json).toEqual({ ok: true, cardId: first.card.id, deckId: "d_a", reviewId: body.reviewId });
    const forced = await call("GET", `/api/review/queue?deck=d_a&card=${first.card.id}`);
    expect(forced.json.cards[0].card.id).toBe(first.card.id);
    expect(forced.json).toMatchObject({ nextLearningAt: null, wakeAt: null });

    // A review card answered since (Pass → due on a later day): a stale ?card= link no longer forces it.
    const rv = (forced.json.cards as { card: { id: string; version: number; type: string } }[]).find((x) => x.card.type === "review")!.card;
    expect((await call("POST", "/api/review/answer", { ...body, cardId: rv.id, version: rv.version, reviewId: ulid() })).status).toBe(200);
    const stale = await call("GET", `/api/review/queue?deck=d_a&card=${rv.id}`);
    expect(stale.json.cards.map((x: { card: { id: string } }) => x.card.id)).not.toContain(rv.id);

    // Undo with the reviewer's deck returns the queue led by the restored card, in the same response.
    calls.length = 0;
    const u = await call("POST", "/api/review/undo", { deck: "d_a", exclude: [rest[0].card.id], n: 3 });
    expect(u.json).toMatchObject({ ok: true, cardId: rv.id, deckId: "d_a" });
    expect(u.json.queue.cards.map((x: { card: { id: string } }) => x.card.id)).toEqual([rv.id, expect.any(String), expect.any(String)]);
    expect(u.json.queue.cards[1].card.id).not.toBe(rest[0].card.id);
  });

  it("a retried answer that buried the card reports buried/leech again", async () => {
    // Mortician only counts graduated cards, so take a review card.
    const q = await call("GET", "/api/review/queue?deck=d_a&n=12");
    const { card } = q.json.cards.find((x: { card: { type: string } }) => x.card.type === "review");
    for (let i = 0; i < 2; i++) await sql("INSERT INTO reviews (id, card_id, kind, rating, reviewed_at, source) VALUES (?, ?, 'review', 1, ?, 'web')", ulid(), card.id, Date.now() - 1000 * (i + 1));
    const body = { cardId: card.id, grade: 1, reviewId: ulid(), durationMs: 900, version: card.version, deck: "d_a", exclude: [], n: 2 };
    expect((await call("POST", "/api/review/answer", body)).json).toMatchObject({ ok: true, buried: true });
    expect((await call("POST", "/api/review/answer", body)).json).toMatchObject({ ok: true, duplicate: true, buried: true, leech: false });
  });

  it("marks learning cards with dueAt and says when the next one enters learn-ahead", async () => {
    await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, due_at, new_position, updated_at) SELECT 'lc1', note_id, 'd_b', 'learning', 'learning', ?, NULL, 0 FROM cards LIMIT 1", Date.now() + 3600_000);
    const q = await call("GET", "/api/review/queue?deck=d_b");
    expect(q.json.cards).toEqual([]);
    expect(q.json.wakeAt).toBe(q.json.nextLearningAt - 1200_000);
    await sql("UPDATE cards SET due_at = ? WHERE id = 'lc1'", Date.now() - 1000);
    const due = await call("GET", "/api/review/queue?deck=d_b");
    expect(due.json.cards[0].card).toMatchObject({ id: "lc1", type: "learning", dueAt: expect.any(Number) });
  });

  it("lists, reads and deletes notes", async () => {
    const list = await call("GET", "/api/notes?q=w1&limit=3");
    expect(list.json.results.length).toBeGreaterThan(0);
    const id = list.json.results[0].id;
    expect((await call("GET", `/api/notes/${id}`)).json).toMatchObject({ note: { id }, card: { noteId: id } });
    expect((await call("DELETE", `/api/notes/${id}`)).json).toEqual({ ok: true });
    expect((await call("GET", `/api/notes/${id}`)).status).toBe(404);
  });

  it("PATCH /api/notes/:id releases a held note when a shown field changes, as MCP update_note does", async () => {
    const id = (await call("GET", "/api/notes?q=w2&limit=1")).json.results[0].id;
    const patch = async (body: object) => (await call("PATCH", `/api/notes/${id}`, body)).json.note.aiInstructions;
    // The reviewer's ✦ Note sets it explicitly.
    expect(await patch({ ai_instructions: "Fix the audio" })).toBe("Fix the audio");
    // A bookkeeping-only save (the editor sends only changed fields) keeps the hold.
    expect(await patch({ tags: ["grammar"], source_url: "https://example.com" })).toBe("Fix the audio");
    // An explicit value wins over a content change.
    expect(await patch({ english: "fixed", ai_instructions: "Still: the audio" })).toBe("Still: the audio");
    // A content save releases it.
    expect(await patch({ explanation: "fixed" })).toBe("");
    expect(await patch({ ai_instructions: "Again" })).toBe("Again");
    expect(await patch({ pitch_accents: null })).toBe("");
  });

  it("serves the heatmap and the stats page in 2 D1 round trips each, and checks their parameters", async () => {
    calls.length = 0;
    const h = await call("GET", "/api/stats/heatmap");
    expect(h.status).toBe(200);
    expect(h.json.counts).toHaveLength(112);
    expect(h.json.from).toBe(h.json.today - 111);
    expect(trips()).toBeLessThanOrEqual(2);

    calls.length = 0;
    const st = await call("GET", "/api/stats?deck=d_a&days=30");
    expect(st.status).toBe(200);
    expect(st.json).toMatchObject({ deck: "d_a", period: 30, decks: [{ id: "d_a", name: "A" }, { id: "d_b", name: "B" }] });
    expect(st.json.futureDue.days).toHaveLength(31);
    expect(trips()).toBeLessThanOrEqual(2);

    expect((await call("GET", "/api/stats?days=12")).status).toBe(400);
    expect((await call("GET", "/api/stats/heatmap?days=2")).status).toBe(400);
    expect((await call("GET", "/api/stats?deck=nope&days=0")).status).toBe(404);
    expect((await call("GET", "/api/stats", undefined, { cookie: "" })).status).toBe(401);
  });

  it("ends the session on logout", async () => {
    const out = await call("POST", "/api/logout");
    expect(out.headers.get("set-cookie")).toMatch(/^ca_session=; .*Expires=Thu, 01 Jan 1970/);
    expect((await call("GET", "/api/me")).status).toBe(401);
  });
});
