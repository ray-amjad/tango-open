// Listen > Passive routes, mounted at /api/passive (src/worker/index.ts). Every one needs a session and the setting on.
import { Hono, type Context } from "hono";
import { requireApiSession } from "@/server/auth";
import { db } from "@/server/env";
import { HttpError } from "@/server/errors";
import { nextStops, partSound, passiveToday, skipPart } from "@/server/passive";
import { loadSettings } from "@/server/study";
import { idParam, parseRange } from "./listen";

type Env = { Bindings: CloudflareEnv };
export const passive = new Hono<Env>();

async function on(c: Context<Env>) {
  const d = db();
  const [, s] = await Promise.all([requireApiSession(c.req.raw), loadSettings(d)]);
  if (!s.passive) throw new HttpError(404, "Passive listening is off");
  return { d, s };
}

const MAX_ON_ROAD = 200;
passive.get("/next", async (c) => {
  const { d } = await on(c);
  const exclude = (c.req.query("exclude") ?? "").split(",").filter(Boolean).slice(-MAX_ON_ROAD).map((x) => idParam(x, "exclude"));
  // The last stops on the road, as kind:item, with a ! after an old one.
  const before = (c.req.queries("before") ?? []).slice(-3).map((b) => ({ source: b.replace(/!$/, ""), old: b.endsWith("!") }));
  return c.json({ stops: await nextStops(d, { n: 10, exclude, before }) });
});

passive.get("/today", async (c) => {
  const { d, s } = await on(c);
  return c.json(await passiveToday(d, s));
});

passive.post("/parts/:id/skip", async (c) => {
  const { d, s } = await on(c);
  await skipPart(d, s, idParam(c.req.param("id"), "id"));
  return c.json({ ok: true });
});

passive.on(["GET", "HEAD"], "/audio/:id", async (c) => {
  const { d } = await on(c);
  const { body, type } = await partSound(d, idParam(c.req.param("id"), "id"));
  const range = parseRange(c.req.header("range"), body.size);
  const headers = new Headers({ "accept-ranges": "bytes", "cache-control": "private, max-age=3600" });
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${body.size}`);
    return Response.json({ error: "Range not satisfiable" }, { status: 416, headers });
  }
  headers.set("content-type", type);
  headers.set("content-length", String(range ? range.length : body.size));
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${body.size}`);
  const send = c.req.method === "HEAD" ? null : range ? body.slice(range.offset, range.offset + range.length) : body;
  return new Response(send, { status: range ? 206 : 200, headers });
});
