// Who reaches whom in a room of a given size, and after somebody reloads.
// Three things are timed apart, for every pair and with the same limit:
//   linked  mistlib lists the other as a neighbour in the room
//   seen    a position sent after the reload arrived, so the avatar is there
//   heard   the other's (synthetic) microphone sounds in this page
// Every build gets the same room, the same 2 m grid, the same limits.
//
//   node scripts/e2e-room-reach.mjs --build a=<dist dir> [--build b=<dist dir>]
//     --room a:12        12 people of build a (repeatable; run in turn)
//     --room a,b,b       one person per build; the first one reloads every time
//     --apart a            2 people in one room, 1 in another: whose voice crosses
//     [--rounds 3] [--repeat 1] [--per-browser 2] [--no-voice] [--out x.jsonl]
//
// Nothing leaves this machine: the relays are local processes, STUN servers are
// removed, and the browsers can resolve no host but 127.0.0.1. The WebRTC links
// are real. People are spread over several browser processes.
import { appendFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'
import { ISOLATED_ARGS, isolate, log, sleep, startRelays } from './e2e-room.mjs'
import { serveBuild } from './serve-build.mjs'

const LIMIT_MS = 60_000
/** After that, everyone is checked once more over this long. */
const HOLD_MS = 20_000
const options = (name) => process.argv.flatMap((arg, i, all) => (arg === `--${name}` ? [all[i + 1]] : []))
const option = (name, fallback) => options(name)[0] ?? fallback
const rounds = Number(option('rounds', 3))
const repeat = Number(option('repeat', 1))
const perBrowser = Number(option('per-browser', 2))
const withVoice = !process.argv.includes('--no-voice')
const out = option('out', null)

const builds = {}
for (const arg of options('build')) {
  const [name, dir] = arg.split('=')
  builds[name] = await serveBuild(path.resolve(dir))
}

const launch = () => chromium.launch({
  args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--enable-unsafe-swiftshader', '--disable-features=WebRtcHideLocalIpsWithMdns', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', ...ISOLATED_ARGS],
})

/** Runs in the page before the app does. */
function prepare({ room, n, position }) {
  if (!localStorage.getItem('tc-vrsns2:resume-v1')) {
    localStorage.setItem('tc-vrsns2:locale', 'en')
    localStorage.setItem('tc-vrsns2:onboarding-done', '1')
    localStorage.setItem('tc-vrsns2:profile-v1', JSON.stringify({ name: `P${n}`, color: '#3b82f6' }))
    localStorage.setItem('tc-vrsns2:resume-v1', JSON.stringify({ roomId: room, visibility: 'private', position, updatedAt: Date.now() }))
  }
  // This many pages rendering in software would starve each other: run the world, but draw nothing.
  for (const draw of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'readPixels']) WebGL2RenderingContext.prototype[draw] = () => {}
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 100)
  window.cancelAnimationFrame = (id) => clearTimeout(id)
  // The synthetic microphone beeps about once a second: note every voice that sounds, and how late timers run.
  window.__heard = {}
  window.__lag = 0
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    window.__lag = Math.max(window.__lag, now - last - 50)
    last = now
    for (const [id, v] of Object.entries(window.__vrsnsDebug?.voice?.peers ?? {})) if (v.speaking) window.__heard[id] = true
  }, 50)
}

async function enter(browser, room, ports, build, n) {
  const ctx = await browser.newContext({ viewport: { width: 96, height: 72 }, permissions: ['microphone'] })
  await isolate(ctx, ports)
  await ctx.addInitScript(prepare, { room, n, position: { x: (n % 5) * 2 + 1, y: 0, z: Math.floor(n / 5) * 2 + 1, ry: 0 } })
  const page = await ctx.newPage()
  const player = { n, build, page, errors: [], lines: [] }
  page.on('pageerror', (err) => player.errors.push(String(err).slice(0, 200)))
  page.on('console', (m) => {
    if (/NostrStats|Candidate|GL Driver/.test(m.text())) return
    player.lines.push(`${new Date().toISOString().slice(14, 23)} ${m.text().replace(/%c(\w+)%c (\S+)%c/, '$1 $2').replace(/ color: .*/s, '').slice(0, 240)}`)
  })
  await page.goto(`${builds[build].url}/?debug`, { waitUntil: 'load' })
  await ready(player)
  return player
}
async function ready(p) {
  await p.page.waitForFunction(() => window.__vrsnsDebug?.phase === 'joined', null, { timeout: LIMIT_MS })
  p.id = await p.page.evaluate(() => window.__vrsnsDebug.selfId)
  if (withVoice) await p.page.locator('.voice-pill').dispatchEvent('click')
}

const look = (p) => p.page.evaluate(() => {
  const d = window.__vrsnsDebug
  if (!d?.states) return { linked: [], seen: [], heard: [] }
  return { linked: d.peerScopes?.().room ?? [], seen: d.peers.filter((id) => d.states[id]), heard: Object.keys(window.__heard) }
})
const forget = (p, ids) => p.page.evaluate((ids) => {
  for (const id of ids) { delete window.__vrsnsDebug.states[id]; delete window.__heard[id] }
  window.__lag = 0
}, ids)

const KINDS = withVoice ? ['linked', 'seen', 'heard'] : ['linked', 'seen']

/** Watches pairs [viewer, other] until everything arrived or the limit passes: seconds per pair, or null. */
async function watch(pairs) {
  const start = Date.now()
  const times = Object.fromEntries(KINDS.map((kind) => [kind, pairs.map(() => null)]))
  const viewers = [...new Set(pairs.map(([a]) => a))]
  while (Date.now() - start < LIMIT_MS && KINDS.some((kind) => times[kind].includes(null))) {
    const views = new Map(await Promise.all(viewers.map(async (v) => [v, await look(v).catch(() => ({ linked: [], seen: [], heard: [] }))])))
    const t = Number(((Date.now() - start) / 1000).toFixed(1))
    pairs.forEach(([a, b], i) => {
      for (const kind of KINDS) if (times[kind][i] === null && views.get(a)[kind].includes(b.id)) times[kind][i] = t
    })
    await sleep(250)
  }
  return times
}
const everyPair = (all) => all.flatMap((a) => all.filter((b) => b !== a).map((b) => [a, b]))
/** How many arrived, and when half of them and the last of those had. */
const summary = (times) => {
  const got = times.filter((t) => t !== null).sort((a, b) => a - b)
  return { ok: got.length, of: times.length, median: got[Math.floor(got.length / 2)] ?? null, last: got.at(-1) ?? null }
}

function cpu() {
  const cores = os.cpus().map((c) => c.times)
  const idle = cores.reduce((sum, t) => sum + t.idle, 0), all = cores.reduce((sum, t) => sum + t.user + t.nice + t.sys + t.irq + t.idle, 0)
  return { idle, all }
}
const busy = (from, to) => Math.round(100 * (1 - (to.idle - from.idle) / (to.all - from.all)))

function record(row) {
  if (out) appendFileSync(out, `${JSON.stringify(row)}\n`)
  log(JSON.stringify(row))
}

/** A fresh look at every pair over HOLD_MS, with the machine's load meanwhile. */
async function everyone(all) {
  await Promise.all(all.map((p) => forget(p, all.map((o) => o.id))))
  const before = cpu()
  await sleep(HOLD_MS)
  const views = new Map(await Promise.all(all.map(async (p) => [p, await look(p)])))
  const lag = await Promise.all(all.map((p) => p.page.evaluate(() => window.__lag)))
  const pairs = everyPair(all)
  if (withVoice) await explainSilence(all, pairs.filter(([a, b]) => views.get(a).linked.includes(b.id) && !views.get(a).heard.includes(b.id)))
  const count = (test) => pairs.filter(([a, b]) => test(views.get(a), b.id)).length
  return {
    of: pairs.length,
    ...Object.fromEntries(KINDS.map((kind) => [kind, count((v, id) => v[kind].includes(id))])),
    ...(withVoice ? { heardWithoutLink: count((v, id) => v.heard.includes(id) && !v.linked.includes(id)), linkedNotHeard: count((v, id) => !v.heard.includes(id) && v.linked.includes(id)) } : {}),
    cpu: busy(before, cpu()), worstLagMs: Math.round(Math.max(...lag)),
  }
}

/** For linked people who are not heard: what the listener's page plays, and every open connection between the two, from both ends. */
async function explainSilence(all, pairs) {
  const ends = (p) => p.page.evaluate(async () => {
    const print = (sdp) => sdp?.match(/a=fingerprint:\S+ (\S+)/)?.[1]
    const read = () => Promise.all(window.__peers.map(async (pc) => Object.fromEntries([...(await pc.getStats()).values()].filter((s) => s.kind === 'audio' && /bound-rtp$/.test(s.type) && s.mid != null).map((s) => [`${s.type[0]}${s.mid}`, s.packetsSent ?? s.packetsReceived]))))
    const before = await read()
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const after = await read()
    // What the app's <audio> does with each incoming track, and whether the same track sounds when played afresh.
    const players = [...document.querySelectorAll('audio')]
    const fresh = async (track) => {
      const ctx = new AudioContext(), el = new Audio(), stream = new MediaStream([track]), analyser = ctx.createAnalyser(), buf = new Float32Array(4096)
      analyser.fftSize = 4096
      el.muted = true
      el.srcObject = stream
      void el.play()
      ctx.createMediaStreamSource(stream).connect(analyser)
      let peak = 0
      for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 60)); analyser.getFloatTimeDomainData(buf); peak = Math.max(peak, ...buf) }
      el.srcObject = null
      void ctx.close()
      return Number(peak.toFixed(3))
    }
    const heard = new Map(await Promise.all(window.__peers.filter((pc) => pc.connectionState === 'connected').flatMap((pc) => pc.getTransceivers()).map(async (t) => {
      const el = players.find((e) => e.srcObject?.getAudioTracks().includes(t.receiver.track))
      return [t.receiver.track, ` player=${el ? `${el.paused ? 'paused' : 'playing'},${el.srcObject.active ? 'active' : 'inactive'},ready${el.readyState}` : '-'} fresh=${await fresh(t.receiver.track)}`]
    })))
    return window.__peers.map((pc, n) => ({ pc, n })).filter(({ pc }) => pc.connectionState !== 'closed' && pc.remoteDescription).map(({ pc, n }) => ({
      from: print(pc.localDescription?.sdp), to: print(pc.remoteDescription.sdp), state: pc.signalingState,
      audio: pc.getTransceivers().map((t) => `${t.mid}:${t.direction}/${t.currentDirection} mic=${t.sender.track?.readyState ?? '-'} in=${t.receiver.track.readyState}${t.receiver.track.muted ? ',muted' : ''} +${JSON.stringify(Object.fromEntries(Object.entries(after[n] ?? {}).filter(([k]) => k.slice(1) === t.mid).map(([k, v]) => [k[0], v - (before[n]?.[k] ?? 0)])))}${heard.get(t.receiver.track) ?? ''}`),
    }))
  })
  for (const [a, b] of pairs.slice(0, 4)) {
    const [mine, theirs, played] = await Promise.all([ends(a), ends(b), a.page.evaluate((id) => window.__vrsnsDebug.voice.peers[id] ?? null, b.id)])
    const links = mine.flatMap((m) => theirs.filter((t) => t.from === m.to && t.to === m.from).map((t) => ({ listener: [m.state, ...m.audio], speaker: [t.state, ...t.audio] })))
    log(`P${a.n} does not hear P${b.n}: ${JSON.stringify({ played, links })}`)
  }
}

async function reload(all, mover, row) {
  const others = all.filter((p) => p !== mover)
  for (const p of all) p.lines.length = 0
  const before = cpu()
  await mover.page.reload({ waitUntil: 'load' })
  await Promise.all(others.map((p) => forget(p, [mover.id])))
  const back = ready(mover)
  const times = await watch([...others.map((o) => [mover, o]), ...others.map((o) => [o, mover])])
  await back
  const used = busy(before, cpu()), n = others.length
  if (KINDS.some((kind) => times[kind].includes(null))) keepLogs(all, mover, row)
  record({
    ...row, others: n,
    toMover: Object.fromEntries(KINDS.map((kind) => [kind, summary(times[kind].slice(0, n))])),
    toOthers: Object.fromEntries(KINDS.map((kind) => [kind, summary(times[kind].slice(n))])),
    cpu: used, later: await everyone(all),
    teardowns: all.reduce((sum, p) => sum + p.lines.filter((l) => l.includes('tearing down')).length, 0),
  })
}

/** Every page's mistlib log since the reload, with names for the ids. */
function keepLogs(all, mover, row) {
  if (!out) return
  const names = (line) => all.reduce((text, p) => text.replaceAll(p.id, `<P${p.n}>`), line)
  writeFileSync(`${out.replace(/\.jsonl$/, '')}-${row.room.replaceAll(/\W/g, '_')}-${row.run}-${row.round}-${Date.now() % 1e6}.txt`,
    all.map((p) => `=== P${p.n}${p === mover ? ' (reloaded)' : ''}\n${p.lines.map(names).join('\n')}`).join('\n\n'))
}

async function room(spec, run) {
  const [build, count] = spec.split(':')
  const names = count ? Array.from({ length: Number(count) }, () => build) : spec.split(',')
  const relays = await startRelays()
  const browsers = await Promise.all(Array.from({ length: Math.ceil(names.length / perBrowser) }, launch))
  try {
    const id = `reach-${Date.now().toString(36)}`, all = []
    for (let n = 0; n < names.length; n += 4) {
      all.push(...await Promise.all(names.slice(n, n + 4).map((name, i) => enter(browsers[Math.floor((n + i) / perBrowser)], id, relays.ports, name, n + i))))
    }
    const base = { room: spec, run }
    const times = await watch(everyPair(all))
    record({ ...base, stage: 'gathered', others: all.length - 1, ...Object.fromEntries(KINDS.map((kind) => [kind, summary(times[kind])])), later: await everyone(all) })
    for (let r = 1; r <= rounds; r++) await reload(all, count ? all[r % all.length] : all[0], { ...base, stage: 'reload', round: r })
    const errors = all.flatMap((p) => p.errors)
    if (errors.length) log(`page errors ${JSON.stringify(errors.slice(0, 3))}`)
  } finally {
    await Promise.all(browsers.map((b) => b.close()))
    relays.stop()
  }
}

/** Everybody shares the discovery lobby, but a voice belongs to one room. */
async function apart(build) {
  const relays = await startRelays()
  const browsers = await Promise.all([launch(), launch(), launch()])
  try {
    const id = `apart-${Date.now().toString(36)}`
    const all = await Promise.all(browsers.map((b, n) => enter(b, n < 2 ? `${id}-a` : `${id}-b`, relays.ports, build, n)))
    await sleep(30_000)
    const views = await Promise.all(all.map((p) => p.page.evaluate(async () => {
      let received = 0, sent = 0
      for (const pc of window.__peers) if (pc.connectionState === 'connected') for (const r of (await pc.getStats()).values()) {
        if (r.type === 'inbound-rtp') received += r.bytesReceived
        if (r.type === 'outbound-rtp') sent += r.bytesSent
      }
      return { heard: Object.keys(window.__heard), voiceBytesReceived: received, voiceBytesSent: sent, lobbyLinks: window.__vrsnsDebug.peerScopes().strangers.length }
    })))
    const name = (pid) => `P${all.find((p) => p.id === pid)?.n}`
    record({ apart: build, rooms: 'P0+P1 | P2', people: views.map((v, n) => ({ who: `P${n}`, ...v, heard: v.heard.map(name) })) })
  } finally {
    await Promise.all(browsers.map((b) => b.close()))
    relays.stop()
  }
}

try {
  for (const build of options('apart')) await apart(build)
  for (let run = 1; run <= repeat; run++) for (const spec of options('room')) {
    await room(spec, run).catch((err) => record({ room: spec, run, failed: String(err).slice(0, 200) }))
  }
} finally {
  for (const b of Object.values(builds)) b.close()
}
process.exit()
