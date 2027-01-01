import { describe, expect, it } from "vitest";
import { dropUnknownTagTokens, noteMediaKeys, sanitize } from "@/server/notes";

describe("sanitize", () => {
  it("keeps the text after Yomitan pseudo-tags", () => {
    expect(dropUnknownTagTokens("<in>midsummer")).toBe("midsummer");
    expect(sanitize("<ol><li><in>midsummer</li><li>a <to fly> b</li></ol>")).toBe("<ol><li>midsummer</li><li>a  b</li></ol>");
    expect(sanitize("<span>(<n>) noun</span>")).toBe("<span>() noun</span>");
  });
  it("keeps allowed and content tags for the sanitiser", () => {
    expect(dropUnknownTagTokens('<b>x</b><svg viewBox="0 0 1 1"><path d="M0"/></svg><script>y</script>')).toBe(
      '<b>x</b><svg viewBox="0 0 1 1"><path d="M0"/></svg><script>y</script>',
    );
  });
  it("removes scripts, handlers and javascript: urls", () => {
    expect(sanitize('<b onclick="x()">a</b><script>alert(1)</script><a href="javascript:x">l</a>')).toBe(
      '<b>a</b><a target="_blank" rel="noopener noreferrer">l</a>',
    );
    expect(sanitize("<textarea>gone</textarea>ok")).toBe("ok");
  });
  it("leaves plain text alone", () => {
    expect(sanitize("気迫  \n強い & 気持ち")).toBe("気迫  \n強い & 気持ち");
    expect(sanitize("")).toBe("");
  });
  it("serves uploaded images from /m/", () => {
    expect(sanitize('<img src="media/01J0000000000000000000000A.png">')).toBe('<img src="/m/media/01J0000000000000000000000A.png" />');
    expect(sanitize('<img src="/m/media/abc.webp">')).toBe('<img src="/m/media/abc.webp" />');
  });
  it("drops images from other hosts", () => {
    expect(sanitize('<img src="https://evil.example/t.gif"><img src="//evil.example/t.gif"><img src="data:image/png;base64,AA">')).toBe("<img /><img /><img />");
  });
  it("collects media keys from key fields and HTML", () => {
    const keys = noteMediaKeys({
      sentenceAudioKey: "media/a.mp3",
      pictureKey: null,
      sentence: "x[sound:media/b.mp3]",
      definition: '<img src="/m/media/c.webp"><img src="/m/media/c.webp">',
    });
    expect([...keys].sort()).toEqual(["media/a.mp3", "media/b.mp3", "media/c.webp"]);
  });
});
