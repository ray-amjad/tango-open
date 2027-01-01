#!/usr/bin/env node
// usage: node snapshot.mjs   -> lib/snap.json: every note in Tango with its card's state (export_snapshot)
import fs from 'node:fs'
import { connect } from './tango.mjs'

const tango = await connect().catch((e) => { console.error(`Tango can't be reached: ${e.cause?.message ?? e.message}`); process.exit(1) })
try {
  const { download_url } = await tango.call('export_snapshot', { lean: true })
  const res = await fetch(download_url).catch((e) => ({ ok: false, status: e.cause?.code ?? e.message }))
  if (!res.ok) throw new Error(`the snapshot could not be downloaded from ${new URL(download_url).host} (${res.status})`)
  const snap = await res.json()
  fs.writeFileSync(new URL('lib/snap.json', import.meta.url), JSON.stringify(snap))
  console.log(`${snap.notes.length} notes`)
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
} finally { await tango.close() }
