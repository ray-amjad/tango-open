import { MEDIA_PATH } from "@/lib/contract";
import { currentSession } from "@/server/auth";
import { env } from "@/server/env";

/** A single `bytes=` range (RFC 9110); anything else (multi-range, junk) is ignored and the whole object served. */
function parseRange(h: string | null): R2Range | null {
  const m = h?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  if (m[2] && Number(m[2]) < offset) return null;
  return m[2] ? { offset, length: Number(m[2]) - offset + 1 } : { offset };
}

/** GET/HEAD /m/<key>: streams straight from R2 (with Range support) to signed-in users. */
export async function serveMedia(req: Request): Promise<Response> {
  let key: string;
  try {
    key = decodeURIComponent(new URL(req.url).pathname.slice(MEDIA_PATH.length));
  } catch {
    key = "";
  }
  if (!key) return new Response("Bad media path", { status: 400 });
  if (!(await currentSession(req))) return new Response("Not signed in", { status: 401 });
  const { MEDIA } = env();
  const range = parseRange(req.headers.get("range"));
  const unsatisfiable = async () => {
    const head = await MEDIA.head(key);
    return head ? new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}` } }) : new Response("Not found", { status: 404 });
  };
  let obj: R2ObjectBody | R2Object | null;
  try {
    obj = await MEDIA.get(key, range ? { range } : {});
  } catch (e) {
    // R2 rejects a range past the end (InvalidRange) instead of returning 416.
    if (!range) throw e;
    return unsatisfiable();
  }
  if (!obj) return new Response("Not found", { status: 404 });
  if (range && (("offset" in range && range.offset! >= obj.size) || ("suffix" in range && !range.suffix))) {
    if ("body" in obj) await obj.body.cancel();
    return unsatisfiable();
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  // Keys never change content (content-hashed or ULID), so the browser may keep them.
  headers.set("cache-control", "private, max-age=31536000, immutable");
  // Uploaded SVGs could carry script; never let media execute as a document.
  headers.set("content-security-policy", "sandbox");
  headers.set("x-content-type-options", "nosniff");

  if (!("body" in obj) || !obj.body) return new Response(null, { status: 304, headers });
  const r = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && r) {
    const offset = r.suffix !== undefined ? Math.max(0, obj.size - r.suffix) : (r.offset ?? 0);
    const length = r.suffix !== undefined ? obj.size - offset : Math.min(r.length ?? obj.size - offset, obj.size - offset);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}
