import { describe, expect, it } from "vitest";
import { contour, makePitch, normalizeWord, patternOf, toMorae } from "@/lib/pitch";

describe("pitch", () => {
  it("splits morae with small kana attached", () => {
    expect(toMorae("きょうしつ")).toEqual(["きょ", "う", "し", "つ"]);
    expect(toMorae("ぎゅうにゅう")).toEqual(["ぎゅ", "う", "にゅ", "う"]);
    expect(toMorae("がっこう")).toEqual(["が", "っ", "こ", "う"]);
  });
  it("names patterns", () => {
    expect(patternOf(0, 3)).toBe("heiban");
    expect(patternOf(1, 3)).toBe("atamadaka");
    expect(patternOf(2, 3)).toBe("nakadaka");
    expect(patternOf(3, 3)).toBe("odaka");
  });
  it("draws contours", () => {
    expect(contour(0, 3)).toEqual({ morae: [false, true, true], particle: true }); // しぎん heiban
    expect(contour(1, 3)).toEqual({ morae: [true, false, false], particle: false });
    expect(contour(2, 4)).toEqual({ morae: [false, true, false, false], particle: false });
    expect(contour(3, 3)).toEqual({ morae: [false, true, true], particle: false }); // odaka drops on the particle
  });
  it("validates downsteps", () => {
    expect(makePitch("しぎん", [0], "kanjium").accents).toEqual([0]);
    expect(() => makePitch("しぎん", [7], "kanjium")).toThrow();
  });
  it("normalises word forms", () => {
    expect(normalizeWord("情け (2)")).toBe("情け");
    expect(normalizeWord("<b>詩吟</b>")).toBe("詩吟");
  });
});
