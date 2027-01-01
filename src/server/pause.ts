import { HttpError } from "./errors";

// Writes paused, for moving the database (WRITES_PAUSED = "1" in wrangler.jsonc). Every request that could write is
// refused before it starts, and the database binding refuses any write statement a read still makes (the queue's unbury,
// a feed refresh). 429 and not 503: the reviewer keeps an answer refused with 429 for as long as it takes, but drops it
// after a few 5xx. The other savers (positions, what was heard) keep theirs on any error.

export const PAUSED_MESSAGE = "Tango is moving to a new database for a few minutes. Nothing is lost; try again soon.";
const RETRY_AFTER_SECS = 60;

type Paused = { WRITES_PAUSED?: string };
export const writesPaused = (env: object): boolean => (env as Paused).WRITES_PAUSED === "1";

export const pausedResponse = () => Response.json({ error: PAUSED_MESSAGE }, { status: 429, headers: { "retry-after": String(RETRY_AFTER_SECS) } });

/** Only plain SELECTs (WITH … SELECT included) and PRAGMA reads pass; anything else counts as a write. */
export const isRead = (sql: string): boolean => {
  const s = sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "");
  if (/^with\b/i.test(s)) return !/\b(?:insert|update|delete|replace)\b/i.test(s);
  return /^(?:select|pragma\s+table_info)\b/i.test(s);
};

const readOnly = (d: D1Database): D1Database =>
  new Proxy(d, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          if (!isRead(sql)) throw new HttpError(429, PAUSED_MESSAGE);
          return target.prepare(sql);
        };
      if (key === "exec" || key === "withSession" || key === "dump") return () => { throw new HttpError(429, PAUSED_MESSAGE); };
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

/** The env a request runs with: as given, or with read-only databases while writes are paused. */
export function pausable(e: CloudflareEnv): CloudflareEnv {
  if (!writesPaused(e)) return e;
  return { ...e, DB: readOnly(e.DB) };
}
