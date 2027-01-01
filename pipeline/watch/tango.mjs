#!/usr/bin/env node
// Tango over MCP, for the scripts here and for one-off calls:
//   node tango.mjs <tool> ['<json arguments>' | @file.json]      prints the tool's JSON answer
// TANGO_URL is the Tango to talk to (default http://localhost:8788) and TANGO_MCP_TOKEN its MCP token; against localhost
// MCP_TOKEN in the repo's .dev.vars works too. Needs `pnpm install` at the repo root (the MCP client).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { directTango, tangoUrl, tokenFor } from '../../scripts/publish-watch-package.mjs'

/** { call(tool, args), close() } */
export async function connect (url) {
  const base = tangoUrl(url)
  return directTango(base, tokenFor(base))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [tool, json = '{}'] = process.argv.slice(2)
  if (!tool) { console.error("usage: node tango.mjs <tool> ['<json arguments>' | @file.json]"); process.exit(2) }
  try {
    const args = JSON.parse(json.startsWith('@') ? fs.readFileSync(json.slice(1), 'utf8') : json)
    const t = await connect()
    try { console.log(JSON.stringify(await t.call(tool, args), null, 1)) } finally { await t.close() }
  } catch (e) {
    console.error(e.cause?.message ?? e.message)
    process.exitCode = 1
  }
}
