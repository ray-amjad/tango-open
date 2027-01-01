import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { getPlatformProxy } from "wrangler";
import { setEnv } from "@/server/env";

export const ROOT = path.resolve(__dirname, "../../..");
/** The collection's creation instant (a 04:00 rollover in Japan time) every DB test seeds `settings.crt_ms` with. */
export const CRT = 1698001200000;

export type D1Proxy = Awaited<ReturnType<typeof getPlatformProxy<CloudflareEnv>>>;

/** An in-memory D1 + R2 (wrangler's platform proxy, nothing persisted) with every drizzle/ migration applied, set as
 *  the server's env. Dispose it in afterAll. `serverEnv: false` leaves the server's env unset, for tests that go
 *  through the Worker's own withEnv: a code path that escapes it then throws instead of using this proxy. */
export async function startD1({ serverEnv = true }: { serverEnv?: boolean } = {}): Promise<D1Proxy> {
  const proxy = await getPlatformProxy<CloudflareEnv>({ configPath: path.join(ROOT, "wrangler.jsonc"), persist: false, remoteBindings: false });
  // Tests write, also while production is paused: they must pass on the very commit that turns the pause on.
  (proxy.env as { WRITES_PAUSED: string }).WRITES_PAUSED = "";
  // A developer's .dev.vars may turn local uploads on; the tests check the presigned R2 URLs a deployment hands out.
  delete (proxy.env as unknown as Record<string, unknown>).LOCAL_UPLOADS;
  if (serverEnv) setEnv(proxy.env);
  const dir = path.join(ROOT, "drizzle");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(path.join(dir, f), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await proxy.env.DB.prepare(stmt).run();
    }
  }
  return proxy;
}
