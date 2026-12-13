import { Matrix4, Quaternion, Vector3 } from 'three'

/** One room unit is 10 cm, the same size the printed marker gives. */
export const XR_UNIT_METRES = 0.1

export type XrStatus = 'searching' | 'ready' | 'tracking' | 'lost'
export type XrError = 'denied' | 'unsupported' | 'failed'
export type XrResult = { ok: true; session: XRSession } | { ok: false; error: XrError }

type XrSystem = Pick<XRSystem, 'isSessionSupported' | 'requestSession'>

const browserXr = (): XrSystem | undefined => globalThis.navigator?.xr

export async function isXrSupported(xr = browserXr()): Promise<boolean> {
  try {
    return !!xr && await xr.isSessionSupported('immersive-ar')
  } catch {
    return false
  }
}

/** Must be called directly from a tap. Camera pixels (`camera-access`) are never asked for. */
export async function requestXrSession(root: Element, xr = browserXr()): Promise<XrResult> {
  if (!xr) return { ok: false, error: 'unsupported' }
  try {
    const session = await xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test', 'dom-overlay'],
      optionalFeatures: ['anchors'],
      domOverlay: { root },
    })
    return { ok: true, session }
  } catch (error) {
    const name = (error as { name?: string } | null)?.name
    if (name === 'NotAllowedError' || name === 'SecurityError') return { ok: false, error: 'denied' }
    return { ok: false, error: name === 'NotSupportedError' ? 'unsupported' : 'failed' }
  }
}

const up = new Vector3(0, 1, 0)

/** The room stands upright on `point` with its front (+Z) turned to the viewer. */
export function roomPlacement(point: Vector3, viewer: Vector3): Matrix4 {
  const yaw = Math.atan2(viewer.x - point.x, viewer.z - point.z)
  return new Matrix4().compose(point, new Quaternion().setFromAxisAngle(up, yaw), new Vector3(1, 1, 1))
}

/** The hit position, or null unless the surface is level and faces up. */
export function levelHit(matrix: Float32Array): Vector3 | null {
  return matrix[5] > 0.9 ? new Vector3(matrix[12], matrix[13], matrix[14]) : null
}

/** Where a pointing ray (-Z of `ray`) meets the level plane at `height`, within reach. */
export function rayOnPlane(ray: Float32Array, height: number): Vector3 | null {
  const origin = new Vector3(ray[12], ray[13], ray[14])
  const direction = new Vector3(-ray[8], -ray[9], -ray[10]).normalize()
  const distance = (height - origin.y) / direction.y
  return direction.y < 0 && distance > 0 && distance < 5 ? origin.addScaledVector(direction, distance) : null
}

export type XrFrameState = {
  status: XrStatus
  viewer: Vector3 | null
  /** The room in the session's space (metres), only while it may be drawn. */
  room: Matrix4 | null
  /** A level surface ahead while choosing the place. */
  surface: Vector3 | null
}

/** Finds a desk, puts the room where the user taps and keeps it there. Nothing is stored. */
export class XrPlacement {
  private readonly session: XRSession
  private readonly space: XRReferenceSpace
  private ahead: XRHitTestSource | undefined
  private touch: XRTransientInputHitTestSource | undefined
  private touched = new Map<XRInputSource, Vector3>()
  private surface: Vector3 | null = null
  private viewer: Vector3 | null = null
  private room: Matrix4 | null = null
  private anchor: XRAnchor | null = null
  private anchorSeen = false
  private needsAnchor = false
  private disposed = false

  private constructor(session: XRSession, space: XRReferenceSpace) {
    this.session = session
    this.space = space
  }

  static async create(session: XRSession, space: XRReferenceSpace): Promise<XrPlacement> {
    const placement = new XrPlacement(session, space)
    try {
      const viewerSpace = await session.requestReferenceSpace('viewer')
      placement.ahead = await session.requestHitTestSource!({ space: viewerSpace })
      placement.touch = await session.requestHitTestSourceForTransientInput!({ profile: 'generic-touchscreen' })
    } catch (error) {
      placement.dispose()
      throw error
    }
    session.addEventListener('select', placement.select)
    space.addEventListener('reset', placement.spaceReset)
    return placement
  }

  update(frame: XRFrame): XrFrameState {
    const pose = frame.getViewerPose(this.space)
    const { x, y, z } = pose?.transform.position ?? {}
    // An emulated position is a guess made while the device has lost its surroundings.
    this.viewer = pose && !pose.emulatedPosition ? new Vector3(x, y, z) : null
    this.touched.clear()
    this.surface = null
    if (this.room) return this.follow(frame)
    if (!this.viewer) return this.state('lost')

    this.surface = this.ahead ? this.firstLevel(frame.getHitTestResults(this.ahead)) : null
    for (const { inputSource, results } of this.touch ? frame.getHitTestResultsForTransientInput(this.touch) : []) {
      const point = this.firstLevel(results)
      if (point) this.touched.set(inputSource, point)
    }
    return this.state(this.surface || this.touched.size ? 'ready' : 'searching')
  }

  placeAgain(): void {
    this.anchor?.delete()
    this.anchor = null
    this.needsAnchor = false
    this.room = null
  }

  dispose(): void {
    this.disposed = true
    this.session.removeEventListener('select', this.select)
    this.space.removeEventListener('reset', this.spaceReset)
    for (const release of [() => this.ahead?.cancel(), () => this.touch?.cancel(), () => this.anchor?.delete()]) {
      try {
        release()
      } catch {
        // An ended session has released it already.
      }
    }
    this.anchor = null
  }

  private state(status: XrStatus): XrFrameState {
    return { status, viewer: this.viewer, surface: this.surface, room: status === 'tracking' ? this.room : null }
  }

  private firstLevel(results: readonly XRHitTestResult[]): Vector3 | null {
    for (const result of results) {
      const pose = result.getPose(this.space)
      const point = pose && levelHit(pose.transform.matrix)
      if (point) return point
    }
    return null
  }

  private follow(frame: XRFrame): XrFrameState {
    if (this.needsAnchor) {
      this.needsAnchor = false
      this.createAnchor(frame, this.room!)
    }
    if (!this.viewer) return this.state('lost')
    if (this.anchor) {
      const pose = frame.trackedAnchors?.has(this.anchor) ? frame.getPose(this.anchor.anchorSpace, this.space) : null
      if (pose) {
        this.anchorSeen = true
        this.room = new Matrix4().fromArray(pose.transform.matrix)
      } else if (this.anchorSeen) {
        return this.state('lost')
      }
    }
    return this.state('tracking')
  }

  private createAnchor(frame: XRFrame, room: Matrix4): void {
    if (!frame.createAnchor) return
    const position = new Vector3()
    const orientation = new Quaternion()
    room.decompose(position, orientation, new Vector3())
    const keep = (anchor: XRAnchor | undefined) => {
      if (!anchor) return
      // The place may have been chosen again in the meantime.
      if (this.disposed || this.room !== room) return anchor.delete()
      this.anchorSeen = false
      this.anchor = anchor
    }
    try {
      // Without an anchor the place still holds in the session's own space.
      Promise.resolve(frame.createAnchor(new XRRigidTransform(position, orientation), this.space)).then(keep).catch(() => {})
    } catch {
      return
    }
  }

  private select = ({ frame, inputSource }: XRInputSourceEvent) => {
    if (this.room || !this.viewer) return
    let point = this.touched.get(inputSource) ?? null
    if (!point && this.surface) {
      // A quick tap can end before its own hit test has a result.
      const ray = frame.getPose(inputSource.targetRaySpace, this.space)
      point = ray ? rayOnPlane(ray.transform.matrix, this.surface.y) : null
    }
    if (!point) return
    this.room = roomPlacement(point, this.viewer)
    this.needsAnchor = true
  }

  private spaceReset = () => {
    if (!this.anchor) this.placeAgain()
  }
}
