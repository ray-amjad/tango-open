// 見る domain mastery: one 0–100 score per domain, from their quiz answers weighted by the video's
// difficulty plus the share of the domain's started videos they finished. Pure: the server feeds it rows
// (src/server/domains.ts), the web page draws it (web/src/pages/WatchDomains.tsx) and get_domain_scores returns it.
import type { QuizSelfRating, VideoDifficulty } from "./contract";
import { DAY_MS, dateOfDay, dayNumber, dayStartMs } from "./time";

/** The pipeline's domains, in the order the spider chart draws them. Any other non-empty domain gets a spoke after these. */
export const WATCH_DOMAINS = [
  "不動産・賃貸",
  "銀行・お金",
  "役所・ビザ・税金",
  "病院・歯医者",
  "電話",
  "家電量販店・買い物",
  "仕事・会議",
  "法律・契約",
  "ニュース",
  "保険",
  "車・免許",
  "料理",
] as const;

/** Display names in English. Stored values stay Japanese (DB, MCP,
 *  pipeline); only the page shows these. An unknown domain shows as stored. */
export const DOMAIN_EN: Record<(typeof WATCH_DOMAINS)[number], string> = {
  "不動産・賃貸": "Housing & renting",
  "銀行・お金": "Banking & money",
  "役所・ビザ・税金": "City hall, visa & tax",
  "病院・歯医者": "Doctor & dentist",
  "電話": "Phone calls",
  "家電量販店・買い物": "Shopping & electronics",
  "仕事・会議": "Work & meetings",
  "法律・契約": "Law & contracts",
  "ニュース": "News",
  "保険": "Insurance",
  "車・免許": "Cars & driving",
  "料理": "Cooking",
};

/** The English name of a domain, or the domain as stored when it has none. */
export const domainLabel = (domain: string) => {
  const k = domain.trim();
  // Own keys only: a stored domain like "__proto__" or "constructor" must not hit Object.prototype.
  return Object.hasOwn(DOMAIN_EN, k) ? DOMAIN_EN[k as keyof typeof DOMAIN_EN] : domain;
};

/** A label on at most two lines for the spider chart: English over 11 characters breaks at the space nearest the middle
 *  (never before "&"), Japanese at ・. */
export function labelLines(label: string): string[] {
  if (label.includes("・")) return label.split("・");
  const spaces = [...label.matchAll(/ /g)].map((m) => m.index!);
  if (label.length <= 11 || !spaces.length) return [label];
  // Never start the second line with "&": it ends the first.
  const ok = spaces.filter((i) => label[i + 1] !== "&");
  const cut = (ok.length ? ok : spaces).reduce((b, i) => (Math.abs(i - label.length / 2) < Math.abs(b - label.length / 2) ? i : b));
  return [label.slice(0, cut), label.slice(cut + 1)];
}

export const RATING_CREDIT: Record<QuizSelfRating, number> = { got_it: 1, partly: 0.5, missed: 0 };
export const DIFFICULTY_WEIGHT: Record<VideoDifficulty, number> = { easy: 0.6, medium: 0.8, hard: 1 };
export const QUIZ_SHARE = 0.7;
export const FINISHED_SHARE = 0.3;
/** The "then" shape on the spider chart. */
export const COMPARE_DAYS = 28;
export const MIN_WEEKS = 5;
export const MAX_WEEKS = 26;

export const FORMULA =
  "Score = 70% quiz (latest answer per question: got it 1 · partly ½ · missed 0, × difficulty easy 0.6 · medium 0.8 · hard 1.0) " +
  "+ 30% finished ÷ started. Videos never started don't count.";

/** One video as scoring sees it. `startedAt`: the earliest time we know they were in it (null: never started). */
export type DomainVideo = { domain: string; difficulty: VideoDifficulty; createdAt: number; startedAt: number | null; completedAt: number | null };
/** One quiz answer. Only the latest answer per quiz item (as of a cutoff) counts: a rewatch can answer again. */
export type DomainAnswer = { quizItemId: string; domain: string; difficulty: VideoDifficulty; selfRating: QuizSelfRating; answeredAt: number };

export type DomainScore = {
  domain: string;
  /** 0–100, rounded; 0 when hasData is false. */
  score: number;
  hasData: boolean;
  /** Mean answer credit 0–1 (difficulty-weighted), null with no answers. */
  quiz: number | null;
  /** completed ÷ started, null when none started. */
  finished: number | null;
  videos: number;
  started: number;
  completed: number;
  answers: number;
};

export type DomainRow = DomainScore & {
  /** Score 4 weeks ago (null: no data then). */
  then: number | null;
  /** One point per week in `weeks` (null: no data yet by then). */
  series: (number | null)[];
};

export type DomainReport = {
  formula: string;
  now: number;
  /** The comparison time, COMPARE_DAYS before now. */
  thenAt: number;
  /** Week ends (Mon–Sun weeks, Japan time, 04:00 rollover): `end` is the Sunday's date; the last week is the current one, up to now. */
  weeks: { end: string; at: number }[];
  domains: DomainRow[];
};

const canon = (s: string) => s.trim();

/** The spokes: the 12 known domains, then any other non-empty domain in the data (sorted). */
export function domainList(names: Iterable<string>): string[] {
  const known = new Set<string>(WATCH_DOMAINS);
  const extra = [...new Set([...names].map(canon).filter((d) => d && !known.has(d)))].sort((a, b) => a.localeCompare(b, "ja"));
  return [...WATCH_DOMAINS, ...extra];
}

/** Every domain's score using only what had happened before `cutoff` (epoch ms). */
export function scoreDomains(videos: DomainVideo[], answers: DomainAnswer[], cutoff: number, domains = domainList([...videos, ...answers].map((v) => v.domain))): DomainScore[] {
  const latest = new Map<string, DomainAnswer>();
  for (const a of answers) {
    if (a.answeredAt >= cutoff || !canon(a.domain)) continue;
    const cur = latest.get(a.quizItemId);
    if (!cur || a.answeredAt >= cur.answeredAt) latest.set(a.quizItemId, a);
  }
  return domains.map((domain) => {
    const vs = videos.filter((v) => canon(v.domain) === domain && v.createdAt < cutoff);
    const started = vs.filter((v) => v.startedAt !== null && v.startedAt < cutoff).length;
    const completed = vs.filter((v) => v.completedAt !== null && v.completedAt < cutoff).length;
    const as = [...latest.values()].filter((a) => canon(a.domain) === domain);
    const quiz = as.length ? as.reduce((s, a) => s + RATING_CREDIT[a.selfRating] * DIFFICULTY_WEIGHT[a.difficulty], 0) / as.length : null;
    const finished = started ? Math.min(1, completed / started) : null;
    const raw = quiz !== null ? QUIZ_SHARE * quiz + FINISHED_SHARE * (finished ?? 0) : (finished ?? 0);
    const hasData = quiz !== null || finished !== null;
    return { domain, score: hasData ? Math.round(100 * raw) : 0, hasData, quiz, finished, videos: vs.length, started, completed, answers: as.length };
  });
}

/** Monday-start week containing `day`: its first day number. */
function weekStart(day: number, crtMs: number) {
  const dow = new Date(`${dateOfDay(day, crtMs)}T00:00:00Z`).getUTCDay(); // 0 Sun … 6 Sat
  return day - ((dow + 6) % 7);
}

/** Week ends from the week of the first video (at least MIN_WEEKS, at most MAX_WEEKS points, or exactly `weeks`) up to now. */
export function weekEnds(firstAt: number | null, now: number, crtMs: number, weeks?: number) {
  const cur = weekStart(dayNumber(now, crtMs), crtMs);
  const span = weeks ?? Math.min(MAX_WEEKS, Math.max(MIN_WEEKS, firstAt === null ? 0 : Math.floor((cur - weekStart(dayNumber(firstAt, crtMs), crtMs)) / 7) + 1));
  return Array.from({ length: span }, (_, i) => {
    const start = cur - (span - 1 - i) * 7;
    return { end: dateOfDay(start + 6, crtMs), at: Math.min(now, dayStartMs(start + 7, crtMs)) };
  });
}

/** Now, 4 weeks ago and one point per week, for every domain. `extraDomains`: more spokes (the card-coverage domains). */
export function domainReport(
  videos: DomainVideo[],
  answers: DomainAnswer[],
  o: { now: number; crtMs: number; weeks?: number; extraDomains?: string[] },
): DomainReport {
  const domains = domainList([...videos, ...answers].map((v) => v.domain).concat(o.extraDomains ?? []));
  const counted = videos.filter((v) => canon(v.domain));
  const firstAt = counted.length ? Math.min(...counted.map((v) => v.createdAt)) : null;
  const weeks = weekEnds(firstAt, o.now, o.crtMs, o.weeks);
  const thenAt = o.now - COMPARE_DAYS * DAY_MS;
  const nowScores = scoreDomains(videos, answers, o.now + 1, domains);
  const thenScores = scoreDomains(videos, answers, thenAt, domains);
  const perWeek = weeks.map((w) => scoreDomains(videos, answers, w.at === o.now ? o.now + 1 : w.at, domains));
  return {
    formula: FORMULA,
    now: o.now,
    thenAt,
    weeks,
    domains: nowScores.map((s, i) => ({
      ...s,
      then: thenScores[i].hasData ? thenScores[i].score : null,
      series: perWeek.map((p) => (p[i].hasData ? p[i].score : null)),
    })),
  };
}

/** Domains weakest first (no data first, then by score), for steering picks. */
export const weakestFirst = (rows: DomainScore[]) =>
  [...rows].sort((a, b) => Number(a.hasData) - Number(b.hasData) || a.score - b.score || a.videos - b.videos).map((r) => r.domain);

// ---------- card coverage ("for my flashcards rather than the videos") ----------
// The share of each domain's real spoken Japanese their Tango cards already cover: the median, over a FIXED corpus of
// ~10–15 YouTube videos per domain, of each video's caption coverage by their known words (pipeline/watch/card-coverage.mjs).
// The routine records one snapshot per domain per day (record_card_coverage); this turns them into the page's layer.

/** Card coverage lives in ~90–100%: the spider chart puts CARD_FLOOR at the centre and 100 at the edge. */
export const CARD_FLOOR = 90;
/** Sparkline and history window, in days back from the latest snapshot. */
export const CARD_HISTORY_DAYS = 56;

export const CARD_FORMULA =
  "Card coverage = the median, over a fixed set of real YouTube videos per domain, of the share of each video's spoken words " +
  "(caption content words; loanwords count as known) that you already know: the words of your review cards, every word in their " +
  "sentences, and the JLPT N5/N4 basics (cards you don't have count for those). Recomputed daily; the videos never change, " +
  "so a change is your cards. Auto-captions mis-hear some words, so it is a lower bound.";

export type MissingWord = { word: string; count: number; videos: number };
export type CardSnapshot = { date: string; domain: string; coverage: number; videos: number; missing: MissingWord[] };

export type CardRow = {
  domain: string;
  /** Latest coverage 0–100 (1 dp), null: never recorded. */
  coverage: number | null;
  /** The latest snapshot's date. */
  date: string | null;
  videos: number;
  missing: MissingWord[];
  /** The comparison point: the latest snapshot at least COMPARE_DAYS before `date`, else the earliest one (`full` false). */
  then: number | null;
  thenDate: string | null;
  /** True when `then` is a full 4 weeks back. */
  full: boolean;
  /** Snapshots in the last CARD_HISTORY_DAYS days up to the report's latest date, oldest first. */
  history: { date: string; coverage: number }[];
};

export type CardReport = { formula: string; floor: number; latest: string | null; domains: CardRow[] };

/** GET /api/watch/domains: the quiz layer and the card layer, on the same spokes (card domains are spokes too). */
export type DomainsPage = DomainReport & { cards: CardReport };

/** YYYY-MM-DD plus `n` days. */
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** One row per spoke in `domains` (pass the same list as the quiz layer). */
export function cardReport(snaps: CardSnapshot[], domains: string[]): CardReport {
  const by = new Map<string, CardSnapshot[]>();
  for (const s of snaps) {
    const k = canon(s.domain);
    if (!k) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k)!.push(s);
  }
  const latest = snaps.reduce<string | null>((m, s) => (m === null || s.date > m ? s.date : m), null);
  const from = latest === null ? "" : addDays(latest, -(CARD_HISTORY_DAYS - 1));
  return {
    formula: CARD_FORMULA,
    floor: CARD_FLOOR,
    latest,
    domains: domains.map((domain): CardRow => {
      const rows = (by.get(domain) ?? []).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const last = rows.at(-1);
      if (!last) return { domain, coverage: null, date: null, videos: 0, missing: [], then: null, thenDate: null, full: false, history: [] };
      const target = addDays(last.date, -COMPARE_DAYS);
      const back = rows.filter((r) => r.date <= target).at(-1);
      const then = back ?? (rows.length > 1 ? rows[0] : undefined);
      return {
        domain,
        coverage: last.coverage,
        date: last.date,
        videos: last.videos,
        missing: last.missing,
        then: then ? then.coverage : null,
        thenDate: then ? then.date : null,
        full: back !== undefined,
        history: rows.filter((r) => r.date >= from).map((r) => ({ date: r.date, coverage: r.coverage })),
      };
    }),
  };
}

/** A card coverage on the chart's 0–100 radius scale: CARD_FLOOR → 0 (centre), 100 → 100 (edge), clamped. */
export const cardRadius = (coverage: number) => Math.max(0, Math.min(100, ((coverage - CARD_FLOOR) / (100 - CARD_FLOOR)) * 100));
