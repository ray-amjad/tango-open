import { eq, sql } from "drizzle-orm";
import { loginAttempts, sessions } from "@/db/schema";
import { DAY_MS } from "@/lib/time";
import { db, secret } from "./env";
import { HttpError } from "./errors";
import { hmac, randomId, timingSafeEqualStr, verifyPassword } from "./crypto";

export const SESSION_COOKIE = "ca_session";
const SESSION_DAYS = 90;
const LOCKOUT_WINDOW_MS = 15 * 60_000;
const LOCKOUT_MAX = 10;

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1];
  return raw === undefined ? undefined : safeDecode(raw);
}

const sessionCookie = (value: string, expires: Date) =>
  `${SESSION_COOKIE}=${value}; Path=/; Expires=${expires.toUTCString()}; HttpOnly; Secure; SameSite=Lax`;

/** Session id from a cookie value, or null if the signature or session is invalid/expired. */
async function sessionFromCookie(value: string | undefined): Promise<string | null> {
  if (!value) return null;
  const [id, sig] = value.split(".");
  if (!id || !sig || !timingSafeEqualStr(sig, await hmac(secret("SESSION_SECRET"), id))) return null;
  const row = await db().query.sessions.findFirst({ where: eq(sessions.id, id) });
  return row && row.expiresAt > Date.now() ? id : null;
}

export const currentSession = (req: Request) => sessionFromCookie(readCookie(req, SESSION_COOKIE));

/** Writes must come from our own pages: reject a missing or foreign Origin. */
function checkOrigin(req: Request) {
  if (req.method === "GET" || req.method === "HEAD") return;
  const origin = req.headers.get("origin");
  let host: string | null = null;
  try {
    host = origin ? new URL(origin).host : null;
  } catch {}
  if (!host || host !== new URL(req.url).host) throw new HttpError(403, "Cross-origin request rejected");
}

/** For JSON routes: 401 when signed out; for writes also reject cross-site requests. */
export async function requireApiSession(req: Request): Promise<string> {
  checkOrigin(req);
  const s = await currentSession(req);
  if (!s) throw new HttpError(401, "Not signed in");
  return s;
}

type LoginResult = { ok: true; cookie: string } | { ok: false; reason: "locked" | "wrong" };

/** On success returns the Set-Cookie header value for the new session. */
export async function login(password: string): Promise<LoginResult> {
  const window = Math.floor(Date.now() / LOCKOUT_WINDOW_MS) * LOCKOUT_WINDOW_MS;
  const d = db();
  // Count the attempt before checking the password, in one statement, so concurrent guesses can't all
  // read a count under the limit.
  const [{ count }] = await d
    .insert(loginAttempts)
    .values({ windowStart: window, count: 1 })
    .onConflictDoUpdate({ target: loginAttempts.windowStart, set: { count: sql`${loginAttempts.count} + 1` } })
    .returning({ count: loginAttempts.count });
  if (count > LOCKOUT_MAX) return { ok: false, reason: "locked" };
  if (!(await verifyPassword(password, secret("APP_PASSWORD_HASH")))) return { ok: false, reason: "wrong" };
  await d.update(loginAttempts).set({ count: sql`MAX(0, ${loginAttempts.count} - 1)` }).where(eq(loginAttempts.windowStart, window));

  const id = randomId();
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * DAY_MS;
  await d.insert(sessions).values({ id, createdAt: now, expiresAt });
  return { ok: true, cookie: sessionCookie(`${id}.${await hmac(secret("SESSION_SECRET"), id)}`, new Date(expiresAt)) };
}

/** Ends the request's session; returns the Set-Cookie header value that clears it. */
export async function logout(req: Request): Promise<string> {
  const id = await currentSession(req);
  if (id) await db().delete(sessions).where(eq(sessions.id, id));
  return sessionCookie("", new Date(0));
}

/** Bearer check for MCP and admin import, constant-time. */
export function checkBearer(req: Request, expected: string): void {
  const got = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!expected || !timingSafeEqualStr(got, expected)) throw new HttpError(401, "Invalid bearer token");
}

