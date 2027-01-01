import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { db } from "@/server/env";
import { keepWatchedSound, soundKey } from "@/server/videoSound";
import { ROOT, startD1, type D1Proxy } from "./support/d1";

const DAY = 86_400_000;
const now = Date.now();
const fixture = (n: string) => readFileSync(path.join(ROOT, "tests/fixtures/sound", n));
let proxy: D1Proxy;

/** A video uploaded `ageDays` ago; `file` false: R2 already deleted the mp4. */
async function video(name: string, o: { watchedS: number; ageDays: number; file?: boolean | Uint8Array; status?: string }) {
  const v = { id: name, videoKey: `video/yt_${name}/${ulid(now - o.ageDays * DAY)}.mp4` };
  await proxy.env.DB.prepare(
    "INSERT INTO videos (id, youtube_id, title, duration_s, difficulty, video_key, help_json, transcript_json, status, created_at, updated_at, watched_s) VALUES (?, ?, ?, 3, 'easy', ?, '{\"segments\":[]}', '{\"cues\":[]}', ?, 0, 0, ?)",
  ).bind(v.id, `yt_${name}`, name, v.videoKey, o.status ?? "ready", o.watchedS).run();
  if (o.file !== false) await proxy.env.MEDIA.put(v.videoKey, o.file instanceof Uint8Array ? o.file : fixture("clip.mp4"));
  return v;
}

beforeAll(async () => void (proxy = await startD1()), 60_000);
afterAll(() => proxy?.dispose());
beforeEach(async () => {
  await proxy.env.DB.prepare("DELETE FROM videos").run();
  for (const o of (await proxy.env.MEDIA.list()).objects) await proxy.env.MEDIA.delete(o.key);
});

describe("keepWatchedSound", () => {
  it("keeps watched videos only, archived ones too, three a run and the oldest first, each once", async () => {
    const vs = [];
    for (const [n, age] of [["a", 5], ["b", 29], ["c", 10], ["d", 20]] as const) vs.push(await video(n, { watchedS: 200, ageDays: age, status: n === "b" ? "archived" : "ready" }));
    await video("glance", { watchedS: 12, ageDays: 25 });
    await video("gone", { watchedS: 500, ageDays: 30, file: false });
    await video("ancient", { watchedS: 500, ageDays: 60 });

    expect(await keepWatchedSound(db(), now)).toEqual({ kept: ["b", "d", "c"], failed: [] });
    expect(await keepWatchedSound(db(), now)).toEqual({ kept: ["a"], failed: [] });
    expect(await keepWatchedSound(db(), now)).toEqual({ kept: [], failed: [] });

    const sound = await proxy.env.MEDIA.get(soundKey(vs[0]));
    expect(sound?.httpMetadata?.contentType).toBe("audio/aac");
    expect(Buffer.from(await sound!.arrayBuffer()).equals(fixture("clip.aac"))).toBe(true);
    expect((await proxy.env.MEDIA.list({ prefix: "sound/" })).objects).toHaveLength(4);
  });

  it("one broken mp4 is logged and does not hold up the next", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await video("broken", { watchedS: 200, ageDays: 20, file: new Uint8Array(400) });
    await video("fine", { watchedS: 200, ageDays: 10 });
    expect(await keepWatchedSound(db(), now)).toEqual({ kept: ["fine"], failed: ["broken"] });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});
