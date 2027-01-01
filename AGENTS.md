# Tango

A single-user Japanese study app on one Cloudflare Worker. Setting it up: `SETUP.md`. How it works: `docs/ARCHITECTURE.md`. MCP: `docs/MCP.md`.

- `src/worker/` is the Worker (Hono); it only serves `/api/*` and `/m/*`. `src/server/` holds the server logic, `src/db/schema.ts` the Drizzle schema.
- `web/` is the Vite + Preact SPA, built to `dist/` and served as static assets. Its security headers are in `web/public/_headers`.
- `src/lib/` is shared by both sides (FSRS, scheduler, pitch, time). The reviewer's optimistic queue is `web/src/queue.ts`.
- `pipeline/` and `.claude/skills/sentence-mining/` run on the learner's computer and talk to Tango over MCP only.
- Local: `pnpm preview` builds and serves on :8788. `pnpm dev` adds Vite with hot reload on :5173.
- Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`. Unit tests need `.dev.vars` (`node scripts/make-secrets.mjs`).
- Browser tests answer cards and use up the day's new ones, so start from an empty local database each time. With the app stopped:
  `rm -rf .wrangler/state && pnpm db:migrate:local`; start `pnpm preview`; then `node scripts/init.mjs --samples && pnpm seed:watch --kind=both && pnpm seed:listen && pnpm test:e2e`.
  **That deletes the local cards**: ask first if the learner studies locally. The phone tests use WebKit; on Linux run them with `E2E_MOBILE_BROWSER=chromium`.
- Migrations (`drizzle/`) must only add: the old Worker keeps serving until the new one is deployed. Apply them before `pnpm run deploy` (bare `pnpm deploy` is pnpm's own command).
- No tool or route may rewrite review history. `forget_cards` and the like add rows.
- Never print or commit `.dev.vars`, `.prod.vars` or `.env`.
