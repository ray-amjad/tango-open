import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MEDIA_PATH } from "@/lib/contract";

// wrangler.jsonc can't import MEDIA_PATH, so this keeps the two spellings of the media prefix together.
describe("MEDIA_PATH", () => {
  it("is routed to the Worker by wrangler.jsonc run_worker_first", () => {
    const wrangler = readFileSync(path.resolve(__dirname, "../../wrangler.jsonc"), "utf8");
    const runFirst = wrangler.match(/"run_worker_first"\s*:\s*\[([^\]]*)\]/)?.[1] ?? "";
    expect(runFirst).toContain(`"${MEDIA_PATH}*"`);
  });
});
