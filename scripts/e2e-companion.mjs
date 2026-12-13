// Hands one fictional memo to a REAL MISTL companion (daemon + OpenClaw VM)
// through the UI, closes every screen, and reopens it in two browsers that share
// nothing. The resident's place (seat / lamp) has to be the same in both.
// No answer is simulated. Set the companion up first (README, "MISTL
// Companion") with http://127.0.0.1:4179 in companion.allowed_origins, run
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

  // An interrupted run leaves control with its device for up to a minute.
  while ((await api(TOKEN_A)).control.holder) await sleep(2000)
  let a = await open('a', desktop)
  await pair(a, TOKEN_A)
  const before = await api(TOKEN_A)
  assert.ok(before.spot, 'this daemon does not share the place yet')
  log(`A paired with ${before.companion.name}, link ${before.link.mode}, place ${before.spot}`)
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
  assert.equal((await api(TOKEN_A)).spot, 'lamp')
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
  assert.deepEqual(await position(b.page), { spot: 'lamp', x: 1.1, z: -0.1 })
  assert.deepEqual(await position(a.page), await position(b.page))
  assert.match(await b.page.getByTestId('cp-position-note').innerText(), /ペアリングした端末で共有/)
  log('ok - B, which never moved the resident, shows it beside the lamp like A')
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
    const turns = await b.page.getByTestId('cp-turn').count()
    await b.page.getByTestId('cp-say-input').fill('こんにちは。短く返事をしてください。')
    await b.page.getByTestId('cp-say').click()
    await b.page.waitForFunction((n) => {
      const all = document.querySelectorAll('[data-testid="cp-turn"]')
      return all.length > n && ['done', 'failed'].includes(all[all.length - 1].dataset.state)
    }, turns, { timeout: 10 * 60_000 })
    assert.equal(await b.page.getByTestId('cp-turn').last().getAttribute('data-state'), 'done')
    const last = (page) => page.getByTestId('cp-turn').last().evaluate((turn) => [turn.dataset.turnId, turn.textContent])
    await a.page.waitForFunction((n) => document.querySelectorAll('[data-testid="cp-turn"][data-state="done"]').length === n,
      await b.page.locator('[data-testid="cp-turn"][data-state="done"]').count(), { timeout: 15_000 })
    assert.deepEqual(await last(a.page), await last(b.page))
    log('ok - one message from B was answered by the VM and is the same in A')
  } else log('SKIPPED - conversation: the VM is not live')

  for (const { page } of [a, b]) await page.getByTestId('cp-close').click({ timeout: 1000 }).catch(() => {})
  await b.page.getByTestId('rs-seat').click()
  const takeAndMove = b.page.getByTestId('rs-move-takeover')
  const at = (page, spot) => page.waitForFunction((s) => window.__tcRealSpace.port.snapshot().spot === s, spot, { timeout: 15_000 })
  await Promise.race([at(b.page, 'seat'), takeAndMove.waitFor().then(() => takeAndMove.click()).catch(() => {})])
  await Promise.all([at(a.page, 'seat'), at(b.page, 'seat')])
  assert.deepEqual(await position(a.page), await position(b.page))
  log('ok - B sent the resident back to the seat and the open page A, still on its start card, followed')
  await a.page.getByTestId('rs-start-simple').click()
  await a.page.waitForFunction(() => window.__tcRealSpace.view.composited)
  await a.page.waitForTimeout(500)
  await b.page.getByTestId('rs-lamp').click()
  await a.page.waitForFunction(() => window.__tcRealSpace.port.snapshot().status === 'walking', null, { timeout: 10_000 })
  await Promise.all([at(a.page, 'lamp'), at(b.page, 'lamp')])
  await shot(a.page, '5-a-followed')
  assert.deepEqual(await position(a.page), await position(b.page))
  log('ok - A walked to the lamp when B chose it')

  const allowed = new Set(['action', 'force', 'version', 'memo', 'id', 'digest', 'text', 'spot'])
  for (const { url, body } of sent) {
    assert.ok(url.startsWith(`${ADDRESS}/companion/v1/`), `unexpected request to ${new URL(url).origin}`)
    assert.ok(!url.includes('mcd_'), 'token in a URL')
    for (const key of Object.keys(body ? JSON.parse(body) : {})) assert.ok(allowed.has(key), `unexpected field ${key}`)
  }
  assert.deepEqual(sockets, [])
  assert.deepEqual(errors, [])
  log(`ok - ${sent.length} requests, only to the Companion API, with no field but the name of the place`)
  console.log(`PASS (real VM). Screenshots: ${SHOTS}`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  for (const { context } of screens) await context.close().catch(() => {})
  server.kill()
  rmSync(root, { recursive: true, force: true })
}
