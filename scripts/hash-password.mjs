// Usage: node scripts/hash-password.mjs (prompts for the password, prints APP_PASSWORD_HASH=...)
// scripts/make-secrets.mjs does this and every other secret; use this one to change the password later.
import { createInterface } from "node:readline/promises";
import { webcrypto as crypto } from "node:crypto";

let pw = process.env.PW;
if (!pw) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  pw = await rl.question("Password: ");
  rl.close();
}
const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
const b64 = (u) => Buffer.from(u).toString("base64");
console.log(`APP_PASSWORD_HASH=pbkdf2:100000:${b64(salt)}:${b64(new Uint8Array(bits))}`);
