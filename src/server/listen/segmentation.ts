// Server-side word segmentation for a transcript sentence pushed without words (put_transcript), copied unchanged from
// the earlier audiobook app's src/shared/japanese-segmentation.ts so a book ingested through Tango gets the same words.

export interface TimedToken {
  text: string;
  start: number;
  end: number;
  confidence?: number;
  speaker?: string | null;
}

const segmenter = new Intl.Segmenter("ja", { granularity: "word" });

export function segmentJapaneseTimedTokens(tokens: TimedToken[]): TimedToken[] {
  if (!tokens.length) return [];
  const spans: Array<TimedToken & { from: number; to: number }> = [];
  let cursor = 0;
  for (const token of tokens) {
    const from = cursor;
    cursor += token.text.length;
    spans.push({ ...token, from, to: cursor });
  }
  const text = spans.map((token) => token.text).join("");
  const result: TimedToken[] = [];
  const rawBoundaries = new Set(spans.map((token) => token.to));
  let pendingFrom = 0;
  let pendingText = "";
  for (const segment of segmenter.segment(text)) {
    pendingText += segment.segment;
    const from = segment.index;
    const to = from + segment.segment.length;
    if (!rawBoundaries.has(to)) continue;
    const overlapping = spans.filter((token) => token.from >= pendingFrom && token.to <= to);
    if (!overlapping.length) continue;
    const confidences = overlapping.map((token) => token.confidence).filter((value): value is number => value != null);
    result.push({
      text: pendingText,
      start: overlapping[0].start,
      end: overlapping[overlapping.length - 1].end,
      confidence: confidences.length ? Math.min(...confidences) : undefined,
      speaker: overlapping.find((token) => token.speaker)?.speaker ?? null,
    });
    pendingFrom = to;
    pendingText = "";
  }
  return result;
}

export function isSelectableJapaneseToken(text: string) {
  return /[\p{L}\p{N}]/u.test(text);
}

/** Words for a sentence that arrived without any: each character gets an equal slice of [startMs, endMs], then
 *  segmentJapaneseTimedTokens groups them (Intl.Segmenter), so a word spans its characters' slices. */
export function interpolatedWords(text: string, startMs: number, endMs: number): TimedToken[] {
  const chars = [...text];
  const step = Math.max(0, endMs - startMs) / Math.max(1, chars.length);
  const tokens = chars.map((ch, i) => ({ text: ch, start: Math.round(startMs + i * step), end: Math.round(startMs + (i + 1) * step) }));
  return segmentJapaneseTimedTokens(tokens).filter((t) => t.text.trim());
}
