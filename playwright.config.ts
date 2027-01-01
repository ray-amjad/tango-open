import { defineConfig, devices } from "@playwright/test";

// Local by default: `pnpm preview` (vite build + wrangler dev) on E2E_PORT (8788), reused if already up, so make
// sure nothing else is listening there. Tests answer cards in the local D1, so use a
// database you can throw away: node scripts/init.mjs --samples, pnpm seed:watch --kind=both, pnpm seed:listen. Set E2E_BASE_URL to run against a running deployment instead.
const port = Number(process.env.E2E_PORT ?? 8788);
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${port}`;
const authState = "tests/e2e/.auth/session.json";

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "tests/e2e/.results",
  // Tests share one database (review answers, undo, settings), so they run one at a time.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: { baseURL, trace: "retain-on-failure" },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "desktop",
      testIgnore: [/mobile\.spec\.ts/, /login\.spec\.ts/],
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 860 },
        storageState: authState,
        launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
      },
    },
    {
      name: "mobile",
      testMatch: [/mobile\.spec\.ts/, /watch\.spec\.ts/],
      dependencies: ["setup"],
      // WebKit on Linux refuses the Secure session cookie over http, so there the phone tests need Chromium:
      // E2E_MOBILE_BROWSER=chromium. On a Mac leave it out.
      use: { ...devices["iPhone 15"], ...(process.env.E2E_MOBILE_BROWSER ? { browserName: process.env.E2E_MOBILE_BROWSER as "chromium" } : {}), storageState: authState },
    },
    // Last: the lockout test briefly blocks every sign-in.
    { name: "auth", testMatch: /login\.spec\.ts/, dependencies: ["desktop", "mobile"], use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : { command: `pnpm preview --port ${port}`, url: `${baseURL}/login`, reuseExistingServer: true, timeout: 300_000 },
});
