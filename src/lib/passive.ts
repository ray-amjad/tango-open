import type { HeardKind } from "./heard";

// Passive listening (screen B "Road ahead"): things they already heard come back in whole parts of 5 to
// 10 minutes while they walk. What they are about to forget comes first; after three repeats a part retires. Pure rules,
// shared by the Worker (src/server/passive.ts) and the phone (web/src/listen/passive.ts).

const MIN = 60_000;
const DAY = 86_400_000;
export const PART_MS = 7.5 * MIN;
export const MAX_PART_MS = 10 * MIN;
/** A cut may move this far from the even split to land on a sentence's end. */
const CUT_REACH_MS = 60_000;
/** Days from hearing a part to its next repeat: after the first listen, the first repeat, the second. Then it retires. */
export const WAIT_DAYS = [3, 10, 30] as const;
/** This share of a part heard is one repeat. */
export const HEARD_SHARE = 0.8;
/** Hearing it again sooner than this is the same repeat. */
export const REPEAT_GAP_MS = 12 * 3_600_000;
/** First heard longer ago than this and never repeated: the old shelf, at most one part in OLD_EVERY. */
const OLD_MS = 30 * DAY;
const OLD_EVERY = 3;

const FRONT_MATTER = new Set(
  [
    "タイトル", "タイトルページ", "表紙", "著者", "著者名", "作者", "登場人物", "登場人物紹介", "人物紹介", "キャスト", "キャスト紹介", "配役", "目次", "奥付", "クレジット", "エンドクレジット", "オープニングクレジット", "スタッフ", "スタッフクレジット", "謝辞",
    "Title", "Title page", "Author", "Cast", "Characters", "Contents", "Table of contents", "Credits", "End credits", "Opening credits", "Copyright", "Special thanks", "Acknowledgements", "Acknowledgments",
  ].map((title) => title.normalize("NFKC").toLowerCase()),
);

/** A title made only from front-matter labels, or a book name followed by a cast label. */
export function isFrontMatter(title: string): boolean {
  const normal = title.normalize("NFKC").trim();
  if (/^(?:『[^『』]+』)+(?:登場人物|登場人物紹介|人物紹介|キャスト)$/u.test(normal)) return true;
  const pieces = normal.split(/[\/・、,&+]/u).map((piece) => piece.trim().toLowerCase());
  return pieces.length > 0 && pieces.every((piece) => FRONT_MATTER.has(piece));
}

export const dueAfter = (repeats: number, heardAt: number) => (repeats < WAIT_DAYS.length ? heardAt + WAIT_DAYS[repeats] * DAY : null);

/** Even parts of 5 to 10 minutes, each ending just after a sentence. A short recording is one part. */
export function cutParts(durationMs: number, sentences: readonly { startMs: number; endMs: number }[]): { fromMs: number; toMs: number }[] {
  if (!(durationMs > 0)) return [];
  const n = durationMs <= MAX_PART_MS ? 1 : Math.max(Math.ceil(durationMs / (MAX_PART_MS - CUT_REACH_MS)), Math.round(durationMs / PART_MS));
  // The middle of the pause after each sentence, so neither part clips a word.
  const gaps = sentences.map((s, i) => Math.round((s.endMs + Math.max(s.endMs, Math.min(sentences[i + 1]?.startMs ?? s.endMs, s.endMs + 600))) / 2));
  const cuts = [0];
  for (let i = 1; i < n; i++) {
    const want = Math.round((durationMs * i) / n);
    let best = want;
    let off = CUT_REACH_MS / 2;
    for (const g of gaps) {
      if (Math.abs(g - want) > off) continue;
      off = Math.abs(g - want);
      best = g;
    }
    cuts.push(best);
  }
  cuts.push(Math.round(durationMs));
  return cuts.slice(1).map((toMs, i) => ({ fromMs: cuts[i], toMs }));
}

export type Queueable = { id: number; kind: HeardKind; item: string; lastHeardAt: number; dueAt: number; repeats: number };
export const sourceOf = (p: { kind: HeardKind; item: string }) => `${p.kind}:${p.item}`;

/** The next `n` parts: the most overdue for their wait first, then the soonest due (it never runs dry); never the same
 *  book, show or video twice running, and at most one old part in three, unless nothing else is left. `before`: what
 *  already stands on the road, newest last. */
export function planQueue<T extends Queueable>(parts: readonly T[], now: number, n: number, before: readonly { source: string; old: boolean }[] = []): (T & { old: boolean })[] {
  const isOld = (p: T) => p.repeats === 0 && now - p.lastHeardAt > OLD_MS;
  const ratio = (p: T) => (now - p.lastHeardAt) / Math.max(DAY, p.dueAt - p.lastHeardAt);
  const due = parts.filter((p) => p.dueAt <= now).sort((a, b) => ratio(b) - ratio(a) || a.id - b.id);
  const later = parts.filter((p) => p.dueAt > now).sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
  const left = [...due, ...later];
  const road = [...before];
  const out: (T & { old: boolean })[] = [];
  while (out.length < n && left.length) {
    const last = road[road.length - 1]?.source;
    const tooOld = road.slice(-(OLD_EVERY - 1)).some((r) => r.old);
    const other = (p: T) => sourceOf(p) !== last;
    const fresh = (p: T) => !(tooOld && isOld(p));
    let i = left.findIndex((p) => other(p) && fresh(p));
    if (i < 0) i = left.findIndex(other);
    if (i < 0) i = 0;
    const [p] = left.splice(i, 1);
    const old = isOld(p);
    out.push({ ...p, old });
    road.push({ source: sourceOf(p), old });
  }
  return out;
}

/** One stop on the road, as the phone gets it. */
export type PassiveStop = {
  id: number;
  kind: HeardKind;
  item: string;
  part: string;
  fromMs: number;
  toMs: number;
  title: string;
  /** Which part, and the chapter or episode: "2 of 4 · 第三章" (a long name is cut off at its end). */
  partTitle: string;
  coverUrl: string | null;
  lastHeardAt: number;
  dueAt: number;
  repeats: number;
  old: boolean;
};

export type PassiveToday = {
  /** Clock minutes, not minutes of recording: at 1.25× a 10-minute part is 8. */
  passiveMs: number;
  /** Flashcard sessions, and books, shows and videos heard outside passive listening. */
  activeMs: number;
  dayStart: number;
  strip: { from: number; to: number; passive: boolean }[];
  /** Every part heard passively today. `dueAt` null: retired. */
  parts: { id: number; heardMs: number; repeats: number; lastHeardAt: number; dueAt: number | null }[];
};
