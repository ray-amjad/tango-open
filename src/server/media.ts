import { AwsClient } from "aws4fetch";
import { ulid } from "ulid";
import { HttpError } from "./errors";
import { eq } from "drizzle-orm";
import { media } from "@/db/schema";
import { env, secret, type Db } from "./env";
import { hmac, timingSafeEqualStr } from "./crypto";

/** The types a note's media may have, and the extension its key gets. */
export const MEDIA_EXT: Record<string, string> = {
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/webm": "webm",
  "audio/wav": "wav", "audio/x-wav": "wav", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "image/gif": "gif", "image/avif": "avif", "image/svg+xml": "svg",
};
/** JSON uploads are apply_batch inputs, not media: they get a batches/ key that no media field accepts. With a
 *  youtube_id, a JSON upload is a 見る package for publish_video {package_key}: packages/<youtube_id>/<id>.json. */
const BATCH_TYPE = "application/json";
export const BATCH_KEY = /^batches\/[0-9A-HJKMNP-TV-Z]{26}\.json$/;
/** 見る video files: big (up to MAX_VIDEO_BYTES), kept under video/<youtube_id>/ so a lifecycle rule can delete them and a backup can leave them out. */
export const VIDEO_TYPE = "video/mp4";
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
export const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,32}$/;
export const VIDEO_KEY = /^video\/([A-Za-z0-9_-]{6,32})\/[0-9A-HJKMNP-TV-Z]{26}\.mp4$/;
/** A 見る package (publish_video's arguments as JSON) uploaded for publish_video {package_key}. */
export const PACKAGE_KEY = /^packages\/([A-Za-z0-9_-]{6,32})\/[0-9A-HJKMNP-TV-Z]{26}\.json$/;
export const MAX_PACKAGE_BYTES = 5 * 1024 * 1024;
export const UPLOAD_CONTENT_TYPES = Object.keys({ ...MEDIA_EXT, [BATCH_TYPE]: "json", [VIDEO_TYPE]: "mp4" }) as [string, ...string[]];
const UPLOAD_TTL_SECS = 15 * 60;
/** For error messages and tool descriptions. */
export const UPLOAD_TTL_TEXT = `${UPLOAD_TTL_SECS / 60} minutes`;

/** Any media key a note may hold: issued by createUploadUrls, or content-addressed by the import. */
export const MEDIA_KEY = /^media\/[A-Za-z0-9._-]+$/;

/** Keys handed out by createUploadUrls; imported media is content-addressed and always has a media row. */
export const ISSUED_KEY = /^media\/[0-9A-HJKMNP-TV-Z]{26}\.([a-z0-9]+)$/;
export const extMatches = (key: string, contentType: string) => ISSUED_KEY.exec(key)?.[1] === MEDIA_EXT[contentType];

const r2Client = () =>
  new AwsClient({ accessKeyId: secret("R2_ACCESS_KEY_ID"), secretAccessKey: secret("R2_SECRET_ACCESS_KEY"), service: "s3", region: "auto" });

const r2Url = (key: string) => {
  const url = new URL(`https://${secret("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com/${secret("R2_BUCKET_NAME")}/${key}`);
  url.searchParams.set("X-Amz-Expires", String(UPLOAD_TTL_SECS));
  return url;
};

/** A presigned GET for an object the server wrote (snapshots, batch results), valid for 15 minutes. */
export async function presignGet(key: string) {
  const local = localUploadBase();
  if (local) {
    const exp = Date.now() + UPLOAD_TTL_SECS * 1000;
    const url = `${local}/api/local-download/${key}?exp=${exp}&sig=${await localDownloadSig(key, exp)}`;
    return { download_url: url, expires_in_secs: UPLOAD_TTL_SECS, curl: `curl -sf -o FILE '${url}'` };
  }
  const signed = await r2Client().sign(new Request(r2Url(key), { method: "GET" }), { aws: { signQuery: true } });
  return { download_url: signed.url, expires_in_secs: UPLOAD_TTL_SECS, curl: `curl -sf -o FILE '${signed.url}'` };
}

/** Local dev only (`LOCAL_UPLOADS=1` in .dev.vars): presigned R2 URLs point at the real bucket, which `wrangler dev`'s
 *  local R2 is not, so upload URLs go to the Worker's own PUT /api/local-upload/<key> instead (and downloads to GET /api/local-download/<key>), signed with
 *  SESSION_SECRET. Unset in production, where that route answers 404. `wrangler dev` rewrites the request URL to the
 *  production host, so the URLs' base comes from the variable: "1" means http://localhost:8788 (`pnpm preview`), or
 *  give the base itself (LOCAL_UPLOADS=http://localhost:9000). Returns that base, or null when off. */
export function localUploadBase(): string | null {
  const v = (env() as unknown as Record<string, string | undefined>).LOCAL_UPLOADS;
  if (v === "1") return "http://localhost:8788";
  return v && /^https?:\/\/[^/]+$/.test(v) ? v : null;
}
const localUploadSig = (key: string, contentType: string, exp: number) => hmac(secret("SESSION_SECRET"), `PUT\n${key}\n${contentType}\n${exp}`);
const localDownloadSig = (key: string, exp: number) => hmac(secret("SESSION_SECRET"), `GET\n${key}\n${exp}`);

/** GET /api/local-download/<key>?exp&sig: the local stand-in for a presigned R2 GET (see `localUploadBase`). */
export async function localDownload(req: Request, key: string): Promise<Response> {
  if (!localUploadBase()) throw new HttpError(404, "Not found");
  const url = new URL(req.url);
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!(exp > Date.now()) || !timingSafeEqualStr(sig, await localDownloadSig(key, exp))) throw new HttpError(403, "Bad or expired download signature");
  const object = await env().MEDIA.get(key);
  if (!object) throw new HttpError(404, "Not found");
  return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "cache-control": "no-store" } });
}

/** PUT /api/local-upload/<key>?exp&sig: the local stand-in for a presigned R2 PUT (see `localUploadBase`). */
export async function localUpload(req: Request, key: string): Promise<Response> {
  if (!localUploadBase()) throw new HttpError(404, "Not found");
  const url = new URL(req.url);
  const exp = Number(url.searchParams.get("exp"));
  const type = req.headers.get("content-type") ?? "";
  const sig = url.searchParams.get("sig") ?? "";
  if (!(exp > Date.now()) || !timingSafeEqualStr(sig, await localUploadSig(key, type, exp))) throw new HttpError(403, "Bad or expired upload signature (or a different Content-Type)");
  const length = Number(req.headers.get("content-length"));
  if (!req.body || !Number.isFinite(length)) throw new HttpError(411, "Content-Length required");
  // R2 needs a body of known length: workerd's FixedLengthStream streams it (a video can be hundreds of MB); outside
  // workerd (the unit tests' platform proxy) it is buffered.
  const FLS = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream }).FixedLengthStream;
  let body: ReadableStream | ArrayBuffer;
  if (FLS) {
    const fixed = new FLS(length);
    void req.body.pipeTo(fixed.writable).catch(() => {});
    body = fixed.readable;
  } else body = await req.arrayBuffer();
  await env().MEDIA.put(key, body, { httpMetadata: { contentType: type } });
  return new Response(null, { status: 200 });
}

export type UploadFile = { content_type: string; youtube_id?: string };

/** Presigned PUT URLs against R2's S3 endpoint. The signature covers Content-Type, so the
 *  uploader must send exactly that header (aws4fetch leaves it unsigned unless allHeaders). Locally, see
 *  `localUploadBase`. */
export async function createUploadUrls(files: UploadFile[]) {
  const local = localUploadBase();
  if (!files.length || files.length > 10) throw new HttpError(400, "Request between 1 and 10 upload URLs");
  return Promise.all(
    files.map(async ({ content_type, youtube_id }) => {
      const ext = MEDIA_EXT[content_type];
      let key: string;
      if (content_type === VIDEO_TYPE) {
        if (!youtube_id || !YOUTUBE_ID.test(youtube_id)) throw new HttpError(400, "A video/mp4 upload needs youtube_id (the video's YouTube id); its key is video/<youtube_id>/<id>.mp4");
        key = `video/${youtube_id}/${ulid()}.mp4`;
      } else if (ext) key = `media/${ulid()}.${ext}`;
      else if (content_type === BATCH_TYPE && youtube_id) {
        if (!YOUTUBE_ID.test(youtube_id)) throw new HttpError(400, "youtube_id must be a YouTube video id");
        key = `packages/${youtube_id}/${ulid()}.json`;
      } else if (content_type === BATCH_TYPE) key = `batches/${ulid()}.json`;
      else throw new HttpError(400, `Unsupported content type ${content_type}; use one of ${UPLOAD_CONTENT_TYPES.join(", ")}`);
      let uploadUrl: string;
      if (local) {
        const exp = Date.now() + UPLOAD_TTL_SECS * 1000;
        uploadUrl = `${local}/api/local-upload/${key}?exp=${exp}&sig=${await localUploadSig(key, content_type, exp)}`;
      } else {
        const signed = await r2Client().sign(new Request(r2Url(key), { method: "PUT", headers: { "content-type": content_type } }), { aws: { signQuery: true, allHeaders: true } });
        uploadUrl = signed.url;
      }
      return {
        key,
        upload_url: uploadUrl,
        method: "PUT",
        headers: { "Content-Type": content_type },
        expires_in_secs: UPLOAD_TTL_SECS,
        curl: `curl -sf -X PUT -H 'Content-Type: ${content_type}' --data-binary @FILE '${uploadUrl}'`,
      };
    }),
  );
}

/** A video file publish_video may point at: uploaded under this youtube_id, an mp4, at most MAX_VIDEO_BYTES. */
export async function checkVideo(key: string, youtubeId: string) {
  const m = VIDEO_KEY.exec(key);
  if (!m || m[1] !== youtubeId) throw new HttpError(400, `video_key must be a video/${youtubeId}/<id>.mp4 key from create_upload_urls (content_type video/mp4, youtube_id ${youtubeId})`);
  const head = await env().MEDIA.head(key);
  if (!head) throw new HttpError(400, `Video ${key} has not been uploaded yet (PUT it to the upload URL first; URLs expire after ${UPLOAD_TTL_TEXT})`);
  if ((head.httpMetadata?.contentType ?? "") !== VIDEO_TYPE) throw new HttpError(400, `Video ${key} has content type "${head.httpMetadata?.contentType ?? ""}", not ${VIDEO_TYPE}`);
  if (head.size > MAX_VIDEO_BYTES) throw new HttpError(400, `Video ${key} is ${head.size} bytes; the limit is ${MAX_VIDEO_BYTES}`);
  return head.size;
}

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

type MediaRow = typeof media.$inferInsert;

/** Checks a key may be attached to a note: already recorded (imported, or claimed before) or uploaded through
 *  create_upload_urls with an allowed type and size. Returns the row to record; refs are counted by `mediaRefStmts`. */
export async function checkMedia(d: Db, key: string): Promise<MediaRow> {
  if (!MEDIA_KEY.test(key)) throw new HttpError(400, `Bad media key ${key}`);
  const known = await d.query.media.findFirst({ where: eq(media.key, key) });
  if (known) return known;
  if (!ISSUED_KEY.test(key)) throw new HttpError(400, `Unknown media ${key}; upload files via create_upload_urls and use the key it returns`);
  const head = await env().MEDIA.head(key);
  if (!head) throw new HttpError(400, `Media ${key} has not been uploaded yet (PUT it to the upload URL first; URLs expire after ${UPLOAD_TTL_TEXT})`);
  const type = head.httpMetadata?.contentType ?? "";
  if (!extMatches(key, type)) {
    await env().MEDIA.delete(key);
    throw new HttpError(400, `Media ${key} has disallowed content type "${type}"; it was deleted, upload again`);
  }
  if (head.size > MAX_MEDIA_BYTES) {
    await env().MEDIA.delete(key);
    throw new HttpError(400, `Media ${key} is ${head.size} bytes; the limit is ${MAX_MEDIA_BYTES}; it was deleted`);
  }
  return { key, sha256: "", contentType: type, bytes: head.size, refCount: 0, originalName: null, createdAt: Date.now() };
}
