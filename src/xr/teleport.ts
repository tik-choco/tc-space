// Teleport aiming: a ballistic arc from a controller down to the ground, kept
// pure (the ground query is injected) so it is testable and reuses the same
// box tops the character controller stands on (boxGround.ts).
import * as THREE from 'three'

export const ARC_SPEED = 7
export const ARC_GRAVITY = 9.8
export const ARC_STEP = 0.04
export const ARC_MAX_TIME = 2
/** Farthest hop, metres on the ground plane — keeps a hop a "step", not a jump across the map. */
export const TELEPORT_MAX_RANGE = 10

/**
 * Highest standable surface at (x, z) that is not above `fromY`: a roof a
 * metre over the arc must not catch it from below. Null = nothing there.
 */
export type GroundAt = (x: number, z: number, fromY: number) => number | null

export type TeleportHit = { x: number; y: number; z: number }

/**
 * Walks the arc from `origin` along `dir` and returns where it first meets
 * ground, or `hit:false` (arc ended in the air / too far). `points`
 * (optional, preallocated xyz triples) receives the sampled arc for drawing;
 * `count` is how many points were produced.
 */
export function aimTeleport(
  origin: THREE.Vector3,
  dir: THREE.Vector3,
  groundAt: GroundAt,
  out: TeleportHit,
  points?: Float32Array,
): { hit: boolean; count: number } {
  let count = 0
  let px = origin.x
  let py = origin.y
  let pz = origin.z
  const put = (x: number, y: number, z: number): void => {
    if (points && (count + 1) * 3 <= points.length) {
      points[count * 3] = x
      points[count * 3 + 1] = y
      points[count * 3 + 2] = z
    }
    count++
  }
  put(px, py, pz)
  for (let t = ARC_STEP; t <= ARC_MAX_TIME + 1e-9; t += ARC_STEP) {
    const nx = origin.x + dir.x * ARC_SPEED * t
    const ny = origin.y + dir.y * ARC_SPEED * t - 0.5 * ARC_GRAVITY * t * t
    const nz = origin.z + dir.z * ARC_SPEED * t
    const g = groundAt(nx, nz, py + 0.05)
    if (g !== null && ny <= g) {
      // Interpolate back onto the surface so the marker sits ON it.
      const span = py - ny
      const k = span > 1e-6 ? Math.min(1, Math.max(0, (py - g) / span)) : 1
      out.x = px + (nx - px) * k
      out.z = pz + (nz - pz) * k
      out.y = g
      put(out.x, out.y, out.z)
      const range = Math.hypot(out.x - origin.x, out.z - origin.z)
      return { hit: range <= TELEPORT_MAX_RANGE, count }
    }
    put(nx, ny, nz)
    px = nx
    py = ny
    pz = nz
  }
  return { hit: false, count }
}
