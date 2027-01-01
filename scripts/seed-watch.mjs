#!/usr/bin/env node
// `pnpm seed:watch`: put fixture 見る videos into the LOCAL instance, so `pnpm preview` shows a working 見る tab.
//
//   1. LOCAL_UPLOADS=1 in .dev.vars, then `pnpm preview` (http://localhost:8788) in another terminal.
//   2. pnpm seed:watch [--kind=hybrid|summary|both] [--url=http://localhost:8788] [--youtube-id=fixture-001]
//
// --kind picks the fixture: hybrid (the default) is tests/fixtures/watch/fixture-001, summary is
// tests/fixtures/watch/summary-001 (kind summary, empty help track, an EN source), both publishes the two. Both
// fixtures use youtube_id fixture-001, so `--kind=both` also shows a hybrid and a summary of one source side by side.
// A fixture with a lines.json (fixture-001) also gets its English + word tokens per line (put_video_lines).
//
// It applies the D1 migrations locally, gives an empty local database the minimum a fresh Tango needs (the crt_ms
// setting, a deck config and a "Main" deck; never touches a database that already has decks, e.g. after
// `pnpm import:local`), then publishes the fixture(s) through MCP with publish-watch-package.mjs.
// Running it again republishes the same video(s) (progress kept, staged cards replaced).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { devVars, directTango, publishPackage, tokenFor } from "./publish-watch-package.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=");
const BASE = arg("url") ?? "http://localhost:8788";
const KIND = arg("kind") ?? "hybrid";
const FIXTURES = { hybrid: ["fixture-001"], summary: ["summary-001"], both: ["fixture-001", "summary-001"] }[KIND];
if (!FIXTURES) throw new Error("--kind must be hybrid, summary or both");
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw new Error("local only: --url must be http://localhost:<port>");
const WRANGLER = path.join(ROOT, "node_modules/.bin/wrangler");
const wrangler = (args) => execFileSync(WRANGLER, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sql = (command) => {
  const out = wrangler(["d1", "execute", "tango", "--local", "--json", "--command", command]);
  return JSON.parse(out.slice(out.indexOf("["))).flatMap((r) => r.results ?? []);
};

if (!devVars().LOCAL_UPLOADS) {
  console.error("Add LOCAL_UPLOADS=1 to .dev.vars and restart `pnpm preview` (presigned R2 URLs don't work locally).");
  process.exit(1);
}

console.log("== Local D1 migrations");
wrangler(["d1", "migrations", "apply", "tango", "--local"]);

if (!sql("SELECT count(*) AS n FROM decks")[0].n) {
  console.log("== Empty database: adding a Main deck");
  // FSRS-6 defaults; 2023-10-23 04:00 JST as the collection's day 0.
  const fsrs = JSON.stringify([0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542]);
  sql(
    [
      "INSERT OR IGNORE INTO settings (key, value_json) VALUES ('crt_ms', '1698001200000')",
      `INSERT OR IGNORE INTO deck_configs (id, name, new_per_day, reviews_per_day, learn_steps_json, relearn_steps_json, desired_retention, fsrs_params_json, max_interval, leech_threshold, updated_at) VALUES ('dc_local', 'Default', 20, 9999, '[1,10]', '[10]', 0.9, '${fsrs}', 36500, 8, ${Date.now()})`,
      "INSERT OR IGNORE INTO decks (id, name, config_id, position) VALUES ('d_local_main', 'Main', 'dc_local', 0)",
    ].join("; "),
  );
}

try {
  for (const f of FIXTURES) {
    console.log(`== Publishing the fixture video ${f}`);
    const dir = path.join(ROOT, "tests/fixtures/watch", f);
    const published = await publishPackage(dir, { base: BASE, youtubeId: arg("youtube-id") });
    // English + word tokens per line (put_video_lines), as the routine writes them after publishing.
    const linesFile = path.join(dir, "lines.json");
    if (existsSync(linesFile)) {
      const t = await directTango(BASE, tokenFor(BASE));
      try {
        const r = await t.call("put_video_lines", { video_id: published.id, lines: JSON.parse(readFileSync(linesFile, "utf8")).lines });
        console.log(`lines: ${r.done}/${r.cue_count} with English + tokens`);
      } finally {
        await t.close();
      }
    }
  }
} catch (e) {
  if (e?.cause?.code === "ECONNREFUSED" || /fetch failed/.test(String(e?.message))) {
    console.error(`Nothing answers at ${BASE}: start \`pnpm preview\` first.`);
    process.exit(1);
  }
  throw e;
}
console.log(`Done: open ${BASE}/watch`);
