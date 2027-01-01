import { hmac, timingSafeEqualStr } from "../crypto";
import { secret } from "../env";
import { HttpError } from "../errors";
import { localUploadBase } from "../media";
import { abDb, abMedia } from "./env";

// Chapter mp3 uploads for book ingest (add_chapters), ported from the earlier audiobook app's src/server/uploads.ts. Tango has
// no S3 credentials for tango-audiobooks, so the URL is always the Worker's own signed PUT /api/upload/<key>, which
// streams the body into AUDIOBOOKS_MEDIA. Bound to the key, the chapter's size_bytes and an expiry (1 hour), signed with
// SESSION_SECRET; Content-Type audio/mpeg; at most 100 MB, the old cap.

export const UPLOAD_TTL_SECS = 60 * 60;
export const UPLOAD_CONTENT_TYPE = "audio/mpeg";
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export type UploadSlot = { upload_url: string; method: "PUT"; headers: Record<string, string>; expires_at: string };
/** What add_chapters returns for an already confirmed chapter: nothing to upload. */
export const NO_UPLOAD = { upload_url: null, method: "PUT", headers: {}, expires_at: null } as const;

const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

const uploadSignature = (key: string, size: number, exp: number) => hmac(secret("SESSION_SECRET"), `upload\n${key}\n${size}\n${exp}`);

/** The base for upload URLs. `wrangler dev` rewrites the request URL to the production host, so locally the base comes
 *  from LOCAL_UPLOADS (as Tango's own media uploads do); in production it is the request's origin. */
export const uploadBase = (requestOrigin: string) => localUploadBase() ?? requestOrigin;

/** A PUT URL for `size` bytes at `key`, on this Worker (`base` is its origin). */
export async function createUploadUrl(key: string, size: number, base: string): Promise<UploadSlot> {
  const exp = Math.floor(Date.now() / 1000) + UPLOAD_TTL_SECS;
  const url = new URL(`/api/upload/${encodeKey(key)}`, base);
  url.searchParams.set("size", String(size));
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", await uploadSignature(key, size, exp));
  return {
    upload_url: url.toString(),
    method: "PUT",
    headers: { "Content-Type": UPLOAD_CONTENT_TYPE, "Content-Length": String(size) },
    expires_at: new Date(exp * 1000).toISOString(),
  };
}

/** PUT /api/upload/<key>?size=&exp=&sig=: checks the signature, expiry and length, and that the key's track still awaits
 *  its upload (a URL can't replace a confirmed chapter), then streams the body into AUDIOBOOKS_MEDIA. */
export async function receiveUpload(req: Request): Promise<{ key: string; size_bytes: number }> {
  const url = new URL(req.url);
  let key: string;
  try {
    key = url.pathname.replace(/^\/api\/upload\//, "").split("/").map(decodeURIComponent).join("/");
  } catch {
    throw new HttpError(400, "Malformed upload key");
  }
  const size = Number(url.searchParams.get("size"));
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!key.startsWith("audio/") || !Number.isInteger(size) || !Number.isInteger(exp) || !sig || !timingSafeEqualStr(sig, await uploadSignature(key, size, exp))) {
    throw new HttpError(403, "Invalid upload signature");
  }
  if (exp * 1000 < Date.now()) throw new HttpError(403, "Upload URL expired; call add_chapters again for a fresh one");
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== UPLOAD_CONTENT_TYPE) throw new HttpError(415, `Content-Type must be ${UPLOAD_CONTENT_TYPE}`);
  const length = Number(req.headers.get("content-length"));
  if (!req.headers.has("content-length") || !Number.isInteger(length)) throw new HttpError(411, "Content-Length required");
  if (length > MAX_UPLOAD_BYTES) throw new HttpError(413, `Uploads are capped at ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  if (length !== size) throw new HttpError(400, `Content-Length must be ${size}, the size_bytes given to add_chapters`);
  if (!req.body) throw new HttpError(400, "Empty upload");
  const pending = await abDb().prepare("SELECT 1 FROM tracks WHERE audio_key = ? AND size_bytes = ? AND uploaded = 0").bind(key, size).first();
  if (!pending) throw new HttpError(409, "No chapter awaits this upload (already confirmed, resized or deleted); call add_chapters again");
  // FixedLengthStream streams up to 100 MB without buffering it (Workers have 128 MB) and fails a body that doesn't
  // match Content-Length; outside workerd (the unit tests' platform proxy) the body is buffered instead.
  const FLS = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream }).FixedLengthStream;
  const body = FLS ? req.body.pipeThrough(new FLS(length)) : await req.arrayBuffer();
  const obj = await abMedia().put(key, body, { httpMetadata: { contentType: UPLOAD_CONTENT_TYPE } });
  return { key, size_bytes: obj?.size ?? length };
}
