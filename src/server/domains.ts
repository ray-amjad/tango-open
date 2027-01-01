// 見る domain mastery, computed live from the DB on every request (no stored scores): the rows scoring needs, then
// src/lib/domains.ts does the maths. Served to the web app (GET /api/watch/domains) and to the routine (get_domain_scores).
import { eq, gte, max, sql } from "drizzle-orm";
import { cardCoverage, quizAnswers, videos } from "@/db/schema";
import { addDays, CARD_HISTORY_DAYS, cardReport, COMPARE_DAYS, domainList, domainReport, type CardSnapshot, type DomainAnswer, type DomainsPage, type DomainVideo, type MissingWord } from "@/lib/domains";
import type { Db } from "./env";
import { HttpError } from "./errors";

/** Every video (archived ones too: they are history) and every quiz answer, as scoring rows.
 *  A video counts as started once it has playback, a completion or a quiz answer. When it started is the earliest of
 *  last_watched_at, completed_at and its first answer: there is no first-watched column, so for the weekly history a
 *  video that was rewatched later counts as started at that later watch unless it was finished or answered earlier. */
export async function domainRows(d: Db): Promise<{ videos: DomainVideo[]; answers: DomainAnswer[] }> {
  const [vs, as] = await Promise.all([
    d
      .select({
        id: videos.id,
        domain: videos.domain,
        difficulty: videos.difficulty,
        createdAt: videos.createdAt,
        watchedS: videos.watchedS,
        maxPositionS: videos.maxPositionS,
        lastWatchedAt: videos.lastWatchedAt,
        completedAt: videos.completedAt,
      })
      .from(videos),
    d
      .select({
        quizItemId: quizAnswers.quizItemId,
        videoId: quizAnswers.videoId,
        selfRating: quizAnswers.selfRating,
        answeredAt: quizAnswers.answeredAt,
        domain: videos.domain,
        difficulty: videos.difficulty,
      })
      .from(quizAnswers)
      .innerJoin(videos, eq(videos.id, quizAnswers.videoId)),
  ]);
  const firstAnswer = new Map<string, number>();
  for (const a of as) firstAnswer.set(a.videoId, Math.min(firstAnswer.get(a.videoId) ?? Infinity, a.answeredAt));
  return {
    videos: vs.map((v) => {
      const marks = [v.lastWatchedAt, v.completedAt, firstAnswer.get(v.id) ?? null].filter((t): t is number => t !== null);
      const started = v.watchedS > 0 || v.maxPositionS > 0 || marks.length > 0;
      return {
        domain: v.domain,
        difficulty: v.difficulty,
        createdAt: v.createdAt,
        startedAt: started ? (marks.length ? Math.min(...marks) : v.createdAt) : null,
        completedAt: v.completedAt,
      };
    }),
    answers: as.map((a) => ({ quizItemId: a.quizItemId, domain: a.domain, difficulty: a.difficulty, selfRating: a.selfRating, answeredAt: a.answeredAt })),
  };
}

export async function domainScores(d: Db, crtMs: number, o: { now?: number; weeks?: number } = {}): Promise<DomainsPage> {
  const [rows, snaps] = await Promise.all([domainRows(d), cardSnapshots(d)]);
  const report = domainReport(rows.videos, rows.answers, { now: o.now ?? Date.now(), crtMs, weeks: o.weeks, extraDomains: snaps.map((s) => s.domain) });
  return { ...report, cards: cardReport(snaps, domainList(report.domains.map((r) => r.domain))) };
}

/** The card-coverage snapshots the report needs, per domain from that domain's OWN latest snapshot (however old: it is
 *  always the current value) back over the history window or 4 weeks, whichever reaches further (plus a week, so the
 *  4-week comparison still finds a point when a day was skipped). The report then cuts history to the global window. */
export async function cardSnapshots(d: Db): Promise<CardSnapshot[]> {
  const back = `-${Math.max(CARD_HISTORY_DAYS, COMPARE_DAYS + 7)} days`;
  const latest = d
    .select({ domain: cardCoverage.domain, last: max(cardCoverage.date).as("last") })
    .from(cardCoverage)
    .groupBy(cardCoverage.domain)
    .as("latest");
  const rows = await d
    .select({ r: cardCoverage })
    .from(cardCoverage)
    .innerJoin(latest, eq(latest.domain, cardCoverage.domain))
    .where(gte(cardCoverage.date, sql`date(${latest.last}, ${back})`));
  return rows.map(({ r }) => ({ date: r.date, domain: r.domain, coverage: r.coverage, videos: r.videos, missing: missingOf(r.missingJson) }));
}

function missingOf(j: string): MissingWord[] {
  try {
    const v = JSON.parse(j);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export type CardCoverageInput = { domain: string; coverage: number; videos: number; missing_words: MissingWord[] };

/** Records one day's card coverage. Recording a date again replaces ALL of that date's rows (one atomic batch). */
export async function recordCardCoverage(d: Db, date: string, input: CardCoverageInput[], now: number) {
  if (!isCalendarDate(date)) throw new HttpError(400, `Not a calendar date: ${date}`);
  const names = input.map((x) => x.domain.trim());
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new HttpError(400, `Domain listed twice: ${dup}`);
  if (names.some((n) => !n)) throw new HttpError(400, "Empty domain");
  const prev = await d.select({ domain: cardCoverage.domain }).from(cardCoverage).where(eq(cardCoverage.date, date));
  const values = input.map((x, i) => ({
    date,
    domain: names[i],
    coverage: Math.round(x.coverage * 10) / 10,
    videos: x.videos,
    missingJson: JSON.stringify(x.missing_words.map((m) => ({ word: m.word, count: m.count, videos: m.videos }))),
    recordedAt: now,
  }));
  await d.batch([d.delete(cardCoverage).where(eq(cardCoverage.date, date)), d.insert(cardCoverage).values(values)] as unknown as Parameters<typeof d.batch>[0]);
  return { date, recorded: values.length, replaced: prev.length };
}

const isCalendarDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && addDays(s, 0) === s;
