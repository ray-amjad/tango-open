#!/usr/bin/env node
// Publish a 見る "video package" to a Tango instance through its MCP endpoint (docs/MCP.md, "見る").
//
//   node scripts/publish-watch-package.mjs <package-dir> [--url=https://tango.example.com] [--youtube-id=<id>] [--package-key]
//
// The Tango is --url, else TANGO_URL, else http://localhost:8788 (`pnpm preview`, which needs LOCAL_UPLOADS=1 in
// .dev.vars: presigned R2 URLs don't work locally). The token is TANGO_MCP_TOKEN (or MCP_TOKEN) from the environment;
// against localhost it falls back to MCP_TOKEN in .dev.vars.
// --package-key uploads the arguments as a JSON file and calls publish_video with only its key, for a transcript too
// large for one request.
//
// A package directory:
//   video.mp4      H.264/AAC, faststart, ≤ 45 min
//   thumb.jpg      optional (thumb.png / thumb.webp also work)
//   package.json   publish_video's arguments, with FILE NAMES (in media/) where keys go:
//                    segments: narration_file / image_file (or narration_key / image_key holding a file name)
//                    cards:    audio_file → sentence_audio_key, picture_file → picture_key, explanation_audio_file →
//                              explanation_audio_key (or those *_key fields holding a file name)
//                  video_key and thumbnail_key are filled in by this script.
//   media/         the files package.json names
//
// Each file is uploaded once (create_upload_urls in batches of 10, PUT with the exact Content-Type), the names are
// rewritten to the keys, and publish_video is called. Publishing the same youtube_id again replaces that video.
import { existsSync, readFileSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
};
const isLocal = (url) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url);

export function devVars() {
  const file = path.join(ROOT, ".dev.vars");
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => /^[A-Z0-9_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^"(.*)"$/, "$1")]),
  );
}

/** The Tango to talk to: `url` when given, else TANGO_URL, else the local one. No trailing slash. */
export const tangoUrl = (url) => (url || process.env.TANGO_URL || "http://localhost:8788").replace(/\/+$/, "");

export function tokenFor(base) {
  const t = process.env.TANGO_MCP_TOKEN || (isLocal(base) ? devVars().MCP_TOKEN : undefined) || process.env.MCP_TOKEN;
  if (!t) throw new Error(`No token: set TANGO_MCP_TOKEN${isLocal(base) ? " (or MCP_TOKEN in .dev.vars)" : ""}`);
  return t;
}

/** Tango over MCP with a bearer token: { call(name, args), close() }. */
export async function directTango(base, token) {
  const client = new Client({ name: "tango-publish-watch", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return {
    async call(name, args) {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 });
      const text = r.content?.[0]?.text ?? "";
      if (r.isError) throw new Error(`${name}: ${text}`);
      return JSON.parse(text);
    },
    close: () => client.close(),
  };
}

/** PUT a file, streamed (a video can be large), with exactly the headers the upload URL was signed for. */
async function put(upload, file) {
  const size = statSync(file).size;
  const fh = await open(file);
  try {
    const res = await fetch(upload.upload_url, {
      method: "PUT",
      headers: { ...upload.headers, "Content-Length": String(size) },
      body: fh.readableWebStream({ type: "bytes" }),
      duplex: "half",
    });
    if (!res.ok) throw new Error(`PUT ${upload.key} (${path.basename(file)}): ${res.status} ${(await res.text()).slice(0, 300)}`);
  } finally {
    await fh.close();
  }
}

/**
 * Publish the package in `dir` to `base` (e.g. http://localhost:8788). Returns publish_video's result.
 * `log` gets one line per step.
 */
export async function publishPackage(dir, { base = "http://localhost:8788", token, youtubeId, usePackageKey = false, log = console.log } = {}) {
  base = base.replace(/\/$/, "");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  if (youtubeId) pkg.youtube_id = youtubeId;
  if (!pkg.youtube_id) throw new Error("package.json has no youtube_id");
  const video = path.join(dir, "video.mp4");
  if (!existsSync(video)) throw new Error(`${video} is missing`);

  // Collect every file the package names; each is uploaded once.
  const files = new Map(); // abs path → { content_type, youtube_id?, key? }
  const want = (abs, extra = {}) => {
    const type = TYPES[path.extname(abs).toLowerCase()];
    if (!type) throw new Error(`Unsupported file type: ${abs}`);
    if (!files.has(abs)) files.set(abs, { content_type: type, ...extra });
    return abs;
  };
  const mediaFile = (name, where) => {
    const abs = [path.join(dir, "media", name), path.join(dir, name)].find((p) => existsSync(p));
    if (!abs) throw new Error(`${where}: ${name} is not in ${path.join(dir, "media")}`);
    return want(abs);
  };
  // A *_key field may already hold a real key (media/<ULID>.<ext>); anything else is taken as a file name.
  const isKey = (v) => typeof v === "string" && /^media\/[0-9A-HJKMNP-TV-Z]{26}\.[a-z0-9]+$/.test(v);
  const refs = []; // [object, keyField, abs]
  const ref = (obj, fileField, keyField, where) => {
    const name = obj[fileField] ?? (obj[keyField] && !isKey(obj[keyField]) ? obj[keyField] : null);
    if (fileField in obj) delete obj[fileField];
    if (name) refs.push([obj, keyField, mediaFile(name, where)]);
  };

  want(video, { youtube_id: pkg.youtube_id });
  const thumb = ["thumb.jpg", "thumb.jpeg", "thumb.png", "thumb.webp"].map((n) => path.join(dir, n)).find((p) => existsSync(p));
  if (thumb) want(thumb);
  (pkg.help_track?.segments ?? []).forEach((s, i) => {
    ref(s, "narration_file", "narration_key", `help_track.segments.${i}`);
    ref(s, "image_file", "image_key", `help_track.segments.${i}`);
  });
  (pkg.cards ?? []).forEach((c, i) => {
    ref(c, "audio_file", "sentence_audio_key", `cards.${i}`);
    ref(c, "picture_file", "picture_key", `cards.${i}`);
    ref(c, "explanation_audio_file", "explanation_audio_key", `cards.${i}`);
  });

  const tango = await directTango(base, token ?? tokenFor(base));
  const local = isLocal(base);
  try {
    const all = [...files.entries()];
    for (let i = 0; i < all.length; i += 10) {
      const batch = all.slice(i, i + 10);
      const { uploads } = await tango.call("create_upload_urls", { files: batch.map(([, f]) => ({ content_type: f.content_type, ...(f.youtube_id ? { youtube_id: f.youtube_id } : {}) })) });
      if (local && !uploads[0].upload_url.includes("/api/local-upload/"))
        throw new Error("The local server hands out real R2 URLs. Add LOCAL_UPLOADS=1 to .dev.vars and restart `pnpm preview`.");
      for (let j = 0; j < batch.length; j++) {
        const [abs, f] = batch[j];
        await put(uploads[j], abs);
        f.key = uploads[j].key;
        log(`uploaded ${path.relative(dir, abs)} → ${f.key}`);
      }
    }
    for (const [obj, keyField, abs] of refs) obj[keyField] = files.get(abs).key;
    pkg.video_key = files.get(video).key;
    pkg.thumbnail_key = thumb ? files.get(thumb).key : null;
    let result;
    if (usePackageKey) {
      // The arguments as a JSON file in R2: publish_video then takes only its key.
      const body = JSON.stringify(pkg);
      const [up] = (await tango.call("create_upload_urls", { files: [{ content_type: "application/json", youtube_id: pkg.youtube_id }] })).uploads;
      const res = await fetch(up.upload_url, { method: "PUT", headers: { ...up.headers }, body });
      if (!res.ok) throw new Error(`PUT ${up.key} (package JSON): ${res.status} ${(await res.text()).slice(0, 300)}`);
      log(`uploaded package.json (${body.length} bytes) → ${up.key}`);
      result = await tango.call("publish_video", { package_key: up.key });
    } else result = await tango.call("publish_video", pkg);
    log(`published ${pkg.youtube_id}${pkg.kind ? ` (${pkg.kind})` : ""} as ${result.id}${result.replaced ? " (replaced)" : ""}: ${JSON.stringify(result.cards)}`);
    return result;
  } finally {
    await tango.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=");
  const dir = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!dir) {
    console.error("usage: node scripts/publish-watch-package.mjs <package-dir> [--url=http://localhost:8788] [--youtube-id=<id>] [--package-key]");
    process.exit(2);
  }
  publishPackage(path.resolve(dir), {
    base: tangoUrl(arg("url")),
    youtubeId: arg("youtube-id"),
    usePackageKey: process.argv.includes("--package-key"),
  }).catch((e) => {
    console.error(e.message ?? e);
    process.exit(1);
  });
}
