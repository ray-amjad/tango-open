import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";
import hooks from "eslint-plugin-react-hooks";

export default defineConfig([
  globalIgnores(["dist/**", ".wrangler/**", "node_modules/**", "pipeline/*/node_modules/**", "pipeline/*/work/**", "pipeline/*/packages/**", "cloudflare-env.d.ts", "import/out/**", "tests/e2e/.results/**", "playwright-report/**"]),
  ...tseslint.configs.recommended,
  { files: ["web/**/*.{ts,tsx}"], plugins: { "react-hooks": hooks }, rules: hooks.configs.recommended.rules },
  { rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }] } },
]);
