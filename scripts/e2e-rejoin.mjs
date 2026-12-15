// How often, and how fast, players find each other again after one of them
// reloads. Three players share one real room; every round one reloads and all
// four directions between it and the others are timed. Rounds that are slow or
// fail leave every player's network state and console in failures/, and the run
// goes on. The pages render in software: several runs at once on one machine make
// pages freeze for seconds, which slows recovery too.
//
//   node scripts/e2e-rejoin.mjs --url <base> --label <name> [--rounds 40] [--vr] [--fresh] [--dwell 45]
// --vr enters and leaves VR (emulated headset) before each reload. Run two
// builds at the same time with the same flags to compare them. --fresh gives every
// round new players in a new room, who use the (synthetic) mic before the reload.
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { log, runRoomCheck, sleep, waitFor, waitMutual } from './e2e-room.mjs'

const option = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const label = option('label', 'local')
const rounds = Number(option('rounds', 40))
const useVr = process.argv.includes('--vr')
const fresh = process.argv.includes('--fresh')
/** The immersive check allows 120 s; past that a person has long given up. */
const LIMIT_MS = 120_000
/** Usual recovery is 3-8 s; a round past this is worth a look at the network state. */
const SLOW_MS = 12_000
/** Time between finding each other and the next reload, seconds (--dwell fixes it). */
const DWELL = option('dwell') ? [Number(option('dwell'))] : [0.5, 2, 5, 12]

function installHeadset() {
  const device = new window.IWER.XRDevice(window.IWER.metaQuest3)
  device.installRuntime({ forceInstall: true })
  device.position.set(0, 1.6, 0)
  window.__headset = device
}

await runRoomCheck({
  name: `rejoin-${label}`,
  port: 4477,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
}, async ({ browser, newPlayer, shots, save }) => {
  mkdirSync(path.join(shots, 'failures'), { recursive: true })
  const size = { viewport: { width: 320, height: 200 } }
  const headset = useVr ? [{ path: 'node_modules/iwer/build/iwer.min.js' }, installHeadset] : []
  /** Three players who have found each other in a new room; the first one will reload. */
  let open = []
  const gather = async () => {
    open = []
    const room = `rejoin-${Math.random().toString(36).slice(2, 10)}`
    const all = open = [await newPlayer('Vera', size, headset), await newPlayer('Paul', size), await newPlayer('Fumi', size)]
    for (const p of all) {
      p.lines = []
      p.page.on('console', (m) => {
        p.lines.push(`${new Date().toISOString().slice(11, 23)} ${m.type()} ${m.text().slice(0, 400)}`)
        if (p.lines.length > 400) p.lines.shift()
      })
    }
    await Promise.all(all.map(async (p) => { p.id = await p.join(room) }))
    await waitMutual(all)
    return all
  }
  const useMic = async (p) => {
    for (const state of ['is-on', 'is-off']) {
      await p.page.locator('.voice-pill').dispatchEvent('click')
      await waitFor(p.page, (s) => document.querySelector(`.voice-pill.${s}`), state, `mic ${state}`)
      await sleep(1000)
    }
  }

  const snapshot = (p) => p.page.evaluate(() => {
    const d = window.__vrsnsDebug
    return { now: new Date().toISOString(), selfId: d.selfId, phase: d.phase, peers: d.peers, states: d.states, events: d.events, sendErrors: d.sendErrors, sentCount: d.sentCount, scopes: d.peerScopes?.(), stats: d.stats?.() }
  })
  /** Seconds until `viewer` gets a state `from` sent after its reload, or null. */
  const finds = async (viewer, from, since) => {
    for (;;) {
      if (await viewer.page.evaluate(({ id }) => {
        const d = window.__vrsnsDebug
        return d.peers.includes(id) && !!d.states[id]
      }, { id: from.id })) return Number(((Date.now() - since) / 1000).toFixed(1))
      if (Date.now() - since > LIMIT_MS) return null
      await sleep(200)
    }
  }

  const results = []
  const setupErrors = []
  let all = fresh ? [] : await gather()
  for (let round = 1; round <= rounds; round++) {
    const dwell = DWELL[round % DWELL.length]
    if (fresh) {
      await Promise.all(all.map((p) => p.ctx.close()))
      try {
        all = await gather()
        await useMic(all[0])
      } catch (err) {
        if (!browser.isConnected()) throw err // every later round would fail the same way
        // Not a rejoin result, but not to be hidden either.
        setupErrors.push(`round ${round}: ${err.message}`)
        log(setupErrors.at(-1))
        const players = await Promise.all(open.map(async (p) => ({
          tag: p.tag,
          mic: await p.page.evaluate(() => document.querySelector('.voice-pill')?.className).catch(() => null),
          console: p.lines,
        })))
        save(`failures/round-${round}-setup.json`, { label, round, error: err.message, players })
        await Promise.all(open.map((p) => p.ctx.close().catch(() => {})))
        all = []
        continue
      }
    }
    const [mover, ...others] = all
    await sleep(dwell * 1000)
    if (useVr) {
      const button = mover.page.locator('.xr-toggle')
      await button.dispatchEvent('click')
      await waitFor(mover.page, () => window.__vrsnsDebug.xr.presenting, null, 'presenting')
      await sleep(1000)
      await button.dispatchEvent('click')
      await waitFor(mover.page, () => !window.__vrsnsDebug.xr.presenting, null, 'the session ends')
    }
    // The others must forget the old state, or a stale copy would count as found.
    const forget = (p) => p.page.evaluate((id) => { delete window.__vrsnsDebug.states[id] }, mover.id)
    await mover.page.reload({ waitUntil: 'load' })
    await Promise.all(others.map(forget))
    const since = Date.now()
    await waitFor(mover.page, () => window.__vrsnsDebug?.phase === 'joined', null, 'the room to resume')
    const times = {}
    const evidence = async (why) => {
      const players = await Promise.all(all.map(async (p) => ({ tag: p.tag, ...(await snapshot(p)), console: p.lines })))
      save(`failures/round-${round}-${why}.json`, { label, round, dwell, seconds: (Date.now() - since) / 1000, times, players })
    }
    const slow = setTimeout(() => evidence('slow').catch(() => {}), SLOW_MS - (Date.now() - since))
    await Promise.all(others.flatMap((o) => [
      finds(mover, o, since).then((s) => { times[`${mover.tag}->${o.tag}`] = s }),
      finds(o, mover, since).then((s) => { times[`${o.tag}->${mover.tag}`] = s }),
    ]))
    clearTimeout(slow)
    const result = { label, round, at: new Date().toISOString(), dwell, vr: useVr, fresh, ok: !Object.values(times).includes(null), times }
    results.push(result)
    appendFileSync(path.join(shots, 'rounds.jsonl'), `${JSON.stringify(result)}\n`)
    if (!result.ok) {
      await evidence('not-found')
      log(`round ${round}: NOT FOUND`, JSON.stringify(times))
    }
  }
  const slowest = results.map((r) => Math.max(...Object.values(r.times).map((s) => s ?? Infinity))).sort((a, b) => a - b)
  const at = (q) => slowest[Math.min(slowest.length - 1, Math.floor(slowest.length * q))]
  const summary = { label, vr: useVr, fresh, setupErrors, rounds: results.length, failed: results.filter((r) => !r.ok).length, medianSeconds: at(0.5), p95Seconds: at(0.95), maxSeconds: at(1) }
  save('summary.json', summary)
  log(JSON.stringify(summary))
  if (summary.failed) throw new Error(`${summary.failed} of ${summary.rounds} rounds did not recover within ${LIMIT_MS / 1000} s`)
})
