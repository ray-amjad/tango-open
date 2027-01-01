import { eq, inArray } from "drizzle-orm";
import { heardSpans, passiveParts } from "@/db/schema";
import { mergeRanges } from "@/lib/heard";
import { dueAfter, HEARD_SHARE, REPEAT_GAP_MS } from "@/lib/passive";
import type { Db } from "./env";

/** Counts a repeat for each of these passive parts whose listening since the last one covers enough of it. Worked out from the
 *  record of what was heard, so a resend, a late arrival or a part heard in two halves comes out the same. */
export async function countRepeats(d: Db, ids: number[]) {
  // A post holds at most 200 spans; D1 takes 100 parameters.
  for (let i = 0; i < ids.length; i += 90) {
    const some = ids.slice(i, i + 90);
    const [parts, spans] = await Promise.all([
      d.select().from(passiveParts).where(inArray(passiveParts.id, some)),
      d
        .select({ part: heardSpans.passivePart, fromMs: heardSpans.fromMs, toMs: heardSpans.toMs, startedAt: heardSpans.startedAt, endedAt: heardSpans.endedAt })
        .from(heardSpans)
        .where(inArray(heardSpans.passivePart, some)),
    ]);
    for (const p of parts) {
      if (p.retiredAt !== null) continue;
      let { repeats, lastHeardAt } = p;
      let dueAt: number | null = p.dueAt;
      // Oldest first: a phone that was offline for days can bring several repeats at once.
      const mine = spans.filter((s) => s.part === p.id).sort((a, b) => a.startedAt - b.startedAt);
      for (const first of mine) {
        if (dueAt === null) break;
        if (first.startedAt <= lastHeardAt + (repeats ? REPEAT_GAP_MS : 0)) continue;
        const sitting = mine.filter((s) => s.startedAt >= first.startedAt && s.startedAt < first.startedAt + REPEAT_GAP_MS);
        const heard = mergeRanges(sitting.map((s) => ({ fromMs: Math.max(s.fromMs, p.fromMs), toMs: Math.min(s.toMs, p.toMs) })).filter((r) => r.toMs > r.fromMs));
        if (heard.reduce((n, r) => n + r.toMs - r.fromMs, 0) < HEARD_SHARE * (p.toMs - p.fromMs)) continue;
        repeats++;
        lastHeardAt = sitting.reduce((m, s) => Math.max(m, s.endedAt), 0);
        dueAt = dueAfter(repeats, lastHeardAt);
      }
      if (repeats === p.repeats) continue;
      await d.update(passiveParts).set({ repeats, lastHeardAt, ...(dueAt === null ? { retiredAt: lastHeardAt } : { dueAt }) }).where(eq(passiveParts.id, p.id));
    }
  }
}
