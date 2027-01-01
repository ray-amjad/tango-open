import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { listenBooks } from "@/db/schema";
import { env, type Db } from "../env";
import { HttpError } from "../errors";
import { coverUrl } from "./books";
import { abDb } from "./env";

// Book covers: an image the agent finds (set_book_cover), stored in Tango's own bucket under covers/<book_id>/<ulid>.<ext>
// and recorded in listen_books. Served like all media from /m/<key> to a signed-in browser.

export const MAX_COVER_BYTES = 5 * 1024 * 1024;
const COVER_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };
const FETCH_TIMEOUT_MS = 15_000;

/** The image type from the file's first bytes (the header a server sends is not trusted), or null. */
export function sniffImage(b: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  const ascii = (i: number, s: string) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(4, "ftyp") && (ascii(8, "avif") || ascii(8, "avis"))) return "image/avif";
  return null;
}

/** The body of `res`, refusing anything over `max` bytes without reading it all. */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (declared > max) throw new HttpError(400, `The image is ${declared} bytes; the limit is ${max}`);
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new HttpError(400, `The image is over ${max} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export async function fetchImage(url: string): Promise<Uint8Array> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new HttpError(400, "image_url is not a URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new HttpError(400, "image_url must be http(s)");
  let res: Response;
  try {
    // global_fetch_strictly_public (wrangler.jsonc): the Worker can only reach public hosts.
    res = await fetch(u.toString(), { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "image/*" } });
  } catch (e) {
    throw new HttpError(400, `Could not fetch ${u.host}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new HttpError(400, `Fetching the image answered ${res.status}`);
  return readCapped(res, MAX_COVER_BYTES);
}

const decodeBase64 = (s: string) => {
  try {
    return Uint8Array.from(atob(s.replace(/^data:[^,]*,/, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  } catch {
    throw new HttpError(400, "image_base64 is not valid base64");
  }
};

/** Stores the image as the book's cover (replacing an older one) and returns where it is served. */
export async function setBookCover(d: Db, bookId: number, src: { imageUrl?: string; imageBase64?: string }) {
  if (!!src.imageUrl === !!src.imageBase64) throw new HttpError(400, "Give exactly one of image_url and image_base64");
  const book = await abDb().prepare("SELECT id, title FROM books WHERE id = ?").bind(bookId).first<{ id: number; title: string }>();
  if (!book) throw new HttpError(404, `No book ${bookId}`);
  const bytes = src.imageUrl ? await fetchImage(src.imageUrl) : decodeBase64(src.imageBase64!);
  if (bytes.byteLength > MAX_COVER_BYTES) throw new HttpError(400, `The image is ${bytes.byteLength} bytes; the limit is ${MAX_COVER_BYTES}`);
  const type = sniffImage(bytes);
  if (!type) throw new HttpError(400, `That is not a JPEG, PNG, WebP, GIF or AVIF image (${bytes.byteLength} bytes)`);
  const key = `covers/${bookId}/${ulid()}.${COVER_TYPES[type]}`;
  const { MEDIA } = env();
  await MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
  const old = await d.query.listenBooks.findFirst({ where: eq(listenBooks.bookId, bookId) });
  const row = { bookId, coverKey: key, coverType: type, coverBytes: bytes.byteLength, coverSource: src.imageUrl ?? "upload", updatedAt: Date.now() };
  await d.insert(listenBooks).values(row).onConflictDoUpdate({ target: listenBooks.bookId, set: row });
  if (old?.coverKey && old.coverKey !== key) await MEDIA.delete(old.coverKey).catch(() => undefined);
  return { book_id: bookId, title: book.title, cover_key: key, cover_url: coverUrl(key), content_type: type, bytes: bytes.byteLength };
}
