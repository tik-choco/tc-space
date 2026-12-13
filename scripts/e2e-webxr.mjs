// Browser check of markerless AR with a SIMULATED WebXR device: a level desk
// 50 cm below the start point, and exact poses. Nothing here proves how ARCore
// finds a real desk, or how the page looks over a real camera.
//
//   node scripts/e2e-webxr.mjs            # previews dist/ on :4180 (run npm run build first)
//   E2E_WEBXR_SHOTS_DIR=<dir>             # where screenshots go
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'

const PORT = 4180
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = process.env.E2E_WEBXR_SHOTS_DIR ?? path.join(tmpdir(), 'tc-space-e2e-webxr')
mkdirSync(SHOTS, { recursive: true })

/** Runs in the page: a phone looking at a desk, where every tap on the page is an XR tap. */
function installFakeXr() {
  const DESK = -0.5
  const fake = {
    eye: [0, 0, 0], target: [0, DESK, -0.5], tracked: true, desk: true, deny: null, hold: null,
    requests: [], sessions: [], anchors: 0, cameras: 0, peers: 0, drawn: null,
  }
  window.__fakeXr = fake
  const sub = (a, b) => a.map((v, i) => v - b[i])
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const unit = (a) => a.map((v) => v / Math.hypot(...a))
  /** A transform at `eye` whose -Z is `forward`. */
  const looking = (eye, forward) => {
    const z = unit(forward.map((v) => -v))
    const x = unit(cross([0, 1, 0], z))
    const y = cross(z, x)
    const trace = x[0] + y[1] + z[2]
    let q
    if (trace > 0) {
      const s = 2 * Math.sqrt(trace + 1)
      q = [(y[2] - z[1]) / s, (z[0] - x[2]) / s, (x[1] - y[0]) / s, s / 4]
    } else if (x[0] > y[1] && x[0] > z[2]) {
      const s = 2 * Math.sqrt(1 + x[0] - y[1] - z[2])
      q = [s / 4, (y[0] + x[1]) / s, (z[0] + x[2]) / s, (y[2] - z[1]) / s]
    } else if (y[1] > z[2]) {
      const s = 2 * Math.sqrt(1 + y[1] - x[0] - z[2])
      q = [(y[0] + x[1]) / s, s / 4, (z[1] + y[2]) / s, (z[0] - x[2]) / s]
    } else {
      const s = 2 * Math.sqrt(1 + z[2] - x[0] - y[1])
      q = [(z[0] + x[2]) / s, (z[1] + y[2]) / s, s / 4, (x[1] - y[0]) / s]
    }
    return new XRRigidTransform({ x: eye[0], y: eye[1], z: eye[2] }, { x: q[0], y: q[1], z: q[2], w: q[3] })
  }
  const TAN = Math.tan((32 * Math.PI) / 180)
  const pixelRay = (px, py) => {
    const f = unit(sub(fake.target, fake.eye))
    const r = unit(cross(f, [0, 1, 0]))
    const u = cross(r, f)
    const x = ((px / innerWidth) * 2 - 1) * TAN * (innerWidth / innerHeight)
    const y = (1 - (py / innerHeight) * 2) * TAN
    return unit(f.map((v, i) => v + r[i] * x + u[i] * y))
  }
  fake.onDesk = (px, py) => {
    const ray = pixelRay(px, py)
    const distance = (DESK - fake.eye[1]) / ray[1]
    return distance > 0 ? fake.eye.map((v, i) => v + ray[i] * distance) : null
  }
  const hits = (point) => fake.desk && point
    ? [{ getPose: () => ({ transform: new XRRigidTransform({ x: point[0], y: point[1], z: point[2] }) }) }] : []

  window.XRWebGLBinding = undefined
  window.XRWebGLLayer = class {
    constructor(_session, gl) { this.gl = gl }
    framebuffer = null
    ignoreDepthValues = false
    get framebufferWidth() { return innerWidth }
    get framebufferHeight() { return innerHeight }
    getViewport() { return { x: 0, y: 0, width: innerWidth, height: innerHeight } }
  }

  class Session extends EventTarget {
    visibilityState = 'visible'
    inputSources = []
    enabledFeatures = ['hit-test', 'dom-overlay', 'anchors']
    renderState = {}
    touch = null
    ended = false
    callbacks = new Map()
    nextId = 1
    constructor(root) {
      super()
      this.root = root
      const loop = (now) => {
        if (this.ended) return
        const frame = this.frame()
        const callbacks = [...this.callbacks.values()]
        this.callbacks.clear()
        for (const callback of callbacks) callback(now, frame)
        const canvas = this.renderState.baseLayer?.gl.canvas
        if (canvas && callbacks.length) this.measure(canvas)
        requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
      this.down = (event) => {
        const guard = new Event('beforexrselect', { bubbles: true, cancelable: true })
        event.target.dispatchEvent(guard)
        this.touch = guard.defaultPrevented ? null : { px: event.clientX, py: event.clientY, source: { targetRayMode: 'screen', targetRaySpace: {} } }
      }
      this.up = () => {
        if (!this.touch) return
        this.dispatchEvent(Object.assign(new Event('select'), { frame: this.frame(), inputSource: this.touch.source }))
        this.touch = null
      }
      window.addEventListener('pointerdown', this.down, true)
      window.addEventListener('pointerup', this.up, true)
    }
    measure(canvas) {
      const copy = document.createElement('canvas')
      copy.width = canvas.width / 4
      copy.height = canvas.height / 4
      const context = copy.getContext('2d')
      context.drawImage(canvas, 0, 0, copy.width, copy.height)
      const { data } = context.getImageData(0, 0, copy.width, copy.height)
      let count = 0
      let [left, right, top, bottom] = [Infinity, -Infinity, Infinity, -Infinity]
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] < 200) continue
        const x = ((i >> 2) % copy.width) * 4
        const y = Math.floor((i >> 2) / copy.width) * 4
        count += 1
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
      }
      fake.drawn = { count, left, right, top, bottom }
    }
    frame() {
      const pose = () => looking(fake.eye, sub(fake.target, fake.eye))
      const anchors = this.anchors ??= new Set()
      const aspect = innerWidth / innerHeight
      const [near, far] = [this.renderState.depthNear ?? 0.03, this.renderState.depthFar ?? 30]
      return {
        session: this,
        trackedAnchors: anchors,
        getViewerPose: () => fake.tracked ? {
          emulatedPosition: false,
          transform: pose(),
          views: [{
            eye: 'none', transform: pose(),
            projectionMatrix: new Float32Array([1 / (TAN * aspect), 0, 0, 0, 0, 1 / TAN, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]),
          }],
        } : null,
        getPose: (space) => space.anchor ? { transform: space.anchor }
          : this.touch && space === this.touch.source.targetRaySpace ? { transform: looking(fake.eye, pixelRay(this.touch.px, this.touch.py)) } : null,
        getHitTestResults: () => hits(fake.onDesk(innerWidth / 2, innerHeight / 2)),
        getHitTestResultsForTransientInput: () => this.touch
          ? [{ inputSource: this.touch.source, results: hits(fake.onDesk(this.touch.px, this.touch.py)) }] : [],
        createAnchor: async (transform) => {
          fake.anchors += 1
          const anchor = { anchorSpace: { anchor: transform }, delete: () => { anchors.delete(anchor); fake.anchors -= 1 } }
          anchors.add(anchor)
          return anchor
        },
      }
    }
    updateRenderState(state) { Object.assign(this.renderState, state) }
    requestAnimationFrame(callback) { this.callbacks.set(this.nextId, callback); return this.nextId++ }
    cancelAnimationFrame(id) { this.callbacks.delete(id) }
    async requestReferenceSpace() { return new EventTarget() }
    async requestHitTestSource() { return { cancel() {} } }
    async requestHitTestSourceForTransientInput() { return { cancel() {} } }
    async end() {
      if (this.ended) throw new DOMException('ended', 'InvalidStateError')
      this.ended = true
      window.removeEventListener('pointerdown', this.down, true)
      window.removeEventListener('pointerup', this.up, true)
      this.dispatchEvent(new Event('end'))
    }
  }

  Object.defineProperty(navigator, 'xr', { configurable: true, value: {
    isSessionSupported: async (mode) => mode === 'immersive-ar',
    requestSession: async (mode, init) => {
      fake.requests.push({ mode, required: init.requiredFeatures, optional: init.optionalFeatures, active: navigator.userActivation.isActive })
      if (fake.hold) await fake.hold
      if (fake.deny) throw new DOMException('dummy', fake.deny)
      const session = new Session(init.domOverlay.root)
      fake.sessions.push(session)
      return session
    },
  } })
  const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = (...args) => { fake.cameras += 1; return getUserMedia(...args) }
  WebGL2RenderingContext.prototype.makeXRCompatible = async () => {}
  const Peer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Peer { constructor(...args) { super(...args); fake.peers += 1 } }
}

const results = []
const check = async (name, fn) => {
  await fn()
  results.push(name)
  console.log(`ok - ${name}`)
}
const read = (page) => page.evaluate(() => {
  const { port, view } = window.__tcRealSpace
  return {
    snapshot: port.snapshot(), resident: view.residentPosition, viewer: view.cameraPosition,
    composited: view.composited, uuid: view.residentUuid, origin: view.roomOrigin, drawn: window.__fakeXr.drawn,
  }
})
const set = (page, values) => page.evaluate((v) => { Object.assign(window.__fakeXr, v) }, values)
const waitStatus = (page, value) => page.waitForFunction((v) => document.querySelector('main')?.dataset.tracking === v, value, { timeout: 10_000 })
const near = (a, b, tolerance = 1e-3) => a.every((v, i) => Math.abs(v - b[i]) < tolerance)
const point = ({ x, y, z }) => [x, y, z]
// The page hides its own canvas during AR, as the device draws it; show it for the picture.
const shot = async (page, name, xr = true) => {
  const style = xr && await page.addStyleTag({ content: '.real-space .rs-canvas{visibility:visible!important} body{background:#8d7a66!important}' })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
  if (style) await style.evaluate((node) => node.remove())
}

async function open(browser, before) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ja-JP', hasTouch: true, isMobile: true })
  const page = await context.newPage()
  const net = { sockets: [], outside: [], bodies: [], errors: [] }
  page.on('websocket', (ws) => net.sockets.push(ws.url()))
  page.on('request', (request) => {
    if (!request.url().startsWith(BASE) && !/^(data|blob):/.test(request.url())) net.outside.push(request.url())
    if (request.method() !== 'GET') net.bodies.push(request.url())
  })
  page.on('pageerror', (error) => net.errors.push(String(error)))
  await page.addInitScript(installFakeXr)
  if (before) await page.addInitScript(before)
  await page.goto(`${BASE}/?mode=real-space&debug`)
  return { context, page, net }
}
const start = async (page) => {
  await page.getByTestId('rs-start-xr').click()
  await waitStatus(page, 'ready')
}

async function run() {
  const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' })
  let browser
  try {
    for (let i = 0; i < 50; i += 1) {
      if (await fetch(BASE).then((r) => r.ok, () => false)) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] })
    const { context, page, net } = await open(browser)
    let placed

    await check('the session starts from the button and asks for no camera pixels', async () => {
      await page.getByTestId('rs-start-xr').waitFor()
      assert.match(await page.getByTestId('rs-start-xr').innerText(), /試験機能/)
      await page.waitForTimeout(800)
      await shot(page, '1-start', false)
      assert.equal(await page.evaluate(() => window.__fakeXr.requests.length), 0)
      await set(page, { desk: false })
      await page.getByTestId('rs-start-xr').click()
      await waitStatus(page, 'searching')
      assert.deepEqual(await page.evaluate(() => window.__fakeXr.requests), [
        { mode: 'immersive-ar', required: ['hit-test', 'dom-overlay'], optional: ['anchors'], active: true },
      ])
      await page.mouse.click(195, 450)
      await page.waitForTimeout(200)
      assert.equal((await read(page)).origin, null, 'nothing may be placed without a desk')
    })

    await check('a tap on the controls does not place the room', async () => {
      await set(page, { desk: true })
      await waitStatus(page, 'ready')
      await shot(page, '2-ready')
      await page.getByTestId('rs-wait').click()
      await page.getByTestId('rs-seat').click()
      await page.waitForTimeout(200)
      assert.equal((await read(page)).origin, null)
      assert.equal(await page.locator('main').getAttribute('data-tracking'), 'ready')
    })

    await check('the room stands where the desk was tapped', async () => {
      const expected = await page.evaluate(() => window.__fakeXr.onDesk(230, 480))
      await page.mouse.move(230, 480)
      await page.mouse.down()
      await page.waitForTimeout(120)
      await page.mouse.up()
      await waitStatus(page, 'tracking')
      await page.waitForFunction(() => window.__tcRealSpace.view.composited)
      await page.waitForTimeout(300)
      placed = await read(page)
      assert.ok(near(point(placed.origin), expected), `${JSON.stringify(placed.origin)} != ${expected}`)
      // 50 cm is 5 room units, and the viewer is straight ahead of the room.
      assert.ok(Math.abs(placed.viewer.y - 5) < 0.01 && Math.abs(placed.viewer.x) < 0.01 && placed.viewer.z > 0, JSON.stringify(placed.viewer))
      assert.equal(await page.evaluate(() => window.__fakeXr.anchors), 1)
      const { left, right, top, bottom, count } = placed.drawn
      assert.ok(count > 50 && left < 230 && right > 230 && top < 480 && bottom > 440, JSON.stringify(placed.drawn))
      await shot(page, '3-placed')
    })

    await check('walking around the desk moves only the viewer', async () => {
      for (const eye of [[0.3, 0.1, -0.1], [-0.4, 0, -0.3], [0, -0.1, 0.2]]) {
        await set(page, { eye, target: point(placed.origin) })
        await page.waitForTimeout(250)
        const now = await read(page)
        assert.ok(near(point(now.origin), point(placed.origin)))
        assert.deepEqual(now.resident, placed.resident)
        assert.equal(now.uuid, placed.uuid)
        // The room is in the middle of the picture because the phone looks at it.
        assert.ok(now.drawn.left < 195 && now.drawn.right > 195 && now.drawn.bottom > 400, JSON.stringify(now.drawn))
      }
      await page.mouse.click(120, 400)
      await page.waitForTimeout(150)
      assert.ok(near(point((await read(page)).origin), point(placed.origin)), 'a later tap must not move the room')
    })

    await check('losing track hides the room and freezes the walk, then it returns in place', async () => {
      await page.getByTestId('rs-lamp').click()
      await page.waitForTimeout(600)
      await set(page, { tracked: false })
      await waitStatus(page, 'lost')
      await page.waitForTimeout(100)
      const lost = await read(page)
      assert.equal(lost.composited, false)
      assert.equal(lost.origin, null)
      assert.equal(lost.snapshot.status, 'walking')
      await page.waitForTimeout(500)
      assert.deepEqual((await read(page)).resident, lost.resident)
      await set(page, { tracked: true })
      await waitStatus(page, 'tracking')
      await page.waitForFunction(() => window.__tcRealSpace.port.snapshot().spot === 'lamp', null, { timeout: 8000 })
      await page.waitForTimeout(200)
      const back = await read(page)
      assert.ok(near(point(back.origin), point(placed.origin)))
      assert.deepEqual(back.snapshot.position, { x: 1.1, z: -0.1 })
      assert.equal(back.uuid, placed.uuid)
      await shot(page, '4-lamp')
    })

    await check('the place can be chosen again with a quick tap', async () => {
      await page.getByTestId('rs-place-again').click()
      await waitStatus(page, 'ready')
      assert.equal(await page.evaluate(() => window.__fakeXr.anchors), 0)
      const expected = await page.evaluate(() => window.__fakeXr.onDesk(150, 430))
      await page.evaluate(() => {
        for (const type of ['pointerdown', 'pointerup']) document.querySelector('main').dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 150, clientY: 430 }))
      })
      await waitStatus(page, 'tracking')
      await page.waitForTimeout(150)
      const now = await read(page)
      assert.ok(near(point(now.origin), expected), JSON.stringify(now.origin))
      assert.equal(now.snapshot.spot, 'lamp')
    })

    await check('the MISTL Companion panel opens over AR without moving the room', async () => {
      const before = await read(page)
      await page.getByTestId('cp-open').click()
      assert.equal(await page.evaluate(() => {
        const dialog = document.querySelector('dialog[open]')
        return !!dialog && window.__fakeXr.sessions.at(-1).root.contains(dialog)
      }), true)
      await shot(page, '5-companion')
      await page.keyboard.press('Escape')
      const after = await read(page)
      assert.deepEqual(after.origin, before.origin)
      assert.equal(after.snapshot.view, 'xr')
    })

    await check('ending AR with the back button shows the same resident in 3D, and AR can start again', async () => {
      const before = await read(page)
      await page.evaluate(() => window.__fakeXr.sessions.at(-1).end())
      await page.getByTestId('rs-retry-xr').waitFor()
      await page.waitForFunction(() => window.__tcRealSpace.view.composited)
      const simple = await read(page)
      assert.equal(simple.snapshot.view, 'simple')
      assert.equal(simple.uuid, before.uuid)
      assert.deepEqual(simple.resident, before.resident)
      assert.equal(simple.origin, null)
      const size = await page.getByTestId('rs-canvas').evaluate((c) => [c.width / c.clientWidth, c.height / c.clientHeight])
      assert.ok(Math.abs(size[0] - size[1]) < 0.01, `canvas size was not restored: ${size}`)
      await shot(page, '6-simple', false)
      await page.getByTestId('rs-retry-xr').click()
      await waitStatus(page, 'ready')
      await page.mouse.click(195, 450)
      await waitStatus(page, 'tracking')
      assert.equal((await read(page)).uuid, before.uuid)
    })

    await check('nothing about the camera or the space is stored or sent', async () => {
      const { cameras, peers } = await page.evaluate(() => ({ cameras: window.__fakeXr.cameras, peers: window.__fakeXr.peers }))
      assert.equal(cameras, 0)
      assert.equal(peers, 0)
      assert.deepEqual(net.sockets, [])
      assert.deepEqual(net.outside, [])
      assert.deepEqual(net.bodies, [])
      const saved = JSON.parse(await page.evaluate(() => localStorage.getItem('tc-vrsns2:real-space-v1')))
      assert.deepEqual(Object.keys(saved).filter((key) => /view|track|origin|anchor|matrix/i.test(key)), [])
      console.log(`  saved keys: ${Object.keys(saved)}`)
    })

    await check('closing ends the session', async () => {
      await page.getByTestId('rs-close').click()
      await page.locator('#join-room').waitFor()
      assert.equal(await page.evaluate(() => window.__fakeXr.sessions.every(({ ended }) => ended)), true)
      assert.deepEqual(net.errors, [])
      await context.close()
    })

    await check('a shared place moves the resident in AR, and only its name is sent (simulated MISTL)', async () => {
      const { context, page, net } = await open(browser, () => localStorage.setItem('tc-vrsns2:companion-v1',
        JSON.stringify({ v: 1, address: 'http://127.0.0.1:6478', token: `mcd_${'0'.repeat(64)}` })))
      const sent = []
      const me = { id: 'dummy-device', name: 'dummy' }
      const state = {
        api: 1, version: 1, companion: { id: 'dummy', name: 'ダミー' }, you: me, control: { holder: null, yours: false, until_ms: null },
        spot: 'lamp', link: { mode: 'live', reason: '' }, errand: null, envelope: null, conversation: [],
      }
      await page.route('http://127.0.0.1:6478/**', async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        const headers = { 'Access-Control-Allow-Origin': BASE, 'Access-Control-Allow-Headers': 'authorization, content-type' }
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
        if (request.method() === 'POST') {
          const body = request.postDataJSON()
          sent.push({ path: url.pathname, body })
          if (url.pathname.endsWith('/control')) Object.assign(state, { control: body.action === 'take' ? { holder: me, yours: true, until_ms: Date.now() + 60_000 } : { holder: null, yours: false, until_ms: null } })
          if (url.pathname.endsWith('/spot')) state.spot = body.spot
          state.version += 1
        } else {
          sent.push({ path: url.pathname, query: [...url.searchParams.keys()] })
          for (let i = 0; i < 50 && Number(url.searchParams.get('after')) === state.version; i += 1) await new Promise((r) => setTimeout(r, 100))
        }
        return route.fulfill({ status: 200, headers, json: state }).catch(() => {})
      })
      await page.reload()
      await page.waitForFunction(() => window.__tcRealSpace?.port.snapshot().spot === 'lamp')
      await start(page)
      await page.mouse.click(195, 450)
      await waitStatus(page, 'tracking')
      await page.getByTestId('rs-seat').click()
      await page.waitForFunction(() => window.__tcRealSpace.port.snapshot().spot === 'seat', null, { timeout: 8000 })
      state.spot = 'lamp'
      state.version += 1
      await page.waitForFunction(() => window.__tcRealSpace.port.snapshot().spot === 'lamp', null, { timeout: 15_000 })
      const posts = sent.filter(({ body }) => body)
      assert.deepEqual(posts.find(({ path }) => path.endsWith('/spot')).body.spot, 'seat')
      for (const { path, body } of posts) {
        assert.deepEqual(Object.keys(body).sort(), path.endsWith('/spot') ? ['spot', 'version'] : body.action === 'take' ? ['action', 'force'] : ['action'])
      }
      assert.ok(sent.every(({ query = [] }) => query.every((key) => ['after', 'wait', 'link'].includes(key))))
      assert.deepEqual(net.sockets, [])
      assert.ok(net.outside.every((url) => url.startsWith('http://127.0.0.1:6478/')))
      assert.deepEqual(net.errors, [])
      await context.close()
    })

    await check('a refused session falls back to 3D and leaves the marker camera usable', async () => {
      const { context, page, net } = await open(browser)
      for (const [deny, text] of [['NotAllowedError', /許可/], ['NotSupportedError', /利用できない/]]) {
        await set(page, { deny })
        await page.locator('[data-testid=rs-start-xr], [data-testid=rs-retry-xr]').click()
        await page.waitForFunction((source) => new RegExp(source).test(document.querySelector('[data-testid=rs-status]')?.textContent), text.source)
        assert.equal((await read(page)).snapshot.view, 'simple')
      }
      await page.getByTestId('rs-retry').click()
      await page.waitForFunction(() => window.__fakeXr.cameras === 1)
      assert.deepEqual(net.errors, [])
      await context.close()
    })

    await check('closing during the prompt ends the late session', async () => {
      const { context, page, net } = await open(browser)
      await page.evaluate(() => { window.__fakeXr.hold = new Promise((r) => { window.__release = r }) })
      await page.getByTestId('rs-start-xr').click()
      await page.getByTestId('rs-close').click()
      await page.evaluate(() => window.__release())
      await page.waitForFunction(() => window.__fakeXr.sessions[0]?.ended)
      assert.deepEqual(net.errors, [])
      await context.close()
    })

    await check('hiding the page ends AR', async () => {
      const { context, page } = await open(browser)
      await start(page)
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
      await page.getByTestId('rs-retry-xr').waitFor()
      assert.equal(await page.evaluate(() => window.__fakeXr.sessions[0].ended), true)
      await context.close()
    })

    await check('a browser without WebXR keeps the marker and 3D starts', async () => {
      const { context, page } = await open(browser, () => Object.defineProperty(navigator, 'xr', { configurable: true, value: undefined }))
      await page.getByText('ARCore').waitFor()
      assert.equal(await page.getByTestId('rs-start-xr').count(), 0)
      assert.equal(await page.getByTestId('rs-start-camera').isEnabled(), true)
      await page.getByTestId('rs-start-simple').click()
      await page.waitForFunction(() => window.__tcRealSpace.view.composited)
      await context.close()
    })
    console.log(`\n${results.length} checks passed (simulated WebXR device). Screenshots: ${SHOTS}`)
  } finally {
    await browser?.close()
    server.kill()
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
