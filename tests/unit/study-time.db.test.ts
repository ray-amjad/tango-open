import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { loadSettings } from "@/server/study";
import { MAX_SESSION_MS, recordStudyTime, studyToday } from "@/server/studyTime";
import { DAY_MS, dayStartMs, dayNumber } from "@/lib/time";

// The Daily session's minutes (study_sessions) in an in-memory D1: totals not deltas, the 04:00 day, and the web API.
const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");
const MIN = 60_000;
// 10:00 on some app day, so ±hours stay on that day.
const DAY = dayNumber(Date.now(), CRT);
const AT = dayStartMs(DAY, CRT) + 6 * 3600_000;

let proxy: D1Proxy;
let cookie = "";

async function call(method: string, p: string, body?: object) {
  return worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { origin: ORIGIN, "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }) as unknown as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
}

beforeAll(async () => {
  proxy = await startD1();
  await proxy.env.DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)).run();
  const login = await call("POST", "/api/login", { password: PASSWORD });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

describe("study time", () => {
  it("keeps a session's largest total, so a resend or a late older total never lowers it", async () => {
    const s = await loadSettings(db());
    const id = ulid();
    await recordStudyTime(db(), s, { id, ms: 5 * MIN, cards: 10 }, AT);
    await recordStudyTime(db(), s, { id, ms: 5 * MIN, cards: 10 }, AT + 1000); // resend
    const t = await recordStudyTime(db(), s, { id, ms: 3 * MIN, cards: 6 }, AT + 2000); // older total, late
    expect(t).toMatchObject({ ms: 5 * MIN, cards: 10, goalMs: 20 * MIN });
    expect((await recordStudyTime(db(), s, { id, ms: 9 * MIN, cards: 18 }, AT + 3000)).ms).toBe(9 * MIN);
  });

  it("sums today's sessions (two devices), keeps a session on the day it started, and ignores other days", async () => {
    const s = await loadSettings(db());
    const before = (await studyToday(db(), s, AT)).ms;
    await recordStudyTime(db(), s, { id: ulid(), ms: 7 * MIN, cards: 3 }, AT + 3600_000); // the desktop, later
    await recordStudyTime(db(), s, { id: ulid(), ms: 30 * MIN, cards: 3 }, AT - DAY_MS); // yesterday
    // Started at 03:50 (yesterday's app day): its later totals stay there.
    const late = ulid();
    await recordStudyTime(db(), s, { id: late, ms: MIN, cards: 1 }, dayStartMs(DAY, CRT) - 10 * MIN);
    await recordStudyTime(db(), s, { id: late, ms: 15 * MIN, cards: 9 }, dayStartMs(DAY, CRT) + 5 * MIN);
    expect((await studyToday(db(), s, AT)).ms).toBe(before + 7 * MIN);
  });

  it("caps one session's time", async () => {
    const s = await loadSettings(db());
    const id = ulid();
    await recordStudyTime(db(), s, { id, ms: MAX_SESSION_MS + 5 * MIN, cards: 1 }, AT - 2 * DAY_MS);
    const row = await proxy.env.DB.prepare("SELECT ms FROM study_sessions WHERE id = ?").bind(id).first<{ ms: number }>();
    expect(row?.ms).toBe(MAX_SESSION_MS);
  });

  it("serves the web API behind the session", async () => {
    const id = ulid();
    const post = await call("POST", "/api/study/time", { id, ms: 2 * MIN, cards: 4 });
    expect(post.status).toBe(200);
    const today = (await (await call("GET", "/api/study/today")).json()) as { ms: number; goalMs: number };
    expect(today.goalMs).toBe(20 * MIN);
    expect(today.ms).toBeGreaterThanOrEqual(2 * MIN);
    expect((await call("POST", "/api/study/time", { id: "short", ms: 1 })).status).toBe(400);
    expect((await call("POST", "/api/study/time", { id, ms: -1 })).status).toBe(400);
    const saved = cookie;
    cookie = "";
    expect((await call("GET", "/api/study/today")).status).toBe(401);
    cookie = saved;
  });
});
