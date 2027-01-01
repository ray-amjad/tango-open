import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { HttpError } from "@/server/errors";
import { buildMcpServer, logArgs, SHAPES } from "@/server/mcp";
import { BOOKKEEPING_FIELDS, releasesHold, SHOWN_FIELDS } from "@/server/notes";
import { dateOfDay, dayOfDate } from "@/lib/time";

const CRT = 1698001200000; // 2023-10-23 04:00 JST

async function connect() {
  const server = buildMcpServer(() => {
    throw new HttpError(503, "db must not be touched");
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const parse = <K extends keyof typeof SHAPES>(tool: K, args: unknown) => z.object(SHAPES[tool]).safeParse(args);

describe("mcp tools", () => {
  it("lists every tool with a description and schema", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(SHAPES).sort());
    for (const t of tools) {
      expect(t.description?.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
    }
    const create = tools.find((t) => t.name === "create_note")!;
    expect(create.inputSchema.required).toEqual(expect.arrayContaining(["word_form", "reading", "sentence"]));
    expect(client.getInstructions()).toMatch(/create_upload_urls/);
  });

  it("rejects invalid arguments before touching the database", async () => {
    const client = await connect();
    const bad: [string, Record<string, unknown>][] = [
      ["create_note", { word_form: "詩吟", reading: "しぎん" }],
      ["create_note", { word_form: "詩吟", reading: "しぎん", sentence: "x", sentence_audio_key: "../etc/passwd" }],
      ["create_note", { word_form: "詩吟", reading: "しぎん", sentence: "x", tags: ["two words"] }],
      ["update_note", { id: "n_1", sentence: "x" }],
      ["get_note", {}],
      ["create_upload_urls", { files: [{ content_type: "text/html" }] }],
      ["create_upload_urls", { files: [] }],
      ["set_due", { card_ids: ["c_1"], date: "tomorrow" }],
      ["set_due", { card_ids: ["c_1"], days: -1 }],
      ["search_notes", { limit: 1000 }],
      ["move_cards", { card_ids: ["c_1"] }],
      ["create_deck", { name: "" }],
      ["create_deck", { name: "x".repeat(201) }],
      ["reposition_new_cards", { card_ids: ["c_1"], position: "middle" }],
      ["fail_cards", { card_ids: "c_1" }],
    ];
    for (const [name, args] of bad) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(JSON.stringify(r.content)).toMatch(/validation/i);
    }
  });

  it("valid arguments reach the handler", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "get_note", arguments: { id: "n_1" } });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("db must not be touched");
  });

  it("applies defaults and accepts nullable keys", () => {
    expect(parse("search_notes", {}).data).toEqual({ limit: 20, offset: 0 });
    expect(parse("get_note", { id: "n_1" }).data?.max_field_chars).toBe(4000);
    expect(parse("update_note", { id: "n_1", version: 3, picture_key: null, pitch_accents: null }).success).toBe(true);
    expect(parse("create_note", { word_form: "詩吟", reading: "しぎん", sentence: "<b>詩吟</b>", sentence_audio_key: "media/01J0000000000000000000000A.mp3", pitch_accents: [0] }).success).toBe(true);
    expect(parse("forget_cards", { note_ids: ["n_1"] }).data).toEqual({ note_ids: ["n_1"], reset_counts: false });
    expect(parse("reposition_new_cards", { card_ids: ["c_1"] }).data).toEqual({ card_ids: ["c_1"], position: "front" });
    expect(parse("create_note", { word_form: "詩吟", reading: "しぎん", sentence: "x" }).data?.queue_next).toBe(false);
  });

  it("update_note clears ai_instructions on a content change unless the call sets it", () => {
    const clears = (args: Record<string, unknown>) => releasesHold(parse("update_note", { id: "n_1", version: 2, ...args }).data!);
    expect(clears({ explanation: "fixed" })).toBe(true);
    expect(clears({ sentence_audio_key: null })).toBe(true);
    expect(clears({ pitch_accents: [0] })).toBe(true);
    expect(clears({ pitch_accents: null })).toBe(true);
    expect(clears({ english: "fixed", ai_instructions: "Still: the audio" })).toBe(false);
    expect(clears({ english: "fixed", ai_instructions: "" })).toBe(false); // explicit: cleared by the call itself
    expect(clears({ tags: ["grammar"] })).toBe(false);
    // Bookkeeping fields the learner does not review: archiving before a rewrite, a frequency backfill, a source fix.
    expect(clears({ previous_versions: "<div>old sentence</div>" })).toBe(false);
    expect(clears({ frequency: "1200" })).toBe(false);
    expect(clears({ source_url: "https://example.com" })).toBe(false);
    expect(clears({ tags: ["a"], previous_versions: "old", frequency: "5", source_url: "https://x.y" })).toBe(false);
    expect(clears({ previous_versions: "old", sentence: "<b>new</b>" })).toBe(true);
    for (const k of ["word_form", "reading", "sentence", "explanation", "english", "picture_text"]) expect(clears({ [k]: "x" })).toBe(true);
    for (const k of ["sentence_audio_key", "explanation_audio_key", "picture_key"]) expect(clears({ [k]: null })).toBe(true);
    expect(clears({ allow_duplicate: true })).toBe(false);
    expect(clears({})).toBe(false);
  });

  it("every update_note field is either shown (releases a held card) or bookkeeping", () => {
    // A new note field must be sorted into one list, or the shared release rule silently ignores it.
    const fields = Object.keys(SHAPES.update_note).filter((k) => !["id", "version", "allow_duplicate", "ai_instructions"].includes(k));
    expect([...SHOWN_FIELDS, ...BOOKKEEPING_FIELDS].sort()).toEqual(fields.sort());
  });

  it("truncates long strings in logged args", () => {
    const big = "<div>" + "あ".repeat(5000) + "</div>";
    const out = logArgs({ definition: big, tags: ["a"], nested: [{ x: big }] }) as { definition: string; nested: { x: string }[] };
    expect(out.definition.length).toBeLessThan(350);
    expect(out.definition).toMatch(/\[\+4711 chars\]$/);
    expect(out.nested[0].x.length).toBeLessThan(350);
  });

  it("keeps the first 50 items of a long logged array (a put_transcript's sentences)", () => {
    const out = logArgs({ sentences: Array.from({ length: 120 }, (_, i) => ({ text: `s${i}` })) }) as { sentences: unknown[] };
    expect(out.sentences).toHaveLength(51);
    expect(out.sentences[50]).toBe("[+70 items]");
  });
});

describe("dates", () => {
  it("maps Japan calendar dates to day numbers", () => {
    expect(dayOfDate("2023-10-23", CRT)).toBe(0);
    expect(dayOfDate("2026-10-04", CRT)).toBe(1077);
    expect(dateOfDay(1077, CRT)).toBe("2026-10-04");
  });
});
