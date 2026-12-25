import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { boxTopsAt, type WalkableBox } from '../world/boxGround'
import { aimTeleport, TELEPORT_MAX_RANGE, type GroundAt } from './teleport'

/** The same rule World.createXrHost uses: floor at y=0 plus box tops not above the arc. */
function groundOver(boxes: WalkableBox[]): GroundAt {
  return (x, z, fromY) => {
    if (fromY < 0) return null
    let best = 0
    for (const top of boxTopsAt(x, z, boxes)) if (top <= fromY && top > best) best = top
    return best
  }
}

/** y is the box BASE (see boxGround.topOf): top = y + sy * scaleY. */
const box = (over: Partial<WalkableBox> = {}): WalkableBox => ({
  x: 0, y: 0, z: -4, rotationY: 0, scaleX: 1, scaleY: 1, scaleZ: 1, sx: 2, sy: 1, sz: 2, ...over,
})

describe('aimTeleport', () => {
  const out = { x: 0, y: 0, z: 0 }
  const aim = (pitch: number) => new THREE.Vector3(0, Math.sin(pitch), -Math.cos(pitch)).normalize()

  it('lands on the floor ahead of a controller aimed slightly up', () => {
    const pts = new Float32Array(3 * 64)
    const r = aimTeleport(new THREE.Vector3(0, 1.2, 0), aim(0.2), groundOver([]), out, pts)
    expect(r.hit).toBe(true)
    expect(out.y).toBe(0)
    expect(out.z).toBeLessThan(-1)
    expect(Math.hypot(out.x, out.z)).toBeLessThanOrEqual(TELEPORT_MAX_RANGE)
    expect(r.count).toBeGreaterThan(2)
    // The last drawn point is the landing spot.
    expect(pts[(r.count - 1) * 3 + 1]).toBeCloseTo(0, 6)
  })

  it('lands ON a box top (1 m up, spanning z -5..-3) instead of the floor — the ground the character controller stands on', () => {
    const r = aimTeleport(new THREE.Vector3(0, 1.6, -1.5), aim(0.1), groundOver([box()]), out)
    expect(r.hit).toBe(true)
    expect(out.y).toBe(1)
    expect(out.z).toBeLessThan(-3)
    expect(out.z).toBeGreaterThan(-5)
  })

  it('a roof above the arc does not catch it from below', () => {
    const roof = box({ y: 3, z: -2, sy: 0.2, sx: 6, sz: 6 }) // top 3.2 m: above the controller
    const r = aimTeleport(new THREE.Vector3(0, 1.2, 0), aim(0.1), groundOver([roof]), out)
    expect(r.hit).toBe(true)
    expect(out.y).toBe(0)
  })

  it('reports no hit when there is no ground to land on', () => {
    const r = aimTeleport(new THREE.Vector3(0, 1.2, 0), aim(0.1), () => null, out)
    expect(r.hit).toBe(false)
    expect(r.count).toBeGreaterThan(10)
  })

  it('never writes past the points buffer', () => {
    const pts = new Float32Array(3 * 5)
    const r = aimTeleport(new THREE.Vector3(0, 1.2, 0), aim(0.2), groundOver([]), out, pts)
    expect(r.count).toBeGreaterThan(5) // count keeps counting, writes stop at capacity
    expect(Array.from(pts).every(Number.isFinite)).toBe(true)
  })
})
