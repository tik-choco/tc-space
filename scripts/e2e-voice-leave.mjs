// When somebody leaves, changes rooms or drops off the network, how long does
// voice still travel? Two rooms that share the discovery lobby: P0 and P1 in
// one, P2 in the other. Three things are timed apart:
//   sent      the last voice packet the one who stayed (P1) sent
//   received  the last voice packet that came in to the one who left (P0)
//   played    the last time P0 still played somebody's voice
// and afterwards P0 comes back and both must be heard again.
//
//   node scripts/e2e-voice-leave.mjs [--build <dist dir>] [--repeat 3] [--check] [--out x.jsonl]
//
// --check fails when voice crosses rooms or outlives the limits below.
// Nothing leaves this machine (see startRelays); the WebRTC links are real.
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'
import { ISOLATED_ARGS, isolate, log, sleep, startRelays, waitFor } from './e2e-room.mjs'
import { serveBuild } from './serve-build.mjs'

const option = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  return at < 0 ? fallback : process.argv[at + 1]
}
const check = process.argv.includes('--check')
const out = option('out', null)
/** One round trip, the round of samples, and a busy machine. */
const LEAVE_LIMIT_MS = 1000
/** A connection that just goes silent is given up by WebRTC after several seconds. */
const CUT_LIMIT_MS = 9000
const WATCH_MS = 14_000
const failures = []

/** Runs in the page before the app: samples the voice packets of all connections, and what is played. */
function sample() {
  localStorage.setItem('tc-vrsns2:locale', 'en')
  localStorage.setItem('tc-vrsns2:onboarding-done', '1')
  for (const draw of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'readPixels']) WebGL2RenderingContext.prototype[draw] = () => {}
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 50)
  window.cancelAnimationFrame = (id) => clearTimeout(id)
  window.__last = { sent: 0, received: 0, played: {} }
  const seen = new Map()
  const tick = async () => {
    for (const pc of window.__peers) {
      if (pc.connectionState === 'closed') continue
      for (const r of (await pc.getStats()).values()) {
        if (r.kind !== 'audio' || (r.type !== 'outbound-rtp' && r.type !== 'inbound-rtp')) continue
        const count = r.packetsSent ?? r.packetsReceived, key = `${window.__peers.indexOf(pc)}/${r.id}`
        if (count > (seen.get(key) ?? 0)) window.__last[r.type === 'outbound-rtp' ? 'sent' : 'received'] = Date.now()
        seen.set(key, count)
      }
    }
    for (const [id, v] of Object.entries(window.__vrsnsDebug?.voice?.peers ?? {})) if (v.speaking) window.__last.played[id] = Date.now()
    setTimeout(tick, 50)
  }
  void tick()
}

async function enter(ports, url, n, room) {
  const server = await chromium.launchServer({
    args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', ...ISOLATED_ARGS],
  })
  const browser = await chromium.connect(server.wsEndpoint())
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 }, permissions: ['microphone'] })
  await isolate(ctx, ports)
  await ctx.addInitScript(sample)
  const page = await ctx.newPage()
  const p = { name: `P${n}`, server, page, errors: [] }
  page.on('pageerror', (err) => p.errors.push(String(err).slice(0, 200)))
  await page.goto(`${url}/?debug`, { waitUntil: 'load' })
  await join(p, room)
  return p
}

async function join(p, room) {
  await p.page.getByPlaceholder('lobby').fill(room)
  await p.page.getByPlaceholder('Your name').fill(p.name)
  await p.page.locator('.join-submit').dispatchEvent('click')
  await waitFor(p.page, () => window.__vrsnsDebug?.phase === 'joined' && window.__vrsnsDebug.voice, null, `${p.name} joined`)
  p.id = await p.page.evaluate(() => window.__vrsnsDebug.selfId)
  await p.page.locator('.voice-pill').dispatchEvent('click')
}
async function leave(p) {
  await p.page.locator('.hud-menu-btn').dispatchEvent('click')
  const at = Date.now()
  await p.page.getByRole('button', { name: 'Leave', exact: true }).dispatchEvent('click')
  return at
}

/** ms until both hear each other, counted from `since`. */
async function bothHeard(a, b, since, what) {
  await Promise.all([[a, b], [b, a]].map(([x, y]) =>
    waitFor(x.page, ({ id, since }) => (window.__last.played[id] ?? 0) > since, { id: y.id, since }, `${what}: ${x.name} hears ${y.name}`, 60_000)))
  return Date.now() - since
}
const last = (p) => p.page.evaluate(() => window.__last)
const after = (time, since) => Math.max(0, time - since)

/** After P0 is gone at `at`: when did the last of P1's voice go out, come in, and sound? */
async function trail(p0, p1, at) {
  const [gone, stayed] = await Promise.all([last(p0), last(p1)])
  return {
    sentMs: after(stayed.sent, at),
    receivedMs: p0 ? after(gone.received, at) : null,
    playedMs: after(gone.played[p1.id] ?? 0, at),
    playedByStayedMs: after(stayed.played[p0.id] ?? 0, at),
  }
}

function record(row, limit) {
  if (out) appendFileSync(out, `${JSON.stringify(row)}\n`)
  log(JSON.stringify(row))
  for (const key of ['sentMs', 'receivedMs']) if (limit && row[key] > limit) failures.push(`${row.step}: ${key} ${row[key]}`)
  for (const key of ['playedMs', 'playedByStayedMs']) if (limit && row[key] > limit + 1000) failures.push(`${row.step}: ${key} ${row[key]}`) // the display holds a voice for a moment
}

async function run(url, n) {
  const relays = await startRelays(), people = []
  const [a, b] = [`leave-${Date.now().toString(36)}-a`, `leave-${Date.now().toString(36)}-b`]
  try {
    people.push(...await Promise.all([a, a, b].map((room, i) => enter(relays.ports, url, i, room))))
    const [p0, p1, p2] = people
    const crossed = async (step) => {
      const views = await Promise.all(people.map(last)), room = p0.room ?? a
      const apart = room === a ? [[0, 2], [1, 2]] : [[0, 1], [1, 2]]
      const heard = apart.flatMap(([x, y]) => [[x, y], [y, x]]).filter(([x, y]) => (views[x].played[people[y].id] ?? 0) > p0.since)
      if (heard.length) failures.push(`${step}: heard across rooms ${JSON.stringify(heard)}`)
      return heard.length
    }
    const start = Date.now()
    p0.since = start
    const lobby = () => Promise.all(people.map((p) => p.page.evaluate(() => window.__vrsnsDebug.peerScopes().strangers.length)))
    record({ run: n, step: 'together', bothHeardMs: await bothHeard(p0, p1, start, 'together') })
    await sleep(6000) // lobby links form too
    const alone = await last(p2)
    record({ run: n, step: 'apart', lobbyLinks: await lobby(), heardAcross: await crossed('apart'), aloneSent: alone.sent, aloneReceived: alone.received })
    if (alone.sent || alone.received) failures.push('apart: voice packets crossed rooms')

    let at = await leave(p0)
    await sleep(WATCH_MS)
    record({ run: n, step: 'left', ...await trail(p0, p1, at) }, LEAVE_LIMIT_MS)
    at = Date.now()
    await join(p0, a)
    record({ run: n, step: 'came back', bothHeardMs: await bothHeard(p0, p1, at, 'came back') })
    await sleep(6000)

    at = await leave(p0)
    await join(p0, b)
    Object.assign(p0, { room: b, since: at + LEAVE_LIMIT_MS + 1000 })
    const moved = await bothHeard(p0, p2, at, 'moved')
    await sleep(WATCH_MS)
    const { sentMs, playedMs, playedByStayedMs } = await trail(p0, p1, at)
    record({ run: n, step: 'moved', bothHeardInNewRoomMs: moved, sentMs, playedMs, playedByStayedMs, heardAcross: await crossed('moved') }, LEAVE_LIMIT_MS)

    at = await leave(p0)
    await join(p0, a)
    Object.assign(p0, { room: a, since: at + LEAVE_LIMIT_MS + 1000 })
    record({ run: n, step: 'moved back', bothHeardMs: await bothHeard(p0, p1, at, 'moved back') })
    await sleep(6000)

    // No goodbye, no closed connection: the whole browser stops, then goes on.
    const group = -p0.server.process().pid
    at = Date.now()
    process.kill(group, 'SIGSTOP')
    await sleep(WATCH_MS + 2000)
    const stayed = await last(p1), resumed = Date.now()
    process.kill(group, 'SIGCONT')
    record({ run: n, step: 'cut off', sentMs: after(stayed.sent, at), playedByStayedMs: after(stayed.played[p0.id] ?? 0, at) }, CUT_LIMIT_MS)
    record({ run: n, step: 'connection back', bothHeardMs: await bothHeard(p0, p1, resumed + 500, 'connection back') + 500 })
    for (const p of people) if (p.errors.length) failures.push(`${p.name} page errors ${p.errors[0]}`)
  } finally {
    await Promise.all(people.map((p) => { try { process.kill(-p.server.process().pid, 'SIGCONT') } catch { /* gone */ } return p.server.close() }))
    relays.stop()
  }
}

const build = await serveBuild(path.resolve(option('build', 'dist')))
try {
  for (let n = 1; n <= Number(option('repeat', 1)); n++) await run(build.url, n).catch((err) => { failures.push(String(err)); record({ run: n, failed: String(err).slice(0, 200) }) })
} finally {
  build.close()
}
if (failures.length) log(`FAILED\n${failures.join('\n')}`)
else log('VOICE-LEAVE PASSED')
process.exit(check && failures.length ? 1 : 0)
