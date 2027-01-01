import type { BookListening, BookSummary, PlaybackProgress } from "@/lib/listen";

// Where the learner is in each chapter, kept on the phone as well as the server: a walk without signal still resumes in the
// right place, and the place is sent once there is signal. localStorage, because it is written as the app is killed.
const KEY = "tango.listen.positions";
type Place = { bookId: number; trackId: number; positionMs: number; playbackRate: number; at: number; sent: boolean; label?: PlaceLabel };
/** What the Library shows for a place. */
export type PlaceLabel = Omit<BookListening, "updatedAt" | "trackId" | "positionMs">;

function read(): Record<string, Place> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Place>;
  } catch {
    return {};
  }
}
function write(all: Record<string, Place>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* private mode */
  }
}

const put = (p: Place) =>
  fetch("/api/listen/progress", {
    method: "PUT",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ bookId: p.bookId, trackId: p.trackId, positionMs: p.positionMs, playbackRate: p.playbackRate, at: p.at }),
    signal: AbortSignal.timeout(15_000),
  }).then(
    (r) => {
      // 400: the chapter is gone from the server; asking again will not help.
      if (!r.ok && r.status !== 400) return false;
      const all = read();
      const cur = all[p.trackId];
      if (cur && cur.at === p.at) write({ ...all, [p.trackId]: { ...cur, sent: true } });
      return true;
    },
    () => false,
  );

export function savePlace(p: Omit<Place, "at" | "sent">) {
  const all = read();
  const now = Date.now();
  // Saves in one millisecond still need different, rising times: `at` is how a finished send knows which place it sent.
  const last = all[p.trackId]?.at ?? 0;
  const place: Place = { ...p, at: last >= now && last < now + 1000 ? last + 1 : now, sent: false };
  write({ ...all, [p.trackId]: place });
  void sendPlaces();
}

let sending: Promise<void> | null = null;
/** Sends the places the server doesn't have, oldest first and one at a time: two saves within a second can't overtake
 *  each other on the way. A place saved meanwhile goes out in the same run. */
export const sendPlaces = (): Promise<void> =>
  (sending ??= (async () => {
    while (navigator.onLine !== false) {
      const next = Object.values(read()).filter((x) => !x.sent).sort((a, b) => a.at - b.at)[0];
      if (!next || !(await put(next))) return;
    }
  })().finally(() => (sending = null)));

export const forgetPlaces = () => localStorage.removeItem(KEY);

/** The newer of the server's place and the phone's, for one chapter or a whole book. */
export function latestPlace(server: PlaybackProgress | null, want: { bookId: number; trackId?: number }): PlaybackProgress | null {
  const mine = Object.values(read())
    .filter((p) => p.bookId === want.bookId && (want.trackId === undefined || p.trackId === want.trackId))
    .sort((a, b) => b.at - a.at)[0];
  if (!mine) return server;
  if (server && !isNewer(mine, server.updatedAt)) return server;
  return { bookId: mine.bookId, trackId: mine.trackId, positionMs: mine.positionMs, playbackRate: mine.playbackRate, updatedAt: sqlTime(mine.at) };
}
// The server keeps whole seconds, so the same save reads back up to a second older.
const isNewer = (p: Place, updatedAt: string) => p.at >= Date.parse(`${updatedAt.replace(" ", "T")}Z`) + 1000;
const sqlTime = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ");

/** The Library's books with the phone's own place where it is newer: without signal the kept list is an old one. */
export function withMyPlaces(books: BookSummary[]): BookSummary[] {
  const mine = Object.values(read()).sort((a, b) => b.at - a.at);
  return books.map((b) => {
    const p = mine.find((x) => x.bookId === b.id);
    if (!p?.label || (b.listening && !isNewer(p, b.listening.updatedAt))) return b;
    return { ...b, listening: { ...p.label, trackId: p.trackId, positionMs: p.positionMs, updatedAt: sqlTime(p.at) } };
  });
}

export function startPlaces() {
  void sendPlaces();
  addEventListener("online", () => void sendPlaces());
}
