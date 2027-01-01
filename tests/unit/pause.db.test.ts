import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "@/worker/index";
import { isRead } from "@/server/pause";
import { CRT, startD1, type D1Proxy } from "./support/d1";

// WRITES_PAUSED: the database is being moved, so nothing may reach it but reads.
const ORIGIN = "https://tango.test";
let proxy: D1Proxy;
let paused: CloudflareEnv;
let cookie = "";

const call = (env: CloudflareEnv, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { cookie, ...(method === "GET" ? {} : { origin: ORIGIN, "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }) as unknown as Parameters<typeof worker.fetch>[0],
    env,
    proxy.ctx as unknown as ExecutionContext,
  );
/** Every row of every table, to prove nothing changed. */
const everything = async (DB: D1Database) => {
  const { results } = await DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").all<{ name: string }>();
  return JSON.stringify(await Promise.all(results.map(async (t) => [t.name, (await DB.prepare(`SELECT * FROM "${t.name}"`).all()).results])));
};

beforeAll(async () => {
  proxy = await startD1({ serverEnv: false });
  await proxy.env.DB.batch([
    proxy.env.DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    proxy.env.DB.prepare("INSERT INTO settings VALUES ('reminder', '{\"on\":true,\"time\":\"00:00\"}')"),
  ]);
  paused = { ...proxy.env, WRITES_PAUSED: "1" } as unknown as CloudflareEnv;
  const res = await call(proxy.env, "POST", "/api/login", { password: "local-dev-password" });
  cookie = res.headers.get("set-cookie")!.split(";")[0];
}, 60_000);
afterAll(() => proxy?.dispose());

describe("writes paused", () => {
  it("refuses every write with 429, so the phone keeps it and sends it later", async () => {
    const before = await everything(proxy.env.DB);
    for (const [m, p, h] of [
      ["POST", "/api/review/answer"], ["POST", "/api/heard"], ["PUT", "/api/listen/progress"], ["POST", "/api/login"], ["PATCH", "/api/settings"],
      ["DELETE", "/api/notes/x"], ["PUT", "/api/upload/audio/x/1.mp3"], ["POST", "/api/mcp", { authorization: `Bearer ${proxy.env.MCP_TOKEN}` }],
      ["POST", "/api/admin/books", { authorization: `Bearer ${proxy.env.ADMIN_TOKEN}` }],
    ] as [string, string, Record<string, string>?][]) {
      const res = await call(paused, m, p, {}, h);
      expect([m, p, res.status]).toEqual([m, p, 429]);
      expect(res.headers.get("retry-after")).toBe("60");
    }
    expect(await everything(proxy.env.DB)).toBe(before);
  });

  it("still answers reads, and refuses a read that would write (the queue's unbury)", async () => {
    expect((await call(paused, "GET", "/api/me")).status).toBe(200);
    expect((await call(paused, "GET", "/api/decks")).status).toBe(429);
    expect((await call(proxy.env, "GET", "/api/decks")).status).toBe(200);
  });

  it("the 5-minute reminder does nothing", async () => {
    let touched = false;
    const spy = new Proxy(paused, { get: (t, k) => ((touched ||= k === "DB"), Reflect.get(t, k)) });
    await worker.scheduled!({} as ScheduledController, spy);
    expect(touched).toBe(false);
  });

  it("is off by default: writes work", async () => {
    expect((await call(proxy.env, "PATCH", "/api/settings", { offlineApp: false })).status).toBe(200);
  });

  it("tells reads from writes", () => {
    for (const q of ["SELECT 1", "  -- note\n select 1", "WITH x AS (SELECT 1) SELECT * FROM x", "/* a */ SELECT 1"]) expect([q, isRead(q)]).toEqual([q, true]);
    for (const q of ["UPDATE cards SET x = 1", "-- a\nINSERT INTO x VALUES (1)", "WITH x AS (SELECT 1) DELETE FROM y", "DROP TABLE x", "PRAGMA foreign_keys = OFF", "REPLACE INTO x VALUES (1)"]) expect([q, isRead(q)]).toEqual([q, false]);
  });
});
