import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  // The expected dates in the tests are Japan's, whatever time zone the learner has set.
  plugins: [
    {
      name: "tests-in-japan-time",
      transform: (code, id) =>
        id.endsWith("/src/lib/time.ts")
          ? code.replace(/TZ_OFFSET_HOURS = [^;]+;/, "TZ_OFFSET_HOURS = 9;").replace(/TZ_NAME = [^;]+;/, 'TZ_NAME = "Japan time";')
          : undefined,
    },
  ],
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: { include: ["tests/unit/**/*.test.ts"] },
});
