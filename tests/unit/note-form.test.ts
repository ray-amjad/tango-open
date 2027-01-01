import { describe, expect, it } from "vitest";
import { releasesHold } from "@/server/notes";
import { noteChanges, type NoteForm } from "../../web/src/noteForm";

const base: NoteForm = {
  word_form: "詩吟",
  reading: "しぎん",
  sentence: "<b>詩吟</b>",
  explanation: "expl",
  english: "eng",
  source_url: "https://a.b",
  tags: "a b",
  pitch: "0",
};

describe("note editor save", () => {
  it("sends nothing when nothing changed (tag spacing and pitch format do not count)", () => {
    expect(noteChanges(base, { ...base })).toEqual({});
    expect(noteChanges(base, { ...base, tags: " a  b ", pitch: " 0 " })).toEqual({});
  });

  it("a bookkeeping-only save keeps a held card held", () => {
    const body = noteChanges(base, { ...base, tags: "a b c", source_url: "https://c.d" });
    expect(body).toEqual({ tags: ["a", "b", "c"], source_url: "https://c.d" });
    expect(releasesHold(body)).toBe(false);
  });

  it("a shown-field save releases a held card", () => {
    const body = noteChanges(base, { ...base, english: "fixed", tags: "a" });
    expect(body).toEqual({ english: "fixed", tags: ["a"] });
    expect(releasesHold(body)).toBe(true);
    expect(releasesHold(noteChanges(base, { ...base, pitch: "" }))).toBe(true);
    expect(noteChanges(base, { ...base, pitch: "" })).toEqual({ pitch_accents: null });
  });

  it("sends the form's pitch along with a word or reading change", () => {
    expect(noteChanges(base, { ...base, reading: "しぎ" })).toEqual({ reading: "しぎ", pitch_accents: [0] });
    expect(noteChanges({ ...base, pitch: "" }, { ...base, pitch: "", word_form: "x" })).toEqual({ word_form: "x", pitch_accents: null });
  });
});
