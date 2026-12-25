// Shared pieces of the multi-client checks (e2e-flows, e2e-immersive, e2e-voice):
// serving the build, joining one real room, polling, and frame-time sampling.
import { fork, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'

export const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Polls `fn(arg)` in the page until it returns a truthy value. */
export async function waitFor(page, fn, arg, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await page.evaluate(fn, arg)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`)
    await sleep(100)
  }
}

/**
 * Runs `body({ browser, newPlayer, shots, save })` against `--url <base>`, or
 * against dist/ previewed on `port` (run `npm run build` first). Any uncaught
 * page error fails the run, except one matching `tolerate`, which the caller counts itself.
 */
/** As different as public relays are from each other (ms). */
const RELAYS = { 'relay-a.test': 30, 'relay-b.test': 80, 'relay-c.test': 160 }

/** Stand-in relays on this machine, each a process of its own. */
export async function startRelays() {
  const children = [], ports = {}
  for (const [host, delay] of Object.entries(RELAYS)) {
    const child = fork(new URL('./local-relay.mjs', import.meta.url), [String(delay)], { silent: true })
    children.push(child)
    ports[host] = await new Promise((resolve, reject) => {
      child.stdout.once('data', (text) => resolve(Number(text)))
      child.once('exit', () => reject(new Error('the local relay did not start')))
    })
  }
  return { ports, stop: () => children.forEach((c) => c.kill()) }
}

/** For the browser: no host but 127.0.0.1 can be reached. */
export const ISOLATED_ARGS = ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-features=WebRtcHideLocalIpsWithMdns']

/** Points a browser context at startRelays() and nothing else; the WebRTC links stay real. `window.__peers` lists them. */
export async function isolate(ctx, ports) {
  await ctx.route((url) => url.hostname !== '127.0.0.1', (route) => (/\/relays\.json$/.test(route.request().url())
    ? route.fulfill({ json: Object.keys(ports).map((host) => `wss://${host}`), headers: { 'access-control-allow-origin': '*' } })
    : route.abort()))
  await ctx.addInitScript((ports) => {
    const Socket = window.WebSocket
    window.WebSocket = class extends Socket {
      // Anything but the stand-ins (a relay of this machine's owner, say) goes to a closed port.
      constructor(url) { super(`ws://127.0.0.1:${ports[new URL(url).hostname] ?? 9}`) }
    }
    const Peer = window.RTCPeerConnection
    window.__peers = []
    window.RTCPeerConnection = class extends Peer {
      constructor(config) {
        super({ ...config, iceServers: [] })
        window.__peers.push(this)
      }
    }
  }, ports)
}

export async function runRoomCheck({ name, port, args = [], tolerate = null }, body) {
  const urlArg = process.argv.indexOf('--url')
  const base = urlArg >= 0 ? process.argv[urlArg + 1] : `http://127.0.0.1:${port}`
  const shots = process.env.E2E_SHOTS_DIR ?? path.join(tmpdir(), `tc-space-e2e-${name}`)
  mkdirSync(shots, { recursive: true })
  const preview = urlArg >= 0 ? null : spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  )
  const relays = process.argv.includes('--isolated') ? await startRelays() : null
  let browser
  const pageErrors = []
  try {
    for (let i = 0; ; i++) {
      try { await fetch(base); break } catch { if (i > 60) throw new Error('preview server never came up') }
      await sleep(250)
    }
    browser = await chromium.launch({
      headless: !process.argv.includes('--headed'),
      args: [
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--enable-unsafe-swiftshader',
        ...args,
        ...(relays ? ISOLATED_ARGS : []),
      ],
    })
    /** Opens a fresh browser profile; `init` scripts run before the app. */
    const newPlayer = async (tag, context = {}, init = []) => {
      const ctx = await browser.newContext(context)
      if (relays) await isolate(ctx, relays.ports)
      await ctx.addInitScript(() => {
        localStorage.setItem('tc-vrsns2:locale', 'en')
      })
      for (const script of init) await ctx.addInitScript(script)
      const page = await ctx.newPage()
      page.on('pageerror', (err) => {
        if (tolerate?.test(String(err))) return
        pageErrors.push(`[${tag}] ${String(err).slice(0, 300)}`)
        log(pageErrors.at(-1))
      })
      const join = async (room) => {
        await page.goto(`${base}/?debug`, { waitUntil: 'load' })
        await page.getByPlaceholder('lobby').fill(room)
        await page.getByPlaceholder('Your name').fill(tag)
        await page.locator('.join-submit').click()
        return joined()
      }
      const joined = async () => {
        await waitFor(page, () => window.__vrsnsDebug?.phase === 'joined', null, `${tag} joined`)
        // First visit: the tour covers the HUD until it is closed.
        const tour = page.locator('.onboarding-close')
        await tour.waitFor({ timeout: 2000 }).then(() => tour.click(), () => {})
        return page.evaluate(() => window.__vrsnsDebug.selfId)
      }
      return { tag, ctx, page, url: `${base}/?debug`, join, joined }
    }
    const save = (file, data) => writeFileSync(path.join(shots, file), `${JSON.stringify(data, null, 2)}\n`)
    await body({ browser, newPlayer, shots, save })
    if (pageErrors.length) throw new Error(`uncaught page errors:\n${pageErrors.join('\n')}`)
    log(`${name.toUpperCase()} PASSED`, shots)
  } finally {
    await browser?.close()
    preview?.kill()
    relays?.stop()
  }
}

/** Every listed player's page has discovered every other id, and receives its state. */
export async function waitMutual(players) {
  await Promise.all(players.flatMap((a) => players.filter((b) => b !== a).map((b) =>
    waitFor(a.page, (id) => window.__vrsnsDebug.peers.includes(id) && window.__vrsnsDebug.states[id], b.id, `${a.tag} sees ${b.tag}`, 120_000))))
}

export async function chat(from, to, text) {
  // The input exists even while the panel is closed or (in VR) nobody looks at the page.
  await from.page.locator('.chat-input').focus()
  await from.page.locator('.chat-input').fill(text)
  await from.page.locator('.chat-input').press('Enter')
  await Promise.all(to.map((p) => waitFor(
    p.page, ({ id, text }) => window.__vrsnsDebug.chats.some((c) => c.fromId === id && c.text === text),
    { id: from.id, text }, `${p.tag} receives chat from ${from.tag}`)))
  await from.page.keyboard.press('Escape') // closes the panel and hands the keyboard back to the game
}

export const localState = (p) => p.page.evaluate(() => ({ ...window.__vrsnsDebug.local }))
export const distXZ = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)

/** Frame intervals over `ms` (page rAF). Headless runs use software GL: compare runs, not devices. */
export async function frameTimes(p, label, ms = 5000) {
  const raw = await p.page.evaluate((ms) => new Promise((resolve) => {
    const deltas = []
    let last = performance.now()
    const end = last + ms
    const step = (now) => {
      deltas.push(now - last)
      last = now
      if (now < end) requestAnimationFrame(step)
      else {
        const gl = document.createElement('canvas').getContext('webgl')
        const info = gl?.getExtension('WEBGL_debug_renderer_info')
        resolve({ deltas: deltas.slice(1), renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown' })
      }
    }
    requestAnimationFrame(step)
  }), ms)
  return { label, player: p.tag, ...summarize(raw.deltas), renderer: raw.renderer }
}

export function summarize(values) {
  const s = [...values].sort((a, b) => a - b)
  const at = (q) => Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(1))
  return { frames: s.length, medianMs: at(0.5), p95Ms: at(0.95), maxMs: at(1) }
}

export const FRAME_NOTE = 'Headless Chromium on a development PC. A SwiftShader renderer means software GL; these numbers compare builds on one machine and say nothing about a phone or headset.'
