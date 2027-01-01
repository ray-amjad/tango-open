import { createECDH, createHash } from "node:crypto";
import { eq, ne } from "drizzle-orm";
import { z } from "zod";
import { pushDevices, settings } from "@/db/schema";
import { TZ_OFFSET_MS } from "@/lib/time";
import { env, type Db } from "./env";
import { HttpError } from "./errors";
import { raw } from "./sql";
import { listDecks, setSetting, type AppSettings } from "./study";

// The one notification Tango sends: a daily reminder at the time the learner sets (Japan time), off until they turn it on.
// A cron (wrangler.jsonc) asks sendDueReminder every five minutes. The push itself carries no text, so nothing needs
// encrypting: the service worker wakes, reads the text from /api/reminder/text, and shows it.

export const REMINDER_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_TIME = "20:00";
/** A cron that ran late still sends within this long of the set time; after that today's is skipped. */
const LATE_MS = 60 * 60_000;
/** Only the browsers' own push services: the address comes from the phone and the Worker posts to it. */
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/];

/** `savedAt`: a time that had already passed when the learner saved it starts tomorrow. `lastDay`: the last day a phone since
 *  turned off got it. Whatever is turned on later that day starts tomorrow: turning on again gives a phone a new
 *  address, so it can't be told from another phone, and one reminder a day is the promise. */
type Reminder = { on: boolean; time: string; savedAt: number; lastDay?: string };

/** Who sends the push (RFC 8292 wants a URL or mailto): the app's own address, APP_URL in wrangler.jsonc. */
const vapidSubject = () => (env() as unknown as Record<string, string | undefined>).APP_URL || "https://example.com";
const vapidSecret = () => (env() as unknown as Record<string, string | undefined>).VAPID_SECRET || null;

/** The push signing key pair, derived from VAPID_SECRET (any long random text). Changing the
 *  secret means every phone turns the reminder on again. */
function keyPair(secret: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(createHash("sha256").update(`tango-vapid:${secret}`).digest());
  const pub = ecdh.getPublicKey();
  return { d: ecdh.getPrivateKey().toString("base64url").padStart(43, "A"), pub };
}
const b64u = (x: string | Uint8Array | ArrayBuffer) => Buffer.from(x as Uint8Array).toString("base64url");

/** The `Authorization` header a push service wants (RFC 8292). */
export async function vapidHeader(endpoint: string, secret: string, now = Date.now()) {
  const { d, pub } = keyPair(secret);
  const jwk = { kty: "EC", crv: "P-256", d, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapidSubject() };
  const body = `${b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })))}.${b64u(Buffer.from(JSON.stringify(claims)))}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(body));
  return `vapid t=${body}.${b64u(sig)}, k=${b64u(pub)}`;
}

async function readSetting<T>(d: Db, key: string): Promise<T | undefined> {
  const r = await d.query.settings.findFirst({ where: eq(settings.key, key) });
  return r ? (JSON.parse(r.valueJson) as T) : undefined;
}
const reminderOf = async (d: Db): Promise<Reminder> => (await readSetting<Reminder>(d, "reminder")) ?? { on: false, time: DEFAULT_TIME, savedAt: 0 };

/** For Settings: `publicKey` is null until VAPID_SECRET is set, and the switch then says so. */
export async function reminderView(d: Db) {
  const secret = vapidSecret();
  const { on, time } = await reminderOf(d);
  return { on, time, publicKey: secret ? b64u(keyPair(secret).pub) : null };
}

const tokyo = (now: number) => new Date(now + TZ_OFFSET_MS).toISOString();
const dueAt = (now: number, time: string) => Date.parse(`${tokyo(now).slice(0, 10)}T${time}:00Z`) - TZ_OFFSET_MS;

export const ReminderBody = z.object({ on: z.boolean(), time: z.string().regex(REMINDER_TIME, "time must be HH:MM"), endpoint: z.string().url().max(2000).optional() });

/** Turns the reminder on (this phone's push address comes with it) or off, and sets its time. Off takes only the phone
 *  that asked off the list (no address: every phone) and leaves the time alone: that phone may show an old one. A time
 *  already past today starts tomorrow. */
export async function setReminder(d: Db, b: z.infer<typeof ReminderBody>, now = Date.now()) {
  if (b.on && !vapidSecret()) throw new HttpError(503, "The reminder isn't set up on the server yet");
  const was = await reminderOf(d);
  let lastDay = was.lastDay ?? "";
  if (b.on && b.endpoint) {
    const u = new URL(b.endpoint);
    if (u.protocol !== "https:" || u.port || !PUSH_HOSTS.some((h) => h.test(u.hostname))) throw new HttpError(400, "Not a push address Tango knows");
    await d.insert(pushDevices).values({ endpoint: b.endpoint, createdAt: now, sentDay: lastDay }).onConflictDoNothing();
  }
  if (!b.on) {
    const gone = await d.delete(pushDevices).where(b.endpoint ? eq(pushDevices.endpoint, b.endpoint) : undefined).returning();
    lastDay = [lastDay, ...gone.map((p) => p.sentDay)].sort().at(-1)!;
  }
  const phones = await d.select().from(pushDevices).limit(1);
  if (b.on && !phones.length) throw new HttpError(400, "Turn it on from the phone that should get it");
  const when = b.on ? { time: b.time, savedAt: now } : { time: was.time, savedAt: was.savedAt };
  await setSetting(d, "reminder", { on: phones.length > 0, ...when, lastDay } satisfies Reminder);
  return reminderView(d);
}

/** What the notification says, read when it is shown. */
export async function reminderText(d: Db, s: AppSettings) {
  const n = (await listDecks(d, s)).reduce((t, k) => t + k.counts.new + k.counts.learning + k.counts.review, 0);
  return { title: "Tango", body: n ? `${n} card${n === 1 ? "" : "s"} ready for today` : "No cards left today. A good time to listen." };
}

/** Run by the cron: sends today's reminder once, to every phone that has it on. */
export async function sendDueReminder(d: Db, now = Date.now(), post: typeof fetch = (u, i) => fetch(u, i)) {
  const secret = vapidSecret();
  const r = await reminderOf(d);
  if (!secret || !r.on) return { sent: 0 };
  const due = dueAt(now, r.time);
  if (now < due || now - due > LATE_MS || due < r.savedAt) return { sent: 0 };
  const today = tokyo(now).slice(0, 10);
  let sent = 0;
  for (const p of await d.select().from(pushDevices).where(ne(pushDevices.sentDay, today))) {
    // Claim today for this phone first, in one statement, so two overlapping crons can't both send.
    const mine = await raw(d).prepare("UPDATE push_devices SET sent_day = ? WHERE endpoint = ? AND sent_day <> ?").bind(today, p.endpoint, today).run();
    if (!mine.meta.changes) continue;
    const note = (set: Partial<typeof p>) =>
      d.update(pushDevices).set(set).where(eq(pushDevices.endpoint, p.endpoint)).catch((e: unknown) => console.error("reminder note not saved", e));
    let res: Response;
    try {
      res = await post(p.endpoint, {
        method: "POST",
        headers: { authorization: await vapidHeader(p.endpoint, secret, now), ttl: String(4 * 3600), urgency: "normal", topic: "reminder" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      console.error("reminder push failed", e);
      await note({ lastError: "no answer", sentDay: p.sentDay });
      continue;
    }
    // From here the push service has answered: today is handed back only when it said "try later".
    if (res.ok) {
      sent++;
      await note({ lastOkAt: now, lastError: null });
    } else if (res.status === 404 || res.status === 410) {
      await d.delete(pushDevices).where(eq(pushDevices.endpoint, p.endpoint)); // the phone removed the app or its permission
    } else {
      const lastError = `${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`;
      console.error("reminder push refused", lastError);
      await note({ lastError, ...(res.status === 429 || res.status >= 500 ? { sentDay: p.sentDay } : {}) });
    }
  }
  return { sent };
}
