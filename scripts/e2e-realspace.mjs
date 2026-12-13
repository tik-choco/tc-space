// Browser check of real-space mode with a SIMULATED camera: a canvas stream
// that draws the printed marker from known camera poses. Nothing here proves
// tracking quality on a physical camera.
//
//   node scripts/e2e-realspace.mjs            # previews dist/ on :4179 (run npm run build first)
//   node scripts/e2e-realspace.mjs --url http://localhost:5173
//   E2E_REALSPACE_SHOTS_DIR=<dir>             # where screenshots go
//   E2E_REALSPACE_VRM=<file.vrm>              # also load a real VRM from the local library
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'

const urlArg = process.argv.indexOf('--url')
const PORT = 4179
const BASE = urlArg >= 0 ? process.argv[urlArg + 1] : `http://127.0.0.1:${PORT}`
const SHOTS = process.env.E2E_REALSPACE_SHOTS_DIR ?? path.join(tmpdir(), 'tc-space-e2e-realspace')
const VRM = process.env.E2E_REALSPACE_VRM
mkdirSync(SHOTS, { recursive: true })

const markerSvg = readFileSync(new URL('../public/real-space-marker.svg', import.meta.url), 'utf8')
const whiteCells = [...markerSvg.matchAll(/<rect x="(\d)" y="(\d)" width="1" height="1" fill="white"/g)]
  .map(([, x, y]) => [Number(x), Number(y)])

/** Runs in the page: replaces getUserMedia with a canvas stream we can aim. */
function installFakeCamera({ whiteCells, portrait }) {
  const [width, height] = portrait ? [720, 1280] : [1280, 720]
  const focal = Math.max(width, height) / (2 * Math.tan((31 * Math.PI) / 180))
  const fake = { eye: [0, 5, 5], target: [0, 0, 0], visible: true, streams: [], constraints: [], peers: 0, hold: null }
  window.__fakeCamera = fake
  const sub = (a, b) => a.map((v, i) => v - b[i])
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const unit = (a) => a.map((v) => v / Math.hypot(...a))

  navigator.mediaDevices.getUserMedia = async (constraints) => {
    fake.constraints.push(constraints)
    if (fake.hold) await fake.hold
    if (fake.deny) throw new DOMException('Permission denied', 'NotAllowedError')
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    const draw = () => {
      const forward = unit(sub(fake.target, fake.eye))
      const right = unit(cross(forward, [0, 1, 0]))
      const up = cross(right, forward)
      const project = (x, z) => {
        const p = sub([x, 0, z], fake.eye)
        const depth = dot(p, forward)
        return [width / 2 + (focal * dot(p, right)) / depth, height / 2 - (focal * dot(p, up)) / depth]
      }
      const quad = (x, z, w, h, color) => {
        ctx.fillStyle = color
        ctx.beginPath()
        for (const [px, pz] of [[x, z], [x + w, z], [x + w, z + h], [x, z + h]]) ctx.lineTo(...project(px, pz))
        ctx.fill()
      }
      ctx.fillStyle = '#8d7a66'
      ctx.fillRect(0, 0, width, height)
      if (fake.visible) {
        quad(-0.55, -0.55, 1.1, 1.1, '#fff')
        quad(-0.4, -0.4, 0.8, 0.8, '#111')
        for (const [x, y] of whiteCells) quad((x - 5) / 10, (y - 5) / 10, 0.1005, 0.1005, '#fff')
      }
    }
    draw()
    const timer = setInterval(draw, 33)
    const stream = canvas.captureStream(30)
    const [track] = stream.getTracks()
    const stop = track.stop.bind(track)
    track.stop = () => { clearInterval(timer); stop() }
    fake.streams.push(stream)
    return stream
  }
  const Peer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Peer { constructor(...args) { super(...args); fake.peers += 1 } }
}

const results = []
const check = async (name, fn) => {
  await fn()
  results.push(name)
  console.log(`ok - ${name}`)
}

const attr = (page, name) => page.locator('main').getAttribute(name)
const waitTracking = (page, value) => page.waitForFunction((v) => document.querySelector('main')?.dataset.tracking === v, value, { timeout: 10_000 })
const read = (page) => page.evaluate(() => {
  const { port, view } = window.__tcRealSpace
  return {
    snapshot: port.snapshot(),
    resident: view.residentPosition,
    camera: view.cameraPosition,
    composited: view.composited,
    uuid: view.residentUuid,
  }
})
const aim = (page, eye, target = [0, 0, 0]) => page.evaluate(([e, t]) => Object.assign(window.__fakeCamera, { eye: e, target: t }), [eye, target])
const showMarker = (page, visible) => page.evaluate((v) => { window.__fakeCamera.visible = v }, visible)
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) })

async function open(browser, { viewport, portrait = false, storage = {}, query = '?mode=real-space&debug' }) {
  const context = await browser.newContext({ viewport, locale: 'ja-JP', hasTouch: portrait, isMobile: portrait })
  const page = await context.newPage()
  const net = { sockets: [], external: [], errors: [] }
  page.on('websocket', (ws) => net.sockets.push(ws.url()))
  page.on('request', (request) => {
    if (!request.url().startsWith(BASE) && !/^(data|blob):/.test(request.url())) net.external.push(request.url())
  })
  page.on('pageerror', (error) => net.errors.push(String(error)))
  await page.addInitScript(installFakeCamera, { whiteCells, portrait })
  await page.addInitScript((entries) => {
    for (const [key, value] of Object.entries(entries)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
  }, storage)
  await page.goto(`${BASE}/${query}`)
  return { context, page, net }
}

const savedRoom = { 'tc-vrsns2:resume-v1': JSON.stringify({ roomId: 'dummy-room', updatedAt: 1 }) }
const roster = {
  'tc-shared-character-index-v1': JSON.stringify({
    cid: '', from: 'tc-town', updatedAt: '2026-01-01T00:00:00Z',
    meta: { v: 1, updatedAt: '2026-01-01T00:00:00Z', entries: ['ダミーA', 'ダミーB'].map((name, i) => ({
      id: `dummy-${i}`, name, summary: '', updatedAt: '2026-01-01T00:00:00Z',
    })) },
  }),
}

async function arScenario(browser, label, options) {
  const { context, page, net } = await open(browser, { ...options, storage: { ...savedRoom, ...roster } })
  await page.getByTestId('rs-start-camera').waitFor()
  await shot(page, `${label}-1-start`)
  assert.equal(await page.evaluate(() => window.__fakeCamera.constraints.length), 0, 'camera must wait for the button')
  await page.locator('select').selectOption('dummy-1')
  await page.getByTestId('rs-start-camera').click()
  await waitTracking(page, 'tracking')
  await page.waitForTimeout(500)
  const first = await read(page)
  await shot(page, `${label}-2-tracking`)

  await check(`${label}: room coordinates stay fixed while the device moves`, async () => {
    assert.equal(first.snapshot.residentId, 'dummy-1')
    for (const eye of [[0, 5, 5], [2.5, 4, 5], [-3, 5, 4], [0.5, 7, 3], [1, 3.5, 7]]) {
      await aim(page, eye)
      await page.waitForTimeout(900)
      const now = await read(page)
      assert.equal(now.composited, true)
      assert.deepEqual(now.resident, first.resident)
      const off = Math.hypot(now.camera.x - eye[0], now.camera.y - eye[1], now.camera.z - eye[2])
      console.log(`  eye ${eye} -> estimated camera off by ${(off * 10).toFixed(1)} cm at 1:10`)
      assert.ok(off < 0.06 * Math.hypot(...eye), `camera pose off by ${off}`)
    }
    await shot(page, `${label}-3-moved`)
  })

  await check(`${label}: losing the marker stops compositing and freezes the walk; re-detection restores it`, async () => {
    await aim(page, [0, 5, 5])
    await page.waitForTimeout(500)
    await page.getByTestId('rs-lamp').click()
    await page.waitForTimeout(1200)
    await showMarker(page, false)
    await waitTracking(page, 'lost')
    const lost = await read(page)
    assert.equal(lost.composited, false)
    await page.waitForTimeout(800)
    const later = await read(page)
    assert.deepEqual(later.resident, lost.resident)
    assert.equal(later.snapshot.status, 'walking')
    await shot(page, `${label}-4-lost`)
    const before = await page.evaluate(() => performance.now())
    await aim(page, [-2, 4.5, 5])
    await showMarker(page, true)
    await waitTracking(page, 'tracking')
    const back = await read(page)
    const elapsed = (await page.evaluate(() => performance.now())) - before
    assert.equal(back.uuid, first.uuid)
    const moved = Math.hypot(back.resident.x - lost.resident.x, back.resident.z - lost.resident.z)
    assert.ok(moved <= 0.7 * (elapsed / 1000) + 0.05, `jumped ${moved}`)
    await page.waitForFunction(() => window.__tcRealSpace.port.snapshot().spot === 'lamp', null, { timeout: 8000 })
    const arrived = await read(page)
    assert.deepEqual(arrived.snapshot.position, { x: 1.1, z: -0.1 })
    await aim(page, [0, 5, 5])
    await page.waitForTimeout(700)
    await shot(page, `${label}-5-lamp`)
    await showMarker(page, false)
    await waitTracking(page, 'lost')
    await aim(page, [1, 5, 4])
    await showMarker(page, true)
    await waitTracking(page, 'tracking')
    assert.deepEqual((await read(page)).resident, arrived.resident)
  })

  await check(`${label}: a camera that stops falls back to the same resident in 3D`, async () => {
    const before = await read(page)
    await page.evaluate(() => {
      const [track] = window.__fakeCamera.streams.at(-1).getTracks()
      track.dispatchEvent(new Event('ended'))
    })
    await page.getByTestId('rs-retry').waitFor()
    await page.waitForTimeout(400)
    const after = await read(page)
    assert.equal(await attr(page, 'data-view'), 'simple')
    assert.equal(after.uuid, before.uuid)
    assert.deepEqual(after.resident, before.resident)
    await shot(page, `${label}-6-fallback`)
    await page.getByTestId('rs-retry').click()
    await waitTracking(page, 'tracking')
    assert.equal((await read(page)).uuid, before.uuid)
  })

  await check(`${label}: no audio, sockets, peers or external requests`, async () => {
    const { constraints, peers } = await page.evaluate(() => window.__fakeCamera)
    assert.ok(constraints.every(({ audio }) => audio === false))
    assert.equal(peers, 0)
    assert.deepEqual(net.sockets, [])
    assert.deepEqual(net.external, [])
  })

  await check(`${label}: closing ends the capture and does not join the saved room`, async () => {
    await page.getByTestId('rs-close').click()
    await page.locator('#join-room').waitFor()
    const states = await page.evaluate(() => window.__fakeCamera.streams.flatMap((s) => s.getTracks().map((t) => t.readyState)))
    assert.ok(states.length >= 2 && states.every((state) => state === 'ended'), String(states))
    await page.waitForTimeout(1500)
    assert.equal(await page.locator('#join-room').isVisible(), true)
    assert.ok(!page.url().includes('mode='))
    assert.equal(await page.evaluate(() => 'room' in Object.fromEntries(new URLSearchParams(location.search))), false)
  })
  assert.deepEqual(net.errors, [])
  await context.close()
}

async function run() {
  const server = urlArg >= 0 ? null : spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' })
  let browser
  try {
    for (let i = 0; i < 50; i += 1) {
      if (await fetch(BASE).then((r) => r.ok, () => false)) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] })
    await arScenario(browser, 'desktop', { viewport: { width: 1280, height: 800 } })
    await arScenario(browser, 'phone', { viewport: { width: 390, height: 844 }, portrait: true })

    await check('a refused camera shows the resident in 3D, and it can walk', async () => {
      const { context, page } = await open(browser, { viewport: { width: 390, height: 844 } })
      await page.evaluate(() => { window.__fakeCamera.deny = true })
      await page.getByTestId('rs-start-camera').click()
      await page.getByTestId('rs-retry').waitFor()
      const status = await page.getByTestId('rs-status').innerText()
      assert.match(status, /許可/)
      const before = await read(page)
      await page.getByTestId('rs-lamp').click()
      await page.waitForFunction(() => window.__tcRealSpace.port.snapshot().spot === 'lamp', null, { timeout: 8000 })
      const after = await read(page)
      assert.equal(after.uuid, before.uuid)
      assert.equal(after.composited, true)
      await shot(page, 'denied-simple')
      await page.getByTestId('rs-close').click()
      await page.goto(`${BASE}/?mode=real-space&debug`)
      await page.getByTestId('rs-start-simple').click()
      await page.waitForFunction(() => window.__tcRealSpace.view.composited)
      assert.deepEqual((await read(page)).resident, after.resident)
      await context.close()
    })

    await check('closing while the permission prompt is open stops the late stream', async () => {
      const { context, page } = await open(browser, { viewport: { width: 390, height: 844 } })
      await page.evaluate(() => { window.__fakeCamera.hold = new Promise((r) => { window.__release = r }) })
      await page.getByTestId('rs-start-camera').click()
      await page.getByTestId('rs-close').click()
      await page.evaluate(() => window.__release())
      await page.waitForFunction(() => window.__fakeCamera.streams.length === 1)
      await page.waitForFunction(() => window.__fakeCamera.streams[0].getTracks()[0].readyState === 'ended')
      await context.close()
    })

    await check('opening from the join form leaves the normal mode usable afterwards', async () => {
      const { context, page, net } = await open(browser, { viewport: { width: 1280, height: 800 }, query: '' })
      await page.getByRole('button', { name: 'リアル空間モード' }).click()
      await page.getByTestId('rs-start-simple').click()
      await page.getByTestId('rs-retry').waitFor()
      await page.getByTestId('rs-close').click()
      await page.locator('#join-room').fill(`dummy-${Date.now()}`)
      await page.locator('.join-submit').click()
      await page.locator('.join-screen').waitFor({ state: 'detached', timeout: 40_000 })
      await shot(page, 'normal-mode-after')
      assert.deepEqual(net.errors, [])
      await context.close()
    })

    if (VRM) {
      await check('a VRM from the local library is drawn in AR', async () => {
        const bytes = readFileSync(VRM)
        const checksum = createHash('sha256').update(bytes).digest('hex')
        const index = { cid: '', from: 'tc-town', updatedAt: 'x', meta: { v: 1, updatedAt: 'x', entries: [
          { id: 'dummy-vrm', name: 'ダミーVRM', summary: '', updatedAt: 'x', vrmChecksum: checksum },
        ] } }
        const { context, page, net } = await open(browser, { viewport: { width: 1280, height: 800 }, storage: { 'tc-shared-character-index-v1': JSON.stringify(index) } })
        await page.evaluate(([dataUrl, sum]) => new Promise((resolve, reject) => {
          const request = indexedDB.open('tc-vrm-viewer', 1)
          request.onupgradeneeded = () => request.result.createObjectStore('models', { keyPath: 'id' })
          request.onerror = reject
          request.onsuccess = () => {
            const tx = request.result.transaction('models', 'readwrite')
            tx.objectStore('models').put({ id: 'dummy', checksum: sum, dataUrl })
            tx.oncomplete = () => { request.result.close(); resolve() }
          }
        }), [`data:application/octet-stream;base64,${bytes.toString('base64')}`, checksum])
        await page.reload()
        await page.getByTestId('rs-start-camera').click()
        await waitTracking(page, 'tracking')
        await page.waitForTimeout(4000)
        console.log(`  status: ${(await page.getByTestId('rs-status').innerText()).replace(/\n/g, ' / ')}`)
        await shot(page, 'vrm-ar')
        assert.equal(await page.getByTestId('rs-status').locator('p').count(), 1, 'the avatar was replaced by the fallback')
        assert.deepEqual(net.external, [])
        await context.close()
      })
    }
    console.log(`\n${results.length} checks passed (simulated camera). Screenshots: ${SHOTS}`)
  } finally {
    await browser?.close()
    server?.kill()
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
