// Hands one fictional memo to a REAL MISTL companion (daemon + OpenClaw VM)
// through the UI, closes every screen, and reopens it in two browsers that share
// nothing. No answer is simulated. Set the companion up first (README, "MISTL
// Companion") with http://127.0.0.1:4179 in ai.api_allowed_origins, run
// `npm run build`, and use a companion whose last envelope is opened.
//
//   COMPANION_ADDRESS=http://127.0.0.1:6478 COMPANION_TOKEN_A=… COMPANION_TOKEN_B=… \
//     node scripts/e2e-companion.mjs
//   E2E_COMPANION_SHOTS_DIR=<dir>   # where screenshots go
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'

const { COMPANION_ADDRESS: ADDRESS = 'http://127.0.0.1:6478', COMPANION_TOKEN_A: TOKEN_A, COMPANION_TOKEN_B: TOKEN_B } = process.env
if (!TOKEN_A || !TOKEN_B) {
  console.error('Set COMPANION_TOKEN_A and COMPANION_TOKEN_B to two device tokens of one companion')
  process.exit(2)
}
const BASE = 'http://127.0.0.1:4179'
const SHOTS = process.env.E2E_COMPANION_SHOTS_DIR ?? path.join(tmpdir(), 'tc-space-e2e-companion')
const MEMO = '架空のメモ。火曜日に紙のクジラが月のパン屋を訪ねる。青いボタンを2つ持っていく。店は9時に開く。'
const root = mkdtempSync(path.join(tmpdir(), 'tc-space-companion-'))
mkdirSync(SHOTS, { recursive: true })

const started = Date.now()
const log = (text) => console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${text}`)
const sent = []
const sockets = []
const errors = []

const api = async (token) => {
  const response = await fetch(`${ADDRESS}/companion/v1/state`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(response.status, 200)
  return response.json()
}

/** Each name has its own browser process and profile: nothing is shared. */
async function openScreen(name, viewport) {
  const context = await chromium.launchPersistentContext(path.join(root, name), {
    viewport, locale: 'ja-JP', args: ['--enable-unsafe-swiftshader'],
  })
  const page = context.pages()[0] ?? await context.newPage()
  page.on('request', (request) => {
    if (!request.url().startsWith(BASE) && !/^(data|blob):/.test(request.url())) {
      sent.push({ name, url: request.url(), body: request.postData() })
    }
  })
  page.on('websocket', (ws) => sockets.push(ws.url()))
  page.on('pageerror', (error) => errors.push(String(error)))
  await page.goto(`${BASE}/?mode=real-space&debug`)
  await page.getByTestId('rs-start-simple').click()
  await page.waitForFunction(() => window.__tcRealSpace.view.composited)
  return { context, page }
}
const online = (page) => page.locator('[data-testid="cp-panel"][data-status="online"]').waitFor({ state: 'attached', timeout: 20_000 })
async function pair({ page }, token) {
  await page.getByTestId('cp-open').click()
  await page.getByTestId('cp-address').fill(ADDRESS)
  await page.getByTestId('cp-token').fill(token)
  await page.getByTestId('cp-connect').click()
  await online(page)
}
const position = (page) => page.evaluate(() => {
  const { spot, position } = window.__tcRealSpace.port.snapshot()
  return { spot, ...position }
})
const envelope = async (page) => {
  const item = page.getByTestId('cp-envelope')
  await item.waitFor()
  return { count: await item.count(), id: await item.getAttribute('data-envelope-id'), opened: await item.getAttribute('data-opened') }
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
const desktop = { width: 1280, height: 800 }
const phone = { width: 390, height: 844 }

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', '4179', '--strictPort'], { stdio: 'ignore' })
const screens = []
const open = async (...args) => {
  const screen = await openScreen(...args)
  screens.push(screen)
  return screen
}
try {
  for (let i = 0; i < 50 && !await fetch(BASE).then((r) => r.ok, () => false); i += 1) await sleep(200)

  let a = await open('a', desktop)
  await pair(a, TOKEN_A)
  const before = await api(TOKEN_A)
  log(`A paired with ${before.companion.name}, link ${before.link.mode}`)
  await a.page.getByTestId('cp-memo').fill(MEMO)
  await a.page.getByTestId('cp-prepare').click()
  await a.page.getByTestId('cp-preview').waitFor()
  assert.match(await a.page.getByTestId('cp-preview').innerText(), /紙のクジラ/)
  assert.equal((await api(TOKEN_A)).errand.state, 'draft')
  await shot(a.page, '1-a-preview')
  await a.page.getByTestId('cp-confirm').click()
  await a.page.locator('[data-testid="cp-errand"]:not([data-state="draft"])').waitFor()
  const { id } = (await api(TOKEN_A)).errand
  log('A handed the memo over after the preview')

  await a.page.getByTestId('cp-close').click()
  await a.page.getByTestId('rs-lamp').click()
  await a.page.waitForFunction(() => window.__tcRealSpace.port.snapshot().spot === 'lamp', null, { timeout: 8000 })
  await a.context.close()
  log('A moved the resident to the lamp; its browser is closed')

  const end = Date.now() + 20 * 60_000
  let state
  do {
    await sleep(3000)
    state = await api(TOKEN_A)
    assert.ok(Date.now() < end, 'the VM did not finish in time')
  } while (['waiting', 'working'].includes(state.errand.state))
  assert.equal(state.errand.state, 'done', state.errand.error)
  log(`the VM answered with every screen closed: ${JSON.stringify(state.envelope.result)}`)

  a = await open('a', desktop)
  await online(a.page)
  await shot(a.page, '2-a-reopened')
  await a.page.getByTestId('cp-open').click()
  const b = await open('b', phone)
  await pair(b, TOKEN_B)
  const [inA, inB] = [await envelope(a.page), await envelope(b.page)]
  assert.deepEqual(inA, { count: 1, id, opened: 'false' })
  assert.deepEqual(inB, inA)
  await shot(a.page, '3-a-envelope')
  await b.page.getByTestId('cp-envelope').scrollIntoViewIfNeeded()
  await shot(b.page, '3-b-envelope')
  log('ok - A (reopened without entering the token) and B show the same single unopened envelope')

  await b.page.getByTestId('cp-envelope-open').click()
  const takeOver = b.page.getByTestId('cp-takeover')
  const result = b.page.getByTestId('cp-envelope-result')
  await result.or(b.page.getByTestId('cp-error')).first().waitFor()
  if (!await result.isVisible()) {
    await takeOver.click()
    await b.page.waitForFunction(() => !document.querySelector('[data-testid="cp-takeover"]'))
    await b.page.getByTestId('cp-envelope-open').click()
    await result.waitFor()
  }
  await a.page.locator('[data-testid="cp-envelope"][data-opened="true"]').waitFor({ timeout: 15_000 })
  assert.equal(await a.page.getByTestId('cp-envelope-result').innerText(), await result.innerText())
  assert.equal((await api(TOKEN_A)).envelope.result.trim(), (await result.innerText()).trim())
  await result.scrollIntoViewIfNeeded()
  await shot(b.page, '4-b-opened')
  await a.page.reload()
  await online(a.page)
  assert.equal(await a.page.getByTestId('cp-envelope').count(), 1)
  assert.equal(await a.page.getByTestId('cp-envelope').getAttribute('data-opened'), 'true')
  log('ok - opened once in B, opened in A too, also after a reload')

  if (state.link.mode === 'live') {
    await b.page.getByTestId('cp-say-input').fill('こんにちは。短く返事をしてください。')
    await b.page.getByTestId('cp-say').click()
    await b.page.locator('[data-testid="cp-turn"][data-state="done"]').last().waitFor({ timeout: 10 * 60_000 })
    const last = (page) => page.getByTestId('cp-turn').last().evaluate((turn) => [turn.dataset.turnId, turn.textContent])
    await a.page.waitForFunction((n) => document.querySelectorAll('[data-testid="cp-turn"][data-state="done"]').length === n,
      await b.page.locator('[data-testid="cp-turn"][data-state="done"]').count(), { timeout: 15_000 })
    assert.deepEqual(await last(a.page), await last(b.page))
    log('ok - one message from B was answered by the VM and is the same in A')
  } else log('SKIPPED - conversation: the VM is not live')

  const [posA, posB] = [await position(a.page), await position(b.page)]
  assert.equal(posA.spot, 'lamp', 'A lost its own position')
  assert.equal(posB.spot, 'seat')
  log(`position - A ${JSON.stringify(posA)}, B ${JSON.stringify(posB)}: kept per browser, NOT shared`)
  assert.match(await b.page.getByTestId('cp-position-note').innerText(), /このブラウザーだけ/)

  const allowed = new Set(['action', 'force', 'version', 'memo', 'id', 'digest', 'text'])
  for (const { url, body } of sent) {
    assert.ok(url.startsWith(`${ADDRESS}/companion/v1/`), `unexpected request to ${new URL(url).origin}`)
    assert.ok(!url.includes('mcd_'), 'token in a URL')
    for (const key of Object.keys(body ? JSON.parse(body) : {})) assert.ok(allowed.has(key), `unexpected field ${key}`)
  }
  assert.deepEqual(sockets, [])
  assert.deepEqual(errors, [])
  log(`ok - ${sent.length} requests, only to the Companion API, without position, camera or voice fields`)
  console.log(`PASS (real VM). Screenshots: ${SHOTS}`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  for (const { context } of screens) await context.close().catch(() => {})
  server.kill()
  rmSync(root, { recursive: true, force: true })
}
