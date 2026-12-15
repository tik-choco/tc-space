// Pure helpers for the immersive layer (no renderer, no DOM) so the parts that
// are easy to get backwards — frames, turn pivots, stick edges — are unit tested.
//
// Frames used throughout src/xr:
//  - "local"  = reference-space coordinates three.js reports for the camera /
//    controllers (children of the rig; origin = the local-floor origin).
//  - "world"  = scene coordinates. world = rigPos + R(rigYaw) * local.
//  - "avatar" = origin at the avatar's feet, rotated by its heading `ry` (the
//    MSG_STATE convention: avatars face +Z, forward = (sin ry, cos ry)).
// R(θ) is a rotation about +Y exactly as three.js does it: x' = x·cosθ + z·sinθ,
// z' = −x·sinθ + z·cosθ.
import * as THREE from 'three'

export type Vec2 = { x: number; y: number }

/**
 * Radial dead zone with rescale: inside `dz` the stick reads zero, outside it
 * ramps from 0 at the rim to 1 at full deflection, so there is no jump when the
 * stick leaves the dead zone. Writes into `out` (hot path: no allocation).
 */
export function applyDeadzone(x: number, y: number, dz: number, out: Vec2): Vec2 {
  const len = Math.hypot(x, y)
  if (!(len > dz) || !Number.isFinite(len)) {
    out.x = 0
    out.y = 0
    return out
  }
  const scaled = Math.min(1, (len - dz) / (1 - dz))
  out.x = (x / len) * scaled
  out.y = (y / len) * scaled
  return out
}

/** Rising/falling edge detector for a button read every frame. */
export class EdgeButton {
  private down = false
  /** Returns true exactly on the frame the button goes from released to pressed. */
  pressed(isDown: boolean): boolean {
    const edge = isDown && !this.down
    this.down = isDown
    return edge
  }
  reset(): void {
    this.down = false
  }
}

/**
 * Snap turn with hysteresis: one step per deflection past `enter`, re-armed only
 * after the stick relaxes below `rearm` — holding the stick never spins the user
 * (the classic comfort rule). Returns the yaw delta in radians (positive =
 * counter-clockwise seen from above, three.js's rotation.y sense), so pushing
 * RIGHT returns a negative delta.
 */
export class SnapTurner {
  private armed = true
  private readonly stepRad: number
  private readonly enter: number
  private readonly rearm: number
  constructor(stepRad = (30 * Math.PI) / 180, enter = 0.7, rearm = 0.35) {
    this.stepRad = stepRad
    this.enter = enter
    this.rearm = rearm
  }
  step(axisX: number): number {
    if (Math.abs(axisX) < this.rearm) {
      this.armed = true
      return 0
    }
    if (this.armed && Math.abs(axisX) >= this.enter) {
      this.armed = false
      return axisX > 0 ? -this.stepRad : this.stepRad
    }
    return 0
  }
  reset(): void {
    this.armed = true
  }
}

/** Rotates the XZ components of (x, z) about +Y by `yaw` (three.js sense). */
export function rotateXZ(x: number, z: number, yaw: number, out: { x: number; z: number }): { x: number; z: number } {
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  out.x = x * c + z * s
  out.z = -x * s + z * c
  return out
}

/**
 * Where the rig origin (XZ) must sit so that a head at reference-space
 * (headLocalX, headLocalZ) lands exactly over the avatar root at (rootX, rootZ)
 * when the rig is rotated by `rigYaw`. Because the avatar root is DEFINED as
 * "under the head", changing `rigYaw` and then recomputing this keeps the head
 * fixed in the world: a snap/smooth turn pivots around the user's head, not
 * around the rig origin (which would swing a user standing off-centre).
 */
export function rigOriginFor(
  rootX: number,
  rootZ: number,
  headLocalX: number,
  headLocalZ: number,
  rigYaw: number,
  out: { x: number; z: number },
): { x: number; z: number } {
  rotateXZ(headLocalX, headLocalZ, rigYaw, out)
  out.x = rootX - out.x
  out.z = rootZ - out.z
  return out
}

/** Heading (MSG_STATE `ry` convention) of a forward vector given as its XZ parts. Falls back to `prev` when it is vertical. */
export function headingFromForward(fx: number, fz: number, prev: number): number {
  if (fx * fx + fz * fz < 1e-6) return prev
  return Math.atan2(fx, fz)
}

/**
 * Body heading follows the head with a dead band: the body stays put for small
 * head turns (a real person's torso does too) and is dragged only once the head
 * is further than `band` off, then eased. Pure so it can be tested.
 */
export function followHeading(body: number, head: number, band: number, rate: number, delta: number): number {
  const d = wrapAngle(head - body)
  const excess = Math.abs(d) - band
  if (excess <= 0) return body
  const k = 1 - Math.exp(-rate * delta)
  return wrapAngle(body + Math.sign(d) * excess * k)
}

export function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a))
}

const _q = new THREE.Quaternion()
const _qy = new THREE.Quaternion()
const _qPi = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI)
const _v = new THREE.Vector3()

export type PoseOut = { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number }

/**
 * World-space point → avatar-root frame (see file header), for the wire.
 * Orientation: the avatar faces +Z while a headset/controller looks down −Z, so
 * the world quaternion is post-multiplied by a half turn about Y; a user looking
 * straight along the avatar's heading therefore sends the identity quaternion.
 */
export function worldToAvatar(
  wx: number, wy: number, wz: number, wq: THREE.Quaternion,
  rootX: number, rootY: number, rootZ: number, ry: number, out: PoseOut,
): PoseOut {
  _v.set(wx - rootX, wy - rootY, wz - rootZ)
  const c = Math.cos(-ry)
  const s = Math.sin(-ry)
  out.x = _v.x * c + _v.z * s
  out.y = _v.y
  out.z = -_v.x * s + _v.z * c
  _qy.setFromAxisAngle(Y_AXIS, -ry)
  _q.copy(_qy).multiply(wq).multiply(_qPi)
  out.qx = _q.x
  out.qy = _q.y
  out.qz = _q.z
  out.qw = _q.w
  return out
}
const Y_AXIS = new THREE.Vector3(0, 1, 0)
