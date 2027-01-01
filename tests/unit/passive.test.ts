import { describe, expect, it } from "vitest";
import { cutParts, dueAfter, isFrontMatter, MAX_PART_MS, planQueue, sourceOf, type Queueable } from "@/lib/passive";

const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-30T08:00:00Z");

describe("isFrontMatter", () => {
  it("matches only whole front-matter labels and book-name cast lists", () => {
    for (const title of [
      "タイトル", "タイトルページ", "表紙", "著者", "著者名", "作者", "登場人物", "登場人物紹介", "人物紹介", "キャスト", "キャスト紹介", "配役", "目次", "奥付", "クレジット", "エンドクレジット", "オープニングクレジット", "スタッフ", "スタッフクレジット", "謝辞",
      "Title", "Title page", "Author", "Cast", "Characters", "Contents", "Table of contents", "Credits", "End credits", "Opening credits", "Copyright", "Special thanks", "Acknowledgements", "Acknowledgments",
      "『本』登場人物", "『本』登場人物紹介", "『本』人物紹介", "『本』キャスト",
    ]) expect(isFrontMatter(title), title).toBe(true);

    for (const title of [
      "タイトル/著者/登場人物",
      "『腹を割ったら血が出るだけさ』『少女のマーチ』登場人物",
      "エンドクレジット",
      "奥付",
      "Special Thanks",
      "ＳＰＥＣＩＡＬ　ＴＨＡＮＫＳ",
    ]) expect(isFrontMatter(title), title).toBe(true);

    for (const title of [
      "あとがき/奥付",
      "あとがき",
      "青山吉能 感想コメント",
      "第4話 魔法少女と悪魔のタイトルマッチっ☆【1】",
      "<金・夜>",
      "宇川逢",
      "第六章 自己紹介とイカサマのルーレットを全員がそれぞれ回していく。【1】",
      "第一話 殺人現場では靴をお脱ぎください【1】",
      "",
    ]) expect(isFrontMatter(title), title).toBe(false);
  });
});

describe("cutParts", () => {
  it("cuts whole recordings into 5 to 10 minutes, for every length", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => ({ startMs: i * 7000, endMs: i * 7000 + 6000 }));
    for (let m = 11; m < 200; m++) {
      const parts = cutParts(m * MIN, lines);
      expect(parts[0].fromMs).toBe(0);
      expect(parts[parts.length - 1].toMs).toBe(m * MIN);
      parts.forEach((p, i) => {
        if (i) expect(p.fromMs).toBe(parts[i - 1].toMs);
        expect(p.toMs - p.fromMs, `${m} min`).toBeGreaterThanOrEqual(5 * MIN - 30_000);
        expect(p.toMs - p.fromMs, `${m} min`).toBeLessThanOrEqual(MAX_PART_MS);
      });
    }
  });
  it("ends in the pause after a sentence, never inside one", () => {
    const lines = Array.from({ length: 300 }, (_, i) => ({ startMs: i * 7000, endMs: i * 7000 + 6400 }));
    for (const p of cutParts(30 * MIN, lines).slice(0, -1)) expect(lines.some((l) => l.startMs < p.toMs && p.toMs < l.endMs)).toBe(false);
  });
  it("leaves a short one whole, and cuts evenly without a transcript", () => {
    expect(cutParts(4 * MIN, [])).toEqual([{ fromMs: 0, toMs: 4 * MIN }]);
    expect(cutParts(15 * MIN, []).map((p) => p.toMs)).toEqual([7.5 * MIN, 15 * MIN]);
    expect(cutParts(0, [])).toEqual([]);
  });
});

describe("planQueue", () => {
  const part = (id: number, item: string, heardDaysAgo: number, repeats = 0): Queueable => {
    const lastHeardAt = NOW - heardDaysAgo * DAY;
    return { id, kind: "book", item, lastHeardAt, repeats, dueAt: dueAfter(repeats, lastHeardAt)! };
  };
  const ids = (ps: { id: number }[]) => ps.map((p) => p.id);

  it("plays what is most overdue for its wait first", () => {
    // 6 of 3 days, 12 of 10, 33 of 30.
    expect(ids(planQueue([part(1, "a", 33, 2), part(2, "b", 12, 1), part(3, "c", 6)], NOW, 3))).toEqual([3, 2, 1]);
  });
  it("never the same source twice running while there is another", () => {
    const road = planQueue([part(1, "a", 9), part(2, "a", 9), part(3, "a", 9), part(4, "b", 4), part(5, "c", 1)], NOW, 5);
    expect(ids(road)).toEqual([1, 4, 2, 5, 3]);
    expect(ids(planQueue([part(1, "a", 9), part(4, "b", 4)], NOW, 1, [{ source: "book:a", old: false }]))).toEqual([4]);
  });
  it("then takes the soonest due, so it never runs dry", () => {
    expect(ids(planQueue([part(1, "a", 1), part(2, "b", 2), part(3, "c", 4)], NOW, 9))).toEqual([3, 2, 1]);
  });
  it("lets at most one old part in three through", () => {
    const old = Array.from({ length: 9 }, (_, i) => part(i + 1, `old${i}`, 300));
    const fresh = Array.from({ length: 8 }, (_, i) => part(i + 100, `new${i}`, 5));
    const road = planQueue([...old, ...fresh], NOW, 12);
    expect(road.map((p) => p.old)).toEqual([true, false, false, true, false, false, true, false, false, true, false, false]);
    expect(sourceOf(road[0])).toBe("book:old0");
  });
});
