import { Matrix4, Vector3 } from 'three'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createResidentController } from './residentPort'
import { createRoomState } from './room'
import { isXrSupported, levelHit, rayOnPlane, requestXrSession, roomPlacement, XrPlacement } from './webxr'

const matrixAt = (x: number, y: number, z: number) => new Float32Array(new Matrix4().makeTranslation(x, y, z).elements)
const wall = new Float32Array(new Matrix4().makeRotationX(Math.PI / 2).elements)
const origin = (matrix: Matrix4 | null) => matrix && new Vector3().setFromMatrixPosition(matrix).toArray()

class FakeSession extends EventTarget {
  ahead = { cancel: vi.fn() }
  touch = { cancel: vi.fn() }
  requestReferenceSpace = vi.fn(async () => ({}))
  requestHitTestSource = vi.fn(async () => this.ahead)
  requestHitTestSourceForTransientInput = vi.fn(async () => this.touch)
}

beforeEach(() => {
  vi.stubGlobal('XRRigidTransform', class { matrix: Float32Array; constructor(p: Vector3) { this.matrix = matrixAt(p.x, p.y, p.z) } })
})
afterEach(() => vi.unstubAllGlobals())

async function setup({ anchors = true } = {}) {
  const session = new FakeSession()
  const space = new EventTarget()
  const world = {
    viewer: [0, 0, 0] as [number, number, number] | null,
    emulated: false,
    ahead: [matrixAt(0, -0.5, -0.5)] as Float32Array[],
    touch: [] as Float32Array[],
    anchor: null as Float32Array | null,
  }
  const inputSource = { targetRaySpace: { ray: true } }
  const anchor = { anchorSpace: { anchor: true }, delete: vi.fn() }
  const createAnchor = vi.fn(async () => anchor)
  const hit = (matrix: Float32Array) => ({ getPose: () => ({ transform: { matrix } }) })
  const frame = {
    getViewerPose: () => {
      if (!world.viewer) return null
      const [x, y, z] = world.viewer
      return { transform: { position: { x, y, z } }, emulatedPosition: world.emulated }
    },
    getHitTestResults: () => world.ahead.map(hit),
    getHitTestResultsForTransientInput: () => world.touch.length ? [{ inputSource, results: world.touch.map(hit) }] : [],
    getPose: (of: unknown) => {
      if (of === anchor.anchorSpace) return world.anchor && { transform: { matrix: world.anchor } }
      // A ray 45 degrees down from the viewer, ahead.
      return { transform: { matrix: new Float32Array(new Matrix4().makeRotationX(-Math.PI / 4).elements) } }
    },
    get trackedAnchors() { return new Set(world.anchor ? [anchor] : []) },
    ...(anchors && { createAnchor }),
  } as unknown as XRFrame
  const placement = await XrPlacement.create(session as unknown as XRSession, space as unknown as XRReferenceSpace)
  const tap = () => session.dispatchEvent(Object.assign(new Event('select'), { frame, inputSource }))
  return { session, space, world, anchor, createAnchor, placement, tap, update: () => placement.update(frame) }
}

it('reports support without throwing', async () => {
  const xr = (isSessionSupported: () => Promise<boolean>) => ({ isSessionSupported, requestSession: vi.fn() })
  expect(await isXrSupported(undefined)).toBe(false)
  expect(await isXrSupported(xr(async () => true))).toBe(true)
  expect(await isXrSupported(xr(async () => false))).toBe(false)
  expect(await isXrSupported(xr(async () => { throw new DOMException('', 'SecurityError') }))).toBe(false)
})

it('asks for no camera pixels or depth, and names each failure', async () => {
  const root = {} as Element
  const session = {} as XRSession
  const requestSession = vi.fn(async () => session)
  const xr = { isSessionSupported: vi.fn(), requestSession }
  expect(await requestXrSession(root, xr)).toEqual({ ok: true, session })
  expect(requestSession).toHaveBeenCalledWith('immersive-ar', {
    requiredFeatures: ['hit-test', 'dom-overlay'], optionalFeatures: ['anchors'], domOverlay: { root },
  })
  for (const [name, error] of [['NotAllowedError', 'denied'], ['SecurityError', 'denied'], ['NotSupportedError', 'unsupported'], ['InvalidStateError', 'failed']]) {
    requestSession.mockRejectedValueOnce(new DOMException('', name))
    expect(await requestXrSession(root, xr)).toEqual({ ok: false, error })
  }
  expect(await requestXrSession(root, undefined)).toEqual({ ok: false, error: 'unsupported' })
})

it('stands the room upright with its front to the viewer', () => {
  const room = roomPlacement(new Vector3(1, -0.5, -1), new Vector3(3, 1, -1))
  expect(origin(room)).toEqual([1, -0.5, -1])
  const front = new Vector3(0, 0, 1).transformDirection(room)
  expect(front.x).toBeCloseTo(1)
  expect(front.y).toBeCloseTo(0)
  expect(new Vector3(0, 1, 0).transformDirection(room).y).toBeCloseTo(1)
})

it('accepts only level surfaces and reachable points', () => {
  expect(levelHit(matrixAt(1, 2, 3))?.toArray()).toEqual([1, 2, 3])
  expect(levelHit(wall)).toBeNull()
  const down = new Float32Array(new Matrix4().makeRotationX(-Math.PI / 4).elements)
  expect(rayOnPlane(down, -0.5)?.z).toBeCloseTo(-0.5)
  expect(rayOnPlane(down, 0.5)).toBeNull()
  expect(rayOnPlane(matrixAt(0, 0, 0), -0.5)).toBeNull()
  expect(rayOnPlane(new Float32Array(new Matrix4().makeRotationX(-0.01).elements), -0.5)).toBeNull()
})

it('waits for a desk, then puts the room exactly where the tap hit', async () => {
  const { world, update, tap } = await setup()
  world.ahead = [wall]
  expect(update()).toMatchObject({ status: 'searching', room: null, surface: null })
  tap()
  expect(update().status).toBe('searching')
  world.ahead = [matrixAt(0, -0.5, -0.5)]
  world.touch = [matrixAt(0.25, -0.5, -0.75)]
  expect(update()).toMatchObject({ status: 'ready', room: null })
  tap()
  const placed = update()
  expect(placed.status).toBe('tracking')
  expect(placed.surface).toBeNull()
  expect(origin(placed.room)).toEqual([0.25, -0.5, -0.75])
  world.touch = [matrixAt(1, -0.5, -1)]
  tap()
  expect(origin(update().room)).toEqual([0.25, -0.5, -0.75])
})

it('uses the pointing ray when a quick tap has no hit of its own', async () => {
  const { update, tap } = await setup()
  update()
  tap()
  const [x, y, z] = origin(update().room)!
  expect(x).toBeCloseTo(0)
  expect(y).toBeCloseTo(-0.5)
  expect(z).toBeCloseTo(-0.5)
})

it('follows the anchor, and hides the room while tracking is lost', async () => {
  const { world, update, tap, createAnchor } = await setup()
  update()
  tap()
  update()
  expect(createAnchor).toHaveBeenCalledTimes(1)
  await Promise.resolve()
  await Promise.resolve()
  world.anchor = matrixAt(0.01, -0.5, -0.5)
  expect(origin(update().room)![0]).toBeCloseTo(0.01)
  world.viewer = null
  expect(update()).toMatchObject({ status: 'lost', room: null })
  world.viewer = [0.3, 0, 0]
  world.emulated = true
  expect(update()).toMatchObject({ status: 'lost', room: null })
  world.emulated = false
  const back = update()
  expect(back.status).toBe('tracking')
  expect(origin(back.room)![0]).toBeCloseTo(0.01)
  world.anchor = null
  expect(update()).toMatchObject({ status: 'lost', room: null })
})

it('holds the place without anchors until the space itself is reset', async () => {
  const { update, tap, space } = await setup({ anchors: false })
  update()
  tap()
  expect(update().status).toBe('tracking')
  space.dispatchEvent(new Event('reset'))
  expect(update()).toMatchObject({ status: 'ready', room: null })
})

it('places again, dropping an anchor that arrives late', async () => {
  const { placement, update, tap, anchor } = await setup()
  update()
  tap()
  update()
  placement.placeAgain()
  await Promise.resolve()
  await Promise.resolve()
  expect(anchor.delete).toHaveBeenCalledTimes(1)
  expect(update()).toMatchObject({ status: 'ready', room: null })
})

it('releases everything on dispose', async () => {
  const { placement, session, update, tap, anchor } = await setup()
  update()
  tap()
  update()
  await Promise.resolve()
  await Promise.resolve()
  placement.dispose()
  expect(session.ahead.cancel).toHaveBeenCalled()
  expect(session.touch.cancel).toHaveBeenCalled()
  expect(anchor.delete).toHaveBeenCalledTimes(1)
})

it('walks the resident in WebXR only while the room is tracked', () => {
  const controller = createResidentController(createRoomState())
  controller.setView('xr', true)
  controller.port.dispatch({ v: 1, type: 'goto', spot: 'lamp' })
  const { x } = controller.port.snapshot().position
  controller.step(0.1)
  const moved = controller.port.snapshot().position
  expect(moved.x).toBeGreaterThan(x)
  controller.setView('xr', false)
  controller.step(0.1)
  expect(controller.port.snapshot().position).toEqual(moved)
  expect(Object.keys(controller.port.snapshot()).sort()).toEqual(
    ['position', 'residentId', 'spot', 'status', 'target', 'tracking', 'v', 'view'])
})
