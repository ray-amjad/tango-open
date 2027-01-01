import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "@/server/mcp";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { interleave, markUntil, revisitDueAt, revisitView, shadowQueue } from "@/server/shadow";
import { loadSettings } from "@/server/study";
import { dayNumber, dayStartMs, DAY_MS } from "@/lib/time";

// Shadow mode's picker on an in-memory D1: Fresh (known cards, never kept, not marked), Revisit (derived from kept
// takes on the 1 / 4 / 10 / 30 day ladder, next day when flagged), Mix (a revisit in every third slot), the marks
// endpoints, and the Revisit page. Nothing here may write to cards or reviews.
const NOW = Date.now();
const TODAY = dayNumber(NOW, CRT);
/** Noon-ish (Japan) on `daysAgo` days before today. */
const at = (daysAgo: number) => dayStartMs(TODAY - daysAgo, CRT) + 8 * 3600_000;
const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");

let proxy: D1Proxy;
let cookie = "";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(method: string, p: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { cookie, ...(method !== "GET" ? { origin: ORIGIN } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }) as unknown as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
  return { status: res.status, headers: res.headers, json: (await res.json().catch(() => null)) as Json };
}
const rows = (q: string, ...b: unknown[]) => proxy.env.DB.prepare(q).bind(...b).all<Json>().then((r) => r.results);
const ids = (q: { cards: { note: { id: string } }[] }) => q.cards.map((c) => c.note.id);
const settings = () => loadSettings(db());

// Notes, all with sentence audio unless said otherwise. k*: known review cards (interval ≥ 7) never kept → Fresh.
const NOTES: [id: string, deck: string, type: string, queue: string, ivl: number, extra?: { audio?: null; ai?: string }][] = [
  ["k1", "d_a", "review", "review", 10],
  ["k2", "d_b", "review", "review", 30],
  ["k3", "d_a", "review", "buried", 8], // buried today, still known
  ["y1", "d_a", "review", "review", 3], // young: not known yet
  ["nw", "d_a", "new", "new", 0],
  ["rl", "d_a", "relearning", "learning", 10], // lapsed: not known
  ["na", "d_a", "review", "review", 10, { audio: null }],
  ["ns", "d_a", "review", "suspended", 10],
  ["kh", "d_a", "review", "review", 10, { ai: "fix it" }],
  ["mk", "d_a", "review", "review", 10], // skipped "not now" today
  // Kept before → Revisit, known or not.
  ["r1", "d_a", "review", "review", 10], // kept once, 2 days ago → due (1 day)
  ["r2", "d_b", "review", "review", 10], // kept twice, latest 1 day ago → back in 3 days (4)
  ["r3", "d_a", "review", "review", 2], // kept 3×, latest 2 days ago, Claude flagged it → due (next day)
  ["r4", "d_b", "review", "review", 2], // kept 3×, latest 9 days ago → tomorrow (10); young card, still Revisit
  ["r5", "d_b", "review", "review", 10], // kept 4×, latest 20 days ago → in 10 days (30; the old 10-day top step would make it due)
  ["g1", "d_a", "review", "review", 10], // kept once, then "Got it"
];

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  let take = 0;
  const rec = (note: string, daysAgo: number, f: { drill?: boolean; reviewed?: boolean; text?: string } = {}) =>
    DB.prepare(
      "INSERT INTO recordings (id, note_id, key, content_type, bytes, duration_ms, take, speed, mode, source, created_at, feedback_text, drill, reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).bind(`rec_${++take}`, note, `rec/${note}-${take}.webm`, "audio/webm", 100, 2000, 1, 1, "overlap", "fresh", at(daysAgo) + take, f.text ?? "", f.drill ? 1 : 0, f.reviewed || f.drill ? at(daysAgo) + 1000 + take : null);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_a','Core','dc_1',0), ('d_b','Mined','dc_1',1)"),
    ...NOTES.flatMap(([id, deck, type, queue, ivl, extra]) => [
      DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, sentence_audio_key, ai_instructions, created_at, updated_at) VALUES (?,?,?,?,?,?,0,0)").bind(
        id,
        `語${id}`,
        "ご",
        `<b>語${id}</b>の文`,
        extra?.audio === null ? null : `media/${id}.mp3`,
        extra?.ai ?? "",
      ),
      DB.prepare("INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, reps, updated_at) VALUES (?,?,?,?,?,?,?,3,0)").bind(`c_${id}`, id, deck, type, queue, TODAY + 5, ivl),
    ]),
    rec("r1", 2, { reviewed: true, text: "Good rhythm." }),
    rec("r2", 6),
    rec("r2", 1),
    rec("r3", 9),
    rec("r3", 5, { reviewed: true }),
    rec("r3", 2, { drill: true, text: "Pitch drops late." }),
    rec("r4", 20),
    rec("r4", 15),
    rec("r4", 9),
    rec("r5", 60),
    rec("r5", 50),
    rec("r5", 40),
    rec("r5", 20),
    rec("g1", 3),
    DB.prepare("INSERT INTO shadow_marks (note_id, kind, until_at, created_at) VALUES ('mk','not_now',?,?), ('g1','graduated',NULL,?)").bind(dayStartMs(TODAY + 1, CRT), NOW - 1000, NOW - 2000),
  ]);
  const login = await call("POST", "/api/login", { password: PASSWORD });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

describe("pure rules", () => {
  it("the Revisit ladder: 1, 4, 10, then every 30 days after the latest keep, at the rollover; next day when flagged", () => {
    const last = at(0);
    expect(revisitDueAt(1, last, false, CRT)).toBe(dayStartMs(TODAY + 1, CRT));
    expect(revisitDueAt(2, last, false, CRT)).toBe(dayStartMs(TODAY + 4, CRT));
    expect(revisitDueAt(3, last, false, CRT)).toBe(dayStartMs(TODAY + 10, CRT));
    expect(revisitDueAt(4, last, false, CRT)).toBe(dayStartMs(TODAY + 30, CRT));
    expect(revisitDueAt(7, last, false, CRT)).toBe(dayStartMs(TODAY + 30, CRT));
    expect(revisitDueAt(7, last, true, CRT)).toBe(dayStartMs(TODAY + 1, CRT));
    expect(revisitDueAt(3, last, true, CRT)).toBe(dayStartMs(TODAY + 1, CRT));
    // Kept at 03:00 (before the 04:00 rollover) counts as the day before.
    expect(revisitDueAt(1, dayStartMs(TODAY, CRT) - 3600_000, false, CRT)).toBe(dayStartMs(TODAY, CRT));
  });

  it("marks: not now is the next rollover, too hard 14 days, the rest forever", () => {
    expect(markUntil("not_now", NOW, CRT)).toBe(dayStartMs(TODAY + 1, CRT));
    expect(markUntil("too_hard", NOW, CRT)).toBe(dayStartMs(TODAY + 14, CRT));
    for (const k of ["never", "bad_audio", "easy", "graduated"] as const) expect(markUntil(k, NOW, CRT)).toBeNull();
  });

  it("mix puts a revisit in every third slot and fills from whichever pool is left", () => {
    expect(interleave(["f1", "f2", "f3", "f4", "f5"], ["r1", "r2"], 7)).toEqual(["f1", "r1", "f2", "f3", "r2", "f4", "f5"]);
    expect(interleave(["f1"], ["r1", "r2", "r3"], 10)).toEqual(["f1", "r1", "r2", "r3"]);
    expect(interleave(["f1", "f2", "f3"], [], 2)).toEqual(["f1", "f2"]);
    expect(interleave([], ["r1"], 5)).toEqual(["r1"]);
  });
});

describe("shadow queue", () => {
  it("fresh: known cards with audio, never kept, not marked, random; deck filter; counts", async () => {
    const before = await rows("SELECT (SELECT COUNT(*) FROM reviews) AS r, (SELECT group_concat(version || queue || due_day) FROM cards) AS v, (SELECT COUNT(*) FROM shadow_marks) AS m");
    const all = await call("GET", "/api/shadow/queue?pool=fresh&n=50");
    expect(all.status).toBe(200);
    expect(ids(all.json).sort()).toEqual(["k1", "k2", "k3"]);
    expect(all.json.counts).toEqual({ fresh: 3, revisit: 2 });
    expect(all.json.cards.every((c: Json) => c.kind === "fresh" && c.history === null)).toBe(true);
    expect(all.json.cards.find((c: Json) => c.note.id === "k2")).toMatchObject({ card: { id: "c_k2", deckId: "d_b" }, deckName: "Mined", note: { sentenceAudioUrl: "/m/media/k2.mp3" } });
    const deck = await call("GET", "/api/shadow/queue?pool=fresh&deck=d_b");
    expect(ids(deck.json)).toEqual(["k2"]);
    expect(deck.json.counts).toEqual({ fresh: 1, revisit: 0 });
    expect(ids((await call("GET", "/api/shadow/queue?pool=fresh&n=1")).json)).toHaveLength(1);
    // Random order: across a few draws more than one note leads.
    const leads = new Set<string>();
    for (let i = 0; i < 20 && leads.size < 2; i++) leads.add(ids((await call("GET", "/api/shadow/queue?pool=fresh")).json)[0]);
    expect(leads.size).toBeGreaterThan(1);
    expect(await rows("SELECT (SELECT COUNT(*) FROM reviews) AS r, (SELECT group_concat(version || queue || due_day) FROM cards) AS v, (SELECT COUNT(*) FROM shadow_marks) AS m")).toEqual(before);
  });

  it("revisit: due by the ladder or a flag, most overdue first, with last time's feedback and take", async () => {
    const r = await call("GET", "/api/shadow/queue?pool=revisit");
    // r1 (kept once, 2 days ago) and r3 (flagged, latest keep 2 days ago): both due since yesterday's rollover.
    expect(ids(r.json).sort()).toEqual(["r1", "r3"]);
    const r3 = r.json.cards.find((c: Json) => c.note.id === "r3");
    expect(r3).toMatchObject({ kind: "revisit", history: { times: 3, flagged: true, feedbackText: "Pitch drops late.", lastTakeUrl: "/m/rec/r3-6.webm" } });
    expect(r3.history.lastAt).toBe(at(2) + 6);
    const r1 = r.json.cards.find((c: Json) => c.note.id === "r1");
    expect(r1.history).toMatchObject({ times: 1, flagged: false, feedbackText: "Good rhythm.", dueAt: dayStartMs(TODAY - 1, CRT) });
    expect(ids((await call("GET", "/api/shadow/queue?pool=revisit&deck=d_b")).json)).toEqual([]);
  });

  it("mix: fresh with a due revisit in the second and fifth slots", async () => {
    const m = await call("GET", "/api/shadow/queue?pool=mix&n=10");
    expect(m.json.cards.map((c: Json) => c.kind)).toEqual(["fresh", "revisit", "fresh", "fresh", "revisit"]);
    expect(ids(m.json).sort()).toEqual(["k1", "k2", "k3", "r1", "r3"]);
    expect((await call("GET", "/api/shadow/queue")).json.cards).toHaveLength(5); // mix is the default
  });

  it("time moves on: the not-now skip lapses at the rollover, and the ladder brings more back", async () => {
    const s = await settings();
    const tomorrow = dayStartMs(TODAY + 1, CRT) + 3600_000;
    const fresh = await shadowQueue(db(), s, { pool: "fresh", n: 50 }, tomorrow);
    expect(ids(fresh).sort()).toEqual(["k1", "k2", "k3", "mk"]);
    // r4 (10 days after a keep 9 days ago) is due tomorrow; g1 graduated never comes back; r2 not before day +3.
    expect(ids(await shadowQueue(db(), s, { pool: "revisit" }, tomorrow)).sort()).toEqual(["r1", "r3", "r4"]);
    expect(ids(await shadowQueue(db(), s, { pool: "revisit" }, dayStartMs(TODAY + 3, CRT) + 1)).sort()).toEqual(["r1", "r2", "r3", "r4"]);
  });

  it("?note= serves that one note from any deck, marked or not, tagged by its history", async () => {
    expect((await call("GET", "/api/shadow/queue?note=g1")).json.cards).toMatchObject([{ card: { id: "c_g1" }, kind: "revisit", history: { times: 1 } }]);
    expect((await call("GET", "/api/shadow/queue?note=y1&deck=d_x")).json.cards).toMatchObject([{ card: { id: "c_y1" }, kind: "fresh", history: null }]);
    expect((await call("GET", "/api/shadow/queue?note=na")).json.cards).toEqual([]); // no audio: nothing to shadow
  });

  it("refuses a bad pool or n, and needs a session", async () => {
    expect((await call("GET", "/api/shadow/queue?pool=due")).status).toBe(400);
    expect((await call("GET", "/api/shadow/queue?n=0")).status).toBe(400);
    const saved = cookie;
    cookie = "";
    expect((await call("GET", "/api/shadow/queue")).status).toBe(401);
    expect((await call("GET", "/api/shadow/revisit")).status).toBe(401);
    expect((await call("PUT", "/api/shadow/marks/k1", { kind: "easy" })).status).toBe(401);
    cookie = saved;
  });
});

describe("marks and the Revisit page", () => {
  it("lists back today, coming back, skipped and graduated", async () => {
    const r = await call("GET", "/api/shadow/revisit");
    expect(r.status).toBe(200);
    expect(r.json.due.map((x: Json) => x.noteId).sort()).toEqual(["r1", "r3"]);
    expect(r.json.soon.map((x: Json) => x.noteId)).toEqual(["r4", "r2", "r5"]); // soonest first
    expect(r.json.soon[2]).toMatchObject({ history: { times: 4, dueAt: dayStartMs(TODAY + 10, CRT) } });
    expect(r.json.soon[1]).toMatchObject({ deckName: "Mined", wordForm: "語r2", sentenceText: "語r2の文", history: { times: 2, dueAt: dayStartMs(TODAY + 3, CRT) } });
    expect(r.json.skipped).toMatchObject([{ noteId: "mk", history: null, mark: { kind: "not_now", untilAt: dayStartMs(TODAY + 1, CRT) } }]);
    expect(r.json.graduated).toMatchObject([{ noteId: "g1", history: { times: 1 }, mark: { kind: "graduated", untilAt: null } }]);
  });

  it("PUT skips with a reason (leaves Fresh/Revisit), DELETE undoes it, Got it graduates", async () => {
    const put = await call("PUT", "/api/shadow/marks/k1", { kind: "too_hard" });
    expect(put.status).toBe(200);
    expect(put.json.mark).toMatchObject({ noteId: "k1", kind: "too_hard", untilAt: dayStartMs(TODAY + 14, CRT) });
    expect(ids((await call("GET", "/api/shadow/queue?pool=fresh")).json)).not.toContain("k1");
    // A second mark replaces the first.
    expect((await call("PUT", "/api/shadow/marks/k1", { kind: "bad_audio" })).json.mark).toMatchObject({ kind: "bad_audio", untilAt: null });
    expect(await rows("SELECT kind FROM shadow_marks WHERE note_id = 'k1'")).toEqual([{ kind: "bad_audio" }]);
    expect((await call("GET", "/api/shadow/revisit")).json.skipped.map((x: Json) => x.noteId)).toEqual(["k1", "mk"]);
    expect((await call("DELETE", "/api/shadow/marks/k1")).json).toEqual({ removed: true });
    expect((await call("DELETE", "/api/shadow/marks/k1")).json).toEqual({ removed: false });
    expect(ids((await call("GET", "/api/shadow/queue?pool=fresh")).json)).toContain("k1");

    await call("PUT", "/api/shadow/marks/r1", { kind: "graduated" });
    expect(ids((await call("GET", "/api/shadow/queue?pool=revisit")).json)).toEqual(["r3"]);
    const view = (await call("GET", "/api/shadow/revisit")).json;
    expect(view.graduated.map((x: Json) => x.noteId)).toEqual(["r1", "g1"]);
    expect(view.due.map((x: Json) => x.noteId)).toEqual(["r3"]);
    await call("DELETE", "/api/shadow/marks/r1");
  });

  it("refuses an unknown kind, an unknown or deleted note, and a foreign origin", async () => {
    expect((await call("PUT", "/api/shadow/marks/k1", { kind: "later" })).status).toBe(400);
    expect((await call("PUT", "/api/shadow/marks/nope", { kind: "easy" })).status).toBe(404);
    await proxy.env.DB.prepare("UPDATE notes SET deleted_at = ? WHERE id = 'k3'").bind(NOW).run();
    expect((await call("PUT", "/api/shadow/marks/k3", { kind: "easy" })).status).toBe(404);
    expect(ids((await call("GET", "/api/shadow/queue?pool=fresh")).json)).not.toContain("k3");
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/shadow/marks/k1`, { method: "PUT", headers: { cookie, origin: "https://evil.test", "content-type": "application/json" }, body: '{"kind":"easy"}' }) as unknown as Parameters<typeof worker.fetch>[0],
      proxy.env,
      proxy.ctx as unknown as ExecutionContext,
    );
    expect(res.status).toBe(403);
  });

  it("a kept take moves a sentence from Fresh to Revisit, back the next day", async () => {
    const s = await settings();
    await proxy.env.DB.prepare(
      "INSERT INTO recordings (id, note_id, key, content_type, bytes, duration_ms, take, speed, mode, source, created_at) VALUES ('rec_k2','k2','rec/k2.webm','audio/webm',100,2000,1,1,'overlap','fresh',?)",
    )
      .bind(NOW)
      .run();
    expect(ids(await shadowQueue(db(), s, { pool: "fresh", n: 50 }, NOW))).not.toContain("k2");
    const view = await revisitView(db(), s, NOW);
    expect(view.soon.find((x) => x.noteId === "k2")?.history).toMatchObject({ times: 1, dueAt: dayStartMs(TODAY + 1, CRT), feedbackText: "" });
    expect(ids(await shadowQueue(db(), s, { pool: "revisit" }, NOW + DAY_MS + 1))).toContain("k2");
  });
});

describe("list_shadow_marks (MCP)", () => {
  it("lists bad-audio skips by default, newest first, with the note and card; other kinds, expired and deleted on request or never; writes nothing", async () => {
    const server = buildMcpServer(db);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const list = async (args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name: "list_shadow_marks", arguments: args });
      const text = (r.content as { text: string }[])[0].text;
      if (r.isError) throw new Error(text);
      return JSON.parse(text) as Json;
    };
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare("UPDATE notes SET deleted_at = ? WHERE id = 'k3'").bind(NOW),
      DB.prepare(
        "INSERT INTO shadow_marks (note_id, kind, until_at, created_at) VALUES ('k1','bad_audio',NULL,?1), ('k2','bad_audio',NULL,?2), ('y1','not_now',?3,?4), ('k3','bad_audio',NULL,?2)",
      ).bind(NOW - 500, NOW - 100, NOW - 1000, NOW - 90_000_000),
    ]);
    const before = await rows("SELECT * FROM shadow_marks ORDER BY note_id");
    try {
      const bad = await list();
      expect(bad.results.map((x: Json) => x.note_id)).toEqual(["k2", "k1"]); // k3 is deleted
      expect(bad.results[0]).toEqual({
        note_id: "k2",
        word_form: "語k2",
        reading: "ご",
        sentence: "語k2の文",
        sentence_audio_key: "media/k2.mp3",
        kind: "bad_audio",
        created_at: new Date(NOW - 100).toISOString(),
        until_at: null,
        active: true,
        card: { id: "c_k2", deck_id: "d_b", deck_name: "Mined", queue: "review" },
      });
      const all = await list({ kind: "all" });
      expect(all.results.map((x: Json) => x.note_id).sort()).toEqual(["g1", "k1", "k2", "mk"]); // y1's not now has run out
      const expired = await list({ kind: "not_now", include_expired: true });
      expect(expired.results.map((x: Json) => [x.note_id, x.active])).toEqual([["mk", true], ["y1", false]]);
      expect((await list({ limit: 1 })).count).toBe(1);
      const refused = await client.callTool({ name: "list_shadow_marks", arguments: { kind: "later" } });
      expect(refused.isError).toBe(true);
      expect(await rows("SELECT * FROM shadow_marks ORDER BY note_id")).toEqual(before);
    } finally {
      await DB.prepare("DELETE FROM shadow_marks WHERE note_id IN ('k1','k2','y1','k3')").run();
      await client.close();
    }
  });
});
