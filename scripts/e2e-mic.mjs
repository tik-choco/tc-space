// Where a mic button press ends up: waiting for permission, preparing the
// track, on, or failed, and whether pressing again recovers (a press that is
// still waiting is first given up with one press, then retried with another). First the injected
// cases (slow, refused and never answered permission, a failing track), then
// ordinary presses by three players per room. One short line per press goes to
// mic.jsonl. The microphone is Chromium's synthetic beep.
//
//   npm run build && npm run test:e2e:mic      # previews dist/ on :4478
//   node scripts/e2e-mic.mjs --url <base> --label <name> [--rounds 20]
// Run two builds at the same time with the same flags to compare them.
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { log, runRoomCheck, sleep, waitMutual } from './e2e-room.mjs'

const option = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const label = option('label', 'local')
const rounds = Number(option('rounds', 20))

/** Records what the browser answered and what the button showed; `__micCase` injects one answer. */
function probe() {
  const events = []
  let t0 = 0
  const note = (what) => events.push([Math.round(performance.now() - t0), what])
  window.__mic = { events, case: null, press() { events.length = 0; t0 = performance.now(); note('press') } }
  const media = navigator.mediaDevices
  const real = media.getUserMedia.bind(media)
  media.getUserMedia = async (constraints) => {
    const inject = window.__mic.case
    window.__mic.case = null
    note('permission asked')
    if (inject === 'never') await new Promise(() => {})
    if (inject === 'slow') await new Promise((r) => setTimeout(r, 3000))
    try {
      if (inject === 'refused') throw new DOMException('injected', 'NotAllowedError')
      const stream = await real(constraints)
      note('track ready')
      if (inject === 'no-track') for (const track of stream.getTracks()) stream.removeTrack(track)
      return stream
    } catch (err) {
      note(`permission failed: ${err.name}`)
      throw err
    }
  }
  const pcs = (window.__mic.pcs = [])
  const Native = window.RTCPeerConnection
  window.RTCPeerConnection = new Proxy(Native, {
    construct(target, args) { const pc = Reflect.construct(target, args); pcs.push(pc); return pc },
  })
  const add = Native.prototype.addTrack
  Native.prototype.addTrack = function (...args) {
    try { return add.apply(this, args) } catch (err) { note(`addTrack failed: ${err.name}, ${this.signalingState}`); throw err }
  }
  const debug = console.debug
  console.debug = (...args) => { // the app's own reason for showing an error
    if (/mic/.test(String(args[0]))) note(`app: ${args.map(String).join(' ').slice(0, 160)}`)
    debug.apply(console, args)
  }
  let last = ''
  new MutationObserver(() => {
    const now = document.querySelector('.voice-pill')?.className.match(/is-(on|off|pending|error)/)?.[1] ?? 'missing'
    if (now !== last) note(`button ${(last = now)}`)
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
}

const pill = (p) => p.page.evaluate(() => document.querySelector('.voice-pill')?.className.match(/is-(on|off|pending|error)/)?.[1] ?? 'missing')

/** Presses the button and waits for `on` or a failure; returns where it stood at the end. */
async function press(p, inject = null, waitMs = 30_000) {
  if ((await pill(p)) === 'pending') {
    await p.page.evaluate(() => document.querySelector('.voice-pill').click())
    await sleep(500)
  }
  await p.page.evaluate((c) => { window.__mic.case = c; window.__mic.press(); document.querySelector('.voice-pill').click() }, inject)
  const end = Date.now() + waitMs
  let state = 'off'
  while (Date.now() < end) {
    state = await pill(p)
    if (state === 'on' || state === 'error') break
    await sleep(50)
  }
  const events = await p.page.evaluate(() => window.__mic.events)
  const has = (what) => events.some(([, e]) => e.startsWith(what))
  const verdict = state === 'on' ? 'on'
    : state === 'error' ? 'failed'
      : !has('button pending') ? 'press ignored'
        : !has('permission asked') ? 'waiting for an earlier press'
          : !has('track ready') ? 'waiting for permission' : 'preparing the track'
  return { verdict, ms: events.at(-1)[0], events: [...events] }
}

await runRoomCheck({
  name: `mic-${label}`,
  port: 4478,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  tolerate: /addTrack/, // counted below instead: mistlib throws it from its own task
}, async ({ newPlayer, shots, save }) => {
  const results = []
  const keep = (r) => {
    results.push(r)
    appendFileSync(path.join(shots, 'mic.jsonl'), `${JSON.stringify({ label, ...r })}\n`)
  }
  const size = { viewport: { width: 640, height: 360 } }
  const gather = async (tags) => {
    const room = `mic-${Math.random().toString(36).slice(2, 10)}`
    const all = []
    for (const tag of tags) all.push(await newPlayer(tag, size, [probe]))
    await Promise.all(all.map(async (p) => { p.id = await p.join(room) }))
    await waitMutual(all)
    return all
  }

  for (const inject of ['slow', 'refused', 'no-track', 'never']) {
    const [p] = await gather(['Vera'])
    await sleep(4000) // until mistlib is up the app refuses to publish: a failure of its own
    const first = await press(p, inject, 8000)
    const again = first.verdict === 'on' ? null : await press(p, null, 8000)
    keep({ case: inject, first, again })
    log(label, inject, '->', first.verdict, again ? `-> again: ${again.verdict}` : '')
    await p.ctx.close()
  }

  for (let round = 1; round <= rounds; round++) {
    const all = await gather(['Vera', 'Paul', 'Fumi'])
    for (const p of all) {
      const first = await press(p)
      const again = first.verdict === 'on' ? null : await press(p)
      await sleep(1500)
      // Connected, but never given our track: those people hear nothing while the button says "on".
      const links = await p.page.evaluate(() => {
        const up = window.__mic.pcs.filter((pc) => pc.connectionState === 'connected')
        return { up: up.length, withoutTrack: up.filter((pc) => !pc.getSenders().some((s) => s.track)).length }
      })
      const late = await p.page.evaluate(() => window.__mic.events.filter(([, e]) => e.startsWith('addTrack')))
      keep({ case: 'ordinary', round, player: p.tag, first, again, links, late })
      if (again || links.withoutTrack || late.length) log(label, `round ${round} ${p.tag}`, JSON.stringify({ first, again, links, late }))
    }
    await Promise.all(all.map((p) => p.ctx.close()))
  }
  const ordinary = results.filter((r) => r.case === 'ordinary')
  const times = ordinary.filter((r) => r.first.verdict === 'on').map((r) => r.first.ms).sort((a, b) => a - b)
  const summary = {
    label, presses: ordinary.length,
    verdicts: Object.fromEntries([...new Set(ordinary.map((r) => r.first.verdict))].map((v) => [v, ordinary.filter((r) => r.first.verdict === v).length])),
    medianMs: times[times.length >> 1], maxMs: times.at(-1),
    addTrackFailed: ordinary.filter((r) => r.late.length).length,
    linksWithoutTrack: ordinary.filter((r) => r.links.withoutTrack).length,
    injected: Object.fromEntries(results.filter((r) => r.case !== 'ordinary').map((r) => [r.case, [r.first.verdict, r.again?.verdict ?? null]])),
  }
  save('summary.json', summary)
  log(JSON.stringify(summary))
})
