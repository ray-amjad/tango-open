// What the learner really heard, as spans: one continuous stretch of a recording that played (from → to, at one speed), with
// the clock time it happened. Shared by the phone (web/src/heard.ts records them) and the Worker (src/server/heard.ts
// stores and reads them). Works for anything that plays: an audiobook chapter, a podcast episode, a Watch video.

export const HEARD_KINDS = ["book", "video", "podcast"] as const;
export type HeardKind = (typeof HEARD_KINDS)[number];

/** What is playing: `item` is the book, video or show; `part` the chapter or episode ("" when the item has no parts). */
export type HeardSource = {
  kind: HeardKind;
  item: string;
  part: string;
  /** Heard as passive listening: the passive part's id (src/lib/passive.ts). */
  passive?: number;
};

export type HeardSpan = HeardSource & {
  /** Made on the phone. Sending the same id again only ever lengthens that span, so a retry adds nothing twice. */
  id: string;
  fromMs: number;
  toMs: number;
  rate: number;
  /** Clock time (ms) the stretch began and was last seen playing. */
  startedAt: number;
  endedAt: number;
};

/** A span is closed after this much clock time and playback carries on in a new one: a killed app or a bad clock can
 *  only ever blur one short span, and a period's spans are found by when they started. */
export const MAX_SPAN_MS = 60_000;
/** Playback may run this far ahead of the clock (timer jitter) before it counts as a skip. */
const SKIP_SLACK_MS = 1_200;
/** Going back by more than this is a replay, less is a rounding wobble. */
const BACK_SLACK_MS = 60;
/** Shorter stretches (a brush of the scrubber) are not listening. */
export const MIN_SPAN_MS = 250;
export const MAX_SPANS_PER_POST = 200;

/** Turns "position P at time T" readings into spans. No clock, storage or DOM of its own, so it is tested directly.
 *  `onSpan` is called with the open span on every reading that lengthens it, and once more when it closes. */
export class SpanRecorder {
  private open: HeardSpan | null = null;
  private last: { pos: number; at: number } | null = null;
  constructor(
    private readonly newId: () => string,
    private readonly onSpan: (s: HeardSpan, closed: boolean) => void,
  ) {}

  /** Playback is running and stands at `pos` ms. Call as often as the player reports its time. */
  tick(src: HeardSource, pos: number, rate: number, at: number) {
    const { open, last } = this;
    if (open && last) {
      const moved = pos - last.pos;
      const clock = Math.max(0, at - last.at);
      const same = open.kind === src.kind && open.item === src.item && open.part === src.part && open.passive === src.passive;
      const skipped = moved < -BACK_SLACK_MS || moved > clock * Math.max(open.rate, rate) + SKIP_SLACK_MS || at < last.at;
      if (same && !skipped) {
        if (moved > 0) {
          open.toMs = Math.max(open.toMs, Math.round(pos));
          open.endedAt = at;
        }
        this.last = { pos, at };
        if (open.rate !== rate || at - open.startedAt >= MAX_SPAN_MS) {
          this.cut();
          this.begin(src, pos, rate, at);
        } else if (moved > 0) this.emit(false);
        return;
      }
      this.cut();
    }
    this.begin(src, pos, rate, at);
  }

  /** Playback paused, ended, is seeking or changed speed. `pos`: where it stood, when that is known and still on the
   *  same stretch (never pass a position a seek has already moved). */
  stop(pos?: number, at?: number) {
    const { open, last } = this;
    if (open && last && pos !== undefined && at !== undefined) {
      const moved = pos - last.pos;
      if (moved > 0 && moved <= Math.max(0, at - last.at) * open.rate + SKIP_SLACK_MS) {
        open.toMs = Math.max(open.toMs, Math.round(pos));
        open.endedAt = at;
      }
    }
    this.cut();
  }

  private begin(src: HeardSource, pos: number, rate: number, at: number) {
    const p = Math.max(0, Math.round(pos));
    this.open = { ...src, id: this.newId(), fromMs: p, toMs: p, rate, startedAt: at, endedAt: at };
    this.last = { pos, at };
  }
  private emit(closed: boolean) {
    if (this.open && this.open.toMs - this.open.fromMs >= MIN_SPAN_MS) this.onSpan({ ...this.open }, closed);
  }
  private cut() {
    this.emit(true);
    this.open = null;
    this.last = null;
  }
}

/** One uninterrupted listen, joined back from the spans it was recorded in. */
export type HeardPlay = { fromMs: number; toMs: number; rate: number; startedAt: number; endedAt: number };

/** Joins spans of ONE source that ran straight on from each other (cut only by MAX_SPAN_MS or a short stall). */
export function joinPlays(spans: readonly Omit<HeardSpan, "id">[]): HeardPlay[] {
  const out: HeardPlay[] = [];
  for (const s of [...spans].sort((a, b) => a.startedAt - b.startedAt || a.fromMs - b.fromMs)) {
    const p = out[out.length - 1];
    if (p && p.rate === s.rate && Math.abs(s.fromMs - p.toMs) <= 300 && s.startedAt - p.endedAt <= 2_000 && s.startedAt >= p.startedAt) {
      p.toMs = Math.max(p.toMs, s.toMs);
      p.endedAt = Math.max(p.endedAt, s.endedAt);
    } else out.push({ fromMs: s.fromMs, toMs: s.toMs, rate: s.rate, startedAt: s.startedAt, endedAt: s.endedAt });
  }
  return out;
}

export type MsRange = { fromMs: number; toMs: number };

/** The union of ranges, in order: which portions were heard at least once. */
export function mergeRanges(ranges: readonly MsRange[]): MsRange[] {
  const out: MsRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.fromMs - b.fromMs)) {
    const p = out[out.length - 1];
    if (p && r.fromMs <= p.toMs) p.toMs = Math.max(p.toMs, r.toMs);
    else out.push({ fromMs: r.fromMs, toMs: r.toMs });
  }
  return out;
}

/** The share (0–1) of a sentence inside `ranges` (merged, so an overlap is not counted twice). */
export function coveredShare(sentence: { startMs: number; endMs: number }, merged: readonly MsRange[]): number {
  const length = sentence.endMs - sentence.startMs;
  if (length <= 0) return merged.some((r) => r.fromMs <= sentence.startMs && sentence.startMs < r.toMs) ? 1 : 0;
  let ms = 0;
  for (const r of merged) ms += Math.max(0, Math.min(r.toMs, sentence.endMs) - Math.max(r.fromMs, sentence.startMs));
  return Math.min(1, ms / length);
}
