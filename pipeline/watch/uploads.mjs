#!/usr/bin/env node
// usage: node uploads.mjs [days=3]   -> "id TAB channel_id TAB domain" per new upload of the channels in channels.json,
// from YouTube's public RSS feeds, without the ids in done.txt. candidates.sh runs it.
import fs from 'node:fs'

const here = (f) => new URL(f, import.meta.url)
if (!fs.existsSync(here('channels.json'))) {
  console.error('channels.json is missing: copy channels.example.json to channels.json and put the channels you watch in it')
  process.exit(1)
}
const channels = JSON.parse(fs.readFileSync(here('channels.json'), 'utf8')).filter((c) => !/REPLACE/.test(c.channel_id))
if (!channels.length) { console.error('channels.json has no channels yet'); process.exit(1) }
const since = Date.now() - Number(process.argv[2] ?? 3) * 86_400_000
const done = new Set(fs.existsSync(here('done.txt')) ? fs.readFileSync(here('done.txt'), 'utf8').split('\n').map((l) => l.trim()) : [])
let failed = 0, n = 0
for (const c of channels) {
  try {
    const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(c.channel_id)}`, { signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(String(res.status))
    for (const entry of (await res.text()).split('<entry>').slice(1)) {
      const id = /<yt:videoId>([\w-]{11})</.exec(entry)?.[1], at = Date.parse(/<published>([^<]+)</.exec(entry)?.[1] ?? '')
      if (!id || !(at >= since) || done.has(id)) continue
      console.log([id, c.channel_id, c.domain ?? ''].join('\t')); n++
    }
  } catch (e) { failed++; console.error(`${c.name ?? c.channel_id}: feed not read (${e.message})`) }
}
console.error(`${n} new uploads in ${channels.length - failed} of ${channels.length} channels`)
