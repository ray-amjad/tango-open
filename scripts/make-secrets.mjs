#!/usr/bin/env node
// Writes the app's own secrets to a git-ignored file. Existing files are never overwritten.
//
//   node scripts/make-secrets.mjs            .dev.vars, for local use (password: local-dev-password, which the tests use)
//   node scripts/make-secrets.mjs --remote   .prod.vars, for `wrangler secret bulk .prod.vars`
//                                            (asks for the login password; or PASSWORD=… in the environment)
// It prints names, never values.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const remote = process.argv.includes("--remote");
const file = path.join(ROOT, remote ? ".prod.vars" : ".dev.vars");
if (existsSync(file)) {
  console.log(`${path.basename(file)} is already there: left as it is.`);
  process.exit(0);
}

let password = "local-dev-password";
if (remote) {
  password = process.env.PASSWORD ?? "";
  if (!password) {
    if (!process.stdin.isTTY) {
      console.error("No terminal to ask in: run this yourself, or set PASSWORD.");
      process.exit(1);
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    password = await rl.question("Choose the login password for your Tango (12 characters or more): ");
    rl.close();
  }
  if (password.length < 12) {
    console.error("Use at least 12 characters.");
    process.exit(1);
  }
}

const hash = execFileSync(process.execPath, [path.join(ROOT, "scripts/hash-password.mjs")], { env: { ...process.env, PW: password }, encoding: "utf8" }).trim();
const lines = [
  hash,
  `SESSION_SECRET=${randomBytes(48).toString("base64")}`,
  `MCP_TOKEN=${randomBytes(32).toString("hex")}`,
  `ADMIN_TOKEN=${randomBytes(32).toString("hex")}`,
  `VAPID_SECRET=${randomBytes(32).toString("hex")}`,
];
// Locally, uploads go to the Worker itself (LOCAL_UPLOADS), so the R2 keys are stand-ins.
if (!remote) lines.push("R2_ACCESS_KEY_ID=local", "R2_SECRET_ACCESS_KEY=local", "GEMINI_API_KEY=", "LOCAL_UPLOADS=1");
writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
console.log(`Wrote ${path.basename(file)}: ${lines.map((l) => l.split("=")[0]).join(", ")}`);
