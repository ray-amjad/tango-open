import type { ReviewQueue } from "./queue";

// The latest reviewer's queue. Its answers can still be on their way after the reviewer closes: the next reviewer
// waits for them before fetching, and pages that show counts reload once they have landed.
let last: ReviewQueue | null = null;

/** Makes `q` the latest queue and returns the one it replaces. */
export function takeOver(q: ReviewQueue): ReviewQueue | null {
  const prev = last;
  last = q;
  return prev;
}

/** Resolves when the last reviewer's answers have landed (null if none are pending), so a page can refresh. */
export const answersLanded = () => (last?.pendingCount ? last.drained() : null);
