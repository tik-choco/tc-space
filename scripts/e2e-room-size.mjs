// Reloading in rooms around the size where the app changes what it tells
// mistlib about positions (15 -> 16 -> 15 other people), and in rooms that mix
// two builds. Nothing leaves this machine: a relay inside this process stands
// in for every WebSocket, STUN servers are removed and all other hosts are
// blocked. The WebRTC links between the pages are real.
//
//   node scripts/e2e-room-size.mjs --build new=<dist dir> [--build old=<dist dir>]
//     --gather new:8             8 people enter: how many pairs get linked
//     --size new                 16 people, a 17th joins and leaves
//     --mix new,old,old          one person per build; the first one reloads
//     --voice                    after --gather: whose voice arrives, with and without a link
//     [--people 16] [--rounds 3] [--out results.jsonl]
//
// Two things are timed apart after every reload, always for up to LIMIT_MS:
// `linked` (mistlib lists the other as a neighbour in the room) and `seen` (a
// position sent after the reload arrived, so the avatar is there again).
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'
import { log, sleep } from './e2e-room.mjs'

const LIMIT_MS = 60_000
/** After everyone is back, links must still be there this much later. */
const HOLD_MS = 20_000

const options = (name) => process.argv.flatMap((arg, i, all) => (arg === `--${name}` ? [all[i + 1]] : []))
const option = (name, fallback) => options(name)[0] ?? fallback
const rounds = Number(option('rounds', 3))
const people = Number(option('people', 16))
const out = option('out', null)

/** Serves a build; every build gets its own origin. */
async function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml' }
  const server = createServer((req, res) => {
    let file = path.join(dir, path.normalize(new URL(req.url, 'http://x').pathname))
    try { if (statSync(file).isDirectory()) file = path.join(file, 'index.html') } catch { res.writeHead(404).end(); return }
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

/** Stand-ins for the relays, each with its own delay (ms) as the public ones have. */
const RELAYS = { 'relay-a.test': 30, 'relay-b.test': 80, 'relay-c.test': 160 }

/** The part of a Nostr relay mistlib uses: live events only, nothing stored. */
function relay(delay) {
  const sockets = new Map()
  const matches = (event, filter) =>
    (!filter.kinds || filter.kinds.includes(event.kind)) &&
    (!filter.authors || filter.authors.includes(event.pubkey)) &&
    (!filter.since || event.created_at >= filter.since) &&
    Object.entries(filter).filter(([key]) => key.startsWith('#')).every(([key, values]) =>
      event.tags.some((tag) => tag[0] === key.slice(1) && values.includes(tag[1])))
  const counts = { delay, events: 0, sockets: 0 }
  return {
    counts,
    connect(ws) {
      const subs = new Map()
      sockets.set(ws, subs)
      counts.sockets++
      ws.onClose(() => sockets.delete(ws))
      ws.onMessage((text) => {
        const [kind, a, ...rest] = JSON.parse(String(text))
        if (kind === 'REQ') { subs.set(a, rest); ws.send(JSON.stringify(['EOSE', a])) }
        if (kind === 'CLOSE') subs.delete(a)
        if (kind !== 'EVENT') return
        counts.events++
        ws.send(JSON.stringify(['OK', a.id, true, '']))
        for (const [peer, theirs] of sockets) for (const [id, filters] of theirs) {
          if (filters.some((f) => matches(a, f))) setTimeout(() => { if (sockets.has(peer)) try { peer.send(JSON.stringify(['EVENT', id, a])) } catch { sockets.delete(peer) } }, delay)
        }
      })
    },
  }
}

const relays = () => Object.fromEntries(Object.entries(RELAYS).map(([host, delay]) => [host, relay(delay)]))

const builds = {}
for (const arg of options('build')) {
  const [name, dir] = arg.split('=')
  builds[name] = await serve(path.resolve(dir))
}
const browser = await chromium.launch({
  args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--enable-unsafe-swiftshader', '--disable-features=WebRtcHideLocalIpsWithMdns', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})

/** Somebody who is already in `room`, standing at their own spot on a 2 m grid (the app's resume puts them there). */
async function enter(room, hubs, build, n) {
  const ctx = await browser.newContext({ viewport: { width: 96, height: 72 } })
  await ctx.route((url) => url.hostname !== '127.0.0.1', (route) => (/\/relays\.json$/.test(route.request().url())
    ? route.fulfill({ json: Object.keys(hubs).map((host) => `wss://${host}`), headers: { 'access-control-allow-origin': '*' } })
    : route.abort()))
  await ctx.routeWebSocket(/.*/, (ws) => {
    const hub = hubs[new URL(ws.url()).hostname]
    if (hub) hub.connect(ws)
    else void ws.close() // nothing is ever passed on to a real server
  })
  await ctx.addInitScript(({ room, n, position }) => {
    if (!localStorage.getItem('tc-vrsns2:resume-v1')) {
      localStorage.setItem('tc-vrsns2:locale', 'en')
      localStorage.setItem('tc-vrsns2:onboarding-done', '1')
      localStorage.setItem('tc-vrsns2:profile-v1', JSON.stringify({ name: `P${n}`, color: '#3b82f6' }))
      localStorage.setItem('tc-vrsns2:resume-v1', JSON.stringify({ roomId: room, visibility: 'private', position, updatedAt: Date.now() }))
    }
    const Peer = window.RTCPeerConnection
    window.RTCPeerConnection = class extends Peer { constructor(config) { super({ ...config, iceServers: [] }) } }
    // This many pages rendering in software would starve each other: run the world, but draw nothing.
    for (const draw of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'readPixels']) WebGL2RenderingContext.prototype[draw] = () => {}
    window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 100)
    window.cancelAnimationFrame = (id) => clearTimeout(id)
  }, { room, n, position: { x: (n % 5) * 2 + 1, y: 0, z: Math.floor(n / 5) * 2 + 1, ry: 0 } })
  const page = await ctx.newPage()
  const player = { n, build, ctx, page, errors: [], lines: [] }
  page.on('pageerror', (err) => player.errors.push(String(err).slice(0, 200)))
  page.on('console', (m) => {
    if (/NostrStats|Candidate|GL Driver/.test(m.text())) return
    const text = m.text().replace(/%c(\w+)%c (\S+)%c/, '$1 $2').replace(/ color: .*/s, '').slice(0, 240)
    player.lines.push(`${new Date().toISOString().slice(14, 23)} ${text}`)
  })
  await page.goto(`${builds[build].url}/?debug`, { waitUntil: 'load' })
  player.id = await joined(page)
  return player
}
async function joined(page) {
  await page.waitForFunction(() => window.__vrsnsDebug?.phase === 'joined', null, { timeout: LIMIT_MS })
  return page.evaluate(() => window.__vrsnsDebug.selfId)
}

const look = (p) => p.page.evaluate(() => {
  const d = window.__vrsnsDebug
  return { linked: d.peerScopes?.().room ?? [], seen: d.peers.filter((id) => d.states[id]), at: d.local && [d.local.x, d.local.z] }
})
const forget = (p, ids) => p.page.evaluate((ids) => { for (const id of ids) delete window.__vrsnsDebug.states[id] }, ids)

/** Watches pairs [viewer, other] until all are linked and seen or the limit passes. Seconds, or null. */
async function watch(pairs) {
  const start = Date.now()
  const linked = pairs.map(() => null), seen = pairs.map(() => null)
  const viewers = [...new Set(pairs.map(([a]) => a))]
  while (Date.now() - start < LIMIT_MS && [...linked, ...seen].includes(null)) {
    const views = new Map(await Promise.all(viewers.map(async (v) => [v, await look(v)])))
    const t = Number(((Date.now() - start) / 1000).toFixed(1))
    pairs.forEach(([a, b], i) => {
      if (linked[i] === null && views.get(a).linked.includes(b.id)) linked[i] = t
      if (seen[i] === null && views.get(a).seen.includes(b.id)) seen[i] = t
    })
    await sleep(200)
  }
  return { linked, seen }
}
const everyPair = (all) => all.flatMap((a) => all.filter((b) => b !== a).map((b) => [a, b]))
const summary = (times) => ({ ok: times.filter((t) => t !== null).length, of: times.length, slowest: times.includes(null) ? null : Math.max(...times) })

function record(row) {
  if (out) appendFileSync(out, `${JSON.stringify(row)}\n`)
  log(JSON.stringify(row))
}

/** One person reloads; the pairs among the others must not be disturbed. */
async function reload(all, mover, row) {
  const others = all.filter((p) => p !== mover)
  for (const p of all) p.lines.length = 0
  await mover.page.reload({ waitUntil: 'load' })
  await Promise.all(others.map((p) => forget(p, [mover.id])))
  const from = others.map((o) => [mover, o]), to = others.map((o) => [o, mover])
  const started = joined(mover.page).then((id) => { mover.id = id })
  const { linked, seen } = await watch([...from, ...to])
  await started
  if (seen.includes(null)) keepLogs(all, mover, row)
  // Still together a little later, with fresh positions all round?
  await Promise.all(all.map((p) => forget(p, all.map((o) => o.id))))
  await sleep(HOLD_MS)
  const views = new Map(await Promise.all(all.map(async (p) => [p, await look(p)])))
  const rest = everyPair(all)
  const n = others.length
  record({
    ...row, others: n, mover: mover.build,
    linked: summary(linked.slice(0, n)), // what the fresh page reports; the others may still list the old link
    seesOthers: summary(seen.slice(0, n)), seenByOthers: summary(seen.slice(n)),
    later: { linked: rest.filter(([a, b]) => views.get(a).linked.includes(b.id)).length, seen: rest.filter(([a, b]) => views.get(a).seen.includes(b.id)).length, of: rest.length },
    teardowns: all.reduce((sum, p) => sum + p.lines.filter((l) => l.includes('tearing down')).length, 0),
  })
}

/** Every page's mistlib log since the reload, with names for the ids. */
function keepLogs(all, mover, row) {
  if (!out) return
  const names = (line) => all.reduce((text, p) => text.replaceAll(p.id, `<P${p.n}>`), line)
  const file = `${out.replace(/\.jsonl$/, '')}-${row.build ?? row.builds}-${all.length - 1}-${row.stage.replaceAll(' ', '-')}-${row.round}-${Date.now() % 1e6}.txt`
  writeFileSync(file, all.map((p) => `=== P${p.n}${p === mover ? ' (reloaded)' : ''}\n${p.lines.map(names).join('\n')}`).join('\n\n'))
}

async function gathered(all, row) {
  const { linked, seen } = await watch(everyPair(all))
  record({ ...row, others: all.length - 1, linked: summary(linked), seen: summary(seen) })
}

async function fill(room, hubs, build, count) {
  const all = []
  for (let n = 0; n < count; n += 4) {
    all.push(...await Promise.all(Array.from({ length: Math.min(4, count - n) }, (_, i) => enter(room, hubs, build, n + i))))
  }
  return all
}

/** One size only: how many of the links a room gets, and then --rounds reloads by different people. */
async function gather(build, count) {
  const hubs = relays()
  const all = await fill(`gather-${Date.now().toString(36)}`, hubs, build, count)
  const base = { test: 'gather', build }
  await gathered(all, { ...base, stage: 'gathered' })
  for (let r = 1; r <= rounds; r++) await reload(all, all[r % count], { ...base, stage: 'reload', round: r })
  if (process.argv.includes('--voice')) await voice(all, base)
  await finish(all, hubs)
}

/** Everyone turns on a (synthetic) microphone: does a voice need a link of its own? */
async function voice(all, base) {
  for (const p of all) await p.page.locator('.voice-pill').dispatchEvent('click')
  await sleep(15_000)
  // The synthetic microphone beeps once a second: count only voices that are really sounding.
  const heard = new Map(await Promise.all(all.map(async (p) => [p, await p.page.evaluate(async () => {
    const ids = new Set()
    for (let i = 0; i < 60; i++) {
      for (const [id, v] of Object.entries(window.__vrsnsDebug.voice.peers)) if (v.speaking) ids.add(id)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return [...ids]
  })])))
  const views = new Map(await Promise.all(all.map(async (p) => [p, await look(p)])))
  const count = (linked, voiced) => everyPair(all).filter(([a, b]) => views.get(a).linked.includes(b.id) === linked && heard.get(a).includes(b.id) === voiced).length
  record({ ...base, stage: 'voice', others: all.length - 1, linkedAndHeard: count(true, true), linkedNotHeard: count(true, false), notLinkedButHeard: count(false, true), neither: count(false, false) })
}

async function size(build) {
  const hubs = relays(), room = `size-${Date.now().toString(36)}`
  const all = await fill(room, hubs, build, people)
  const base = { test: 'size', build }
  await gathered(all, { ...base, stage: 'gathered' })
  for (let r = 1; r <= rounds; r++) await reload(all, all[r], { ...base, stage: 'below', round: r })
  const extra = await enter(room, hubs, build, people)
  all.push(extra)
  await gathered(all, { ...base, stage: 'one more joins' })
  for (let r = 1; r <= rounds; r++) await reload(all, all[r], { ...base, stage: 'above', round: r })
  await extra.ctx.close()
  all.pop()
  // Reload at once, while the others are still noticing that someone left.
  for (let r = 1; r <= rounds; r++) await reload(all, all[r], { ...base, stage: 'back below', round: r })
  await finish(all, hubs)
}

async function mix(names) {
  const hubs = relays(), room = `mix-${Date.now().toString(36)}`
  const all = await Promise.all(names.map((build, n) => enter(room, hubs, build, n)))
  const base = { test: 'mix', builds: names.join(',') }
  await gathered(all, { ...base, stage: 'gathered' })
  for (let r = 1; r <= rounds; r++) await reload(all, all[0], { ...base, stage: 'reload', round: r })
  await finish(all, hubs)
}

async function finish(all, hubs) {
  const errors = all.flatMap((p) => p.errors)
  log(`relay ${JSON.stringify(Object.values(hubs).map((h) => h.counts))} page errors ${JSON.stringify(errors.slice(0, 3))}`)
  await Promise.all(all.map((p) => p.ctx.close()))
}

try {
  for (const arg of options('gather')) await gather(arg.split(':')[0], Number(arg.split(':')[1]))
  for (const build of options('size')) await size(build)
  for (const names of options('mix')) await mix(names.split(','))
} finally {
  await browser.close()
  for (const b of Object.values(builds)) b.close()
}
