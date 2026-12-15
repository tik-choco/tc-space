// Receiver side of MSG_POSE: turns the sparse, jittery ~15 Hz stream into a
// smooth per-frame pose with a fade weight, and times it out if the sender
// vanishes (the explicit end marker can be lost on an unreliable channel).
import * as THREE from 'three'
import type { XrPoint, XrPose } from '../net/protocol'

/** A pose older than this is treated as ended (sender left VR / dropped). */
export const POSE_TIMEOUT_MS = 1500
/** Exponential follow rate for the smoothed pose (1/s): ~66 ms, hides the 15 Hz stepping. */
const FOLLOW = 15
/** Fade rate of a point's weight (1/s): full in/out in roughly a quarter second. */
const FADE = 8
/** A target further than this from the smoothed value is a teleport, not motion: snap. */
const SNAP_DISTANCE = 1.2

export class SmoothedPoint {
  readonly pos = new THREE.Vector3()
  readonly quat = new THREE.Quaternion()
  private readonly tPos = new THREE.Vector3()
  private readonly tQuat = new THREE.Quaternion()
  private hasTarget = false
  private seeded = false
  /** 0..1: how much of this point's pose to apply (fades in/out; 0 = use plain animation). */
  weight = 0

  setTarget(p: XrPoint | null): void {
    if (!p) {
      this.hasTarget = false
      return
    }
    this.tPos.set(p.x, p.y, p.z)
    this.tQuat.set(p.qx, p.qy, p.qz, p.qw)
    this.hasTarget = true
    if (!this.seeded || this.weight < 0.01 || this.pos.distanceTo(this.tPos) > SNAP_DISTANCE) {
      this.pos.copy(this.tPos)
      this.quat.copy(this.tQuat)
      this.seeded = true
    }
  }

  clearTarget(): void {
    this.hasTarget = false
  }

  update(delta: number): void {
    const dw = 1 - Math.exp(-FADE * delta)
    this.weight += ((this.hasTarget ? 1 : 0) - this.weight) * dw
    if (this.weight < 0.005 && !this.hasTarget) this.weight = 0
    if (this.hasTarget) {
      const k = 1 - Math.exp(-FOLLOW * delta)
      this.pos.lerp(this.tPos, k)
      this.quat.slerp(this.tQuat, k)
    }
  }
}

export class RemotePoseTracker {
  readonly head = new SmoothedPoint()
  readonly left = new SmoothedPoint()
  readonly right = new SmoothedPoint()
  private lastAt = -Infinity
  private live = false
  /** Raw last frame, for the debug hook. */
  last: XrPose | null = null

  /** Feed a decoded frame (`active:false` = the sender left VR). */
  receive(pose: XrPose, nowMs: number): void {
    if (!pose.active) {
      this.end()
      return
    }
    this.live = true
    this.lastAt = nowMs
    this.last = pose
    this.head.setTarget(pose.head)
    this.left.setTarget(pose.left)
    this.right.setTarget(pose.right)
  }

  end(): void {
    this.live = false
    this.last = null
    this.head.clearTarget()
    this.left.clearTarget()
    this.right.clearTarget()
  }

  /** True while frames are arriving (not ended, not timed out). */
  isLive(nowMs: number): boolean {
    return this.live && nowMs - this.lastAt <= POSE_TIMEOUT_MS
  }

  /** Any point still contributing (live or fading out) — the owner skips all pose work when false. */
  get engaged(): boolean {
    return this.live || this.head.weight > 0 || this.left.weight > 0 || this.right.weight > 0
  }

  update(delta: number, nowMs: number): void {
    if (this.live && nowMs - this.lastAt > POSE_TIMEOUT_MS) this.end()
    this.head.update(delta)
    this.left.update(delta)
    this.right.update(delta)
  }
}
