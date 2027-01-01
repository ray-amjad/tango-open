import { expect, request as pw, test } from "@playwright/test";
import { cardId, openReview, queueItem } from "./helpers";

test("/m/<key> serves media to a session only, with Range support", async ({ page, baseURL }) => {
  await openReview(page);
  const id = await cardId(page);
  const { note } = await queueItem(page.request, id!);
  const audio: string = note.sentenceAudioUrl;
  expect(audio).toMatch(/^\/m\/media\//);

  const full = await page.request.get(audio);
  expect(full.status()).toBe(200);
  expect(full.headers()["content-type"]).toMatch(/^audio\//);
  expect(full.headers()["accept-ranges"]).toBe("bytes");
  const size = (await full.body()).length;
  expect(Number(full.headers()["content-length"])).toBe(size);

  const part = await page.request.get(audio, { headers: { range: "bytes=0-99" } });
  expect(part.status()).toBe(206);
  expect(part.headers()["content-range"]).toBe(`bytes 0-99/${size}`);
  expect((await part.body()).length).toBe(100);

  const tail = await page.request.get(audio, { headers: { range: `bytes=${size - 10}-` } });
  expect(tail.status()).toBe(206);
  expect((await tail.body()).length).toBe(10);

  // Past the end is 416; multi-range and malformed ranges are ignored (whole object, 200).
  const past = await page.request.get(audio, { headers: { range: `bytes=${size}-` } });
  expect(past.status()).toBe(416);
  expect(past.headers()["content-range"]).toBe(`bytes */${size}`);
  for (const range of ["bytes=0-1,4-5", "bytes=5-2", "items=0-1"]) {
    const r = await page.request.get(audio, { headers: { range } });
    expect(r.status(), range).toBe(200);
    expect((await r.body()).length).toBe(size);
  }
  expect((await page.request.get("/m/media/abc%E0%A4%A")).status()).toBe(400);

  if (note.pictureUrl) {
    const img = await page.request.get(note.pictureUrl);
    expect(img.status()).toBe(200);
    expect(img.headers()["content-type"]).toMatch(/^image\//);
  }
  expect((await page.request.get("/m/media/does-not-exist.mp3")).status()).toBe(404);

  // Explicitly empty: inside a test, newContext() otherwise inherits the project's signed-in storageState.
  const anon = await pw.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  try {
    expect((await anon.get(audio)).status()).toBe(401);
    expect((await anon.get(audio, { headers: { range: "bytes=0-99" } })).status()).toBe(401);
    expect((await anon.get(audio, { headers: { cookie: "ca_session=forged.signature" } })).status()).toBe(401);
  } finally {
    await anon.dispose();
  }
});
