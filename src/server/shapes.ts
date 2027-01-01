// Zod shapes shared by the MCP tools (src/server/mcp.ts) and the 見る publish validation (src/server/watch.ts).
import { z } from "zod";
import { MEDIA_KEY } from "./media";

export const id = z.string().min(1).max(64);
export const mediaKey = z
  .string()
  .regex(MEDIA_KEY, "a key returned by create_upload_urls (media/<id>.<ext>) or one already on a note")
  .nullable()
  .optional();
export const tag = z.string().min(1).max(100).regex(/^\S+$/, "tags cannot contain spaces (use :: for hierarchy)");
export const html = (max: number, what: string) => z.string().max(max).optional().describe(what);
export const pitch = z
  .array(z.number().int().min(0).max(20))
  .max(4)
  .describe("Downstep positions: 0 = heiban, 1 = atamadaka, n = drop after mora n (n = mora count is odaka). Usually one value.");

export const fieldShape = {
  word_form: z.string().min(1).max(200).describe("Target word in dictionary form as written, e.g. 詩吟. Plain text, no furigana."),
  reading: z.string().max(200).describe("Reading of word_form in kana, e.g. しぎん. Used for the duplicate check and pitch lookup."),
  sentence: z.string().min(1).max(20_000).describe("The mined Japanese sentence (front of the card). HTML allowed; wrap the target word in <b>…</b>."),
  explanation: html(50_000, "Explanation of the word in this sentence (back of the card). Plain text or HTML."),
  english: html(20_000, "English version of the explanation, hidden on the card until the learner asks for it. HTML; wrap the target word in <b>…</b>."),
  sentence_audio_key: mediaKey.describe("Audio of the sentence: a key from create_upload_urls, uploaded first. null clears."),
  explanation_audio_key: mediaKey.describe("Audio of the explanation (e.g. TTS): a key from create_upload_urls. null clears."),
  picture_key: mediaKey.describe("Screenshot/image for the card: a key from create_upload_urls. null clears."),
  picture_text: z.string().max(500).optional().describe("Plain text shown where the picture goes when there is none, e.g. the source title [Witcher 3]."),
  source_url: z.string().max(2000).optional().describe("Where the sentence came from (URL)."),
  frequency: z.string().max(200).optional().describe("Frequency rank/label of the word, plain text."),
  ai_instructions: z
    .string()
    .max(5000)
    .optional()
    .describe("The learner's note for AI agents on what to fix in this card. While non-empty the card is held out of review (its scheduling is kept); \"\" releases it."),
  previous_versions: html(50_000, "Archive of earlier sentences/explanations, newest first (HTML). Write the whole field: what you send replaces it."),
  tags: z.array(tag).max(50).optional().describe("Replaces all tags. e.g. [\"source::netflix\"]."),
};

