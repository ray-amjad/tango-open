import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@/db/schema";

// The Worker runs each request inside `withEnv`, so server code can reach its bindings without threading them
// through every call. Tests (and scripts) outside a request set a fallback with `setEnv`.
const store = new AsyncLocalStorage<CloudflareEnv>();
let fallback: CloudflareEnv | undefined;

export const withEnv = <T>(e: CloudflareEnv, fn: () => T): T => store.run(e, fn);
export const setEnv = (e: CloudflareEnv) => void (fallback = e);

export function env(): CloudflareEnv {
  const e = store.getStore() ?? fallback;
  if (!e) throw new Error("env() called outside a request");
  return e;
}

export function db() {
  return drizzle(env().DB, { schema });
}

export type Db = ReturnType<typeof db>;

type SecretName = "GEMINI_API_KEY" | "APP_PASSWORD_HASH" | "SESSION_SECRET" | "MCP_TOKEN" | "ADMIN_TOKEN" | "R2_ACCESS_KEY_ID" | "R2_SECRET_ACCESS_KEY" | "R2_ACCOUNT_ID" | "R2_BUCKET_NAME";

/** A required secret/var; fails loudly with the name so a forgotten secret is obvious. */
export function secret(name: SecretName): string {
  const v = (env() as unknown as Record<string, string | undefined>)[name];
  if (!v) throw new Error(`${name} is not set on this Worker (SETUP.md: .dev.vars locally, wrangler secret put when deployed)`);
  return v;
}
