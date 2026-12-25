import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  applyDeadzone,
  EdgeButton,
  followHeading,
  headingFromForward,
  rigOriginFor,
  rotateXZ,
  SnapTurner,
  worldToAvatar,
  wrapAngle,
} from './xrMath'

describe('applyDeadzone', () => {
  it('zeroes drift inside the dead zone and ramps from 0 at its rim to 1 at full deflection', () => {
    const o = { x: 9, y: 9 }
    expect(applyDeadzone(0.1, 0.05, 0.18, o)).toEqual({ x: 0, y: 0 })
    const just = applyDeadzone(0.19, 0, 0.18, { x: 0, y: 0 })
    expect(just.x).toBeGreaterThan(0)
    expect(just.x).toBeLessThan(0.02)
    const full = applyDeadzone(0, -1, 0.18, { x: 0, y: 0 })
    expect(full.y).toBeCloseTo(-1, 9)
  })

  it('keeps direction, clamps overshoot, survives NaN', () => {
    const o = applyDeadzone(3, 4, 0.2, { x: 0, y: 0 })
    expect(Math.hypot(o.x, o.y)).toBeCloseTo(1, 9)
    expect(o.x / o.y).toBeCloseTo(3 / 4, 9)
    expect(applyDeadzone(NaN, 1, 0.2, { x: 1, y: 1 })).toEqual({ x: 0, y: 0 })
  })
})

describe('EdgeButton', () => {
  it('fires once per press, not while held, and again after release', () => {
    const b = new EdgeButton()
    expect([false, true, true, true, false, true].map((d) => b.pressed(d))).toEqual([false, true, false, false, false, true])
  })
  it('reset() makes a held button count as a fresh press', () => {
    const b = new EdgeButton()
    b.pressed(true)
    b.reset()
    expect(b.pressed(true)).toBe(true)
  })
})

describe('SnapTurner', () => {
  const step = (30 * Math.PI) / 180
  it('turns one step per deflection, right = clockwise (negative yaw), left = positive', () => {
    const t = new SnapTurner()
    expect(t.step(1)).toBeCloseTo(-step, 9)
    expect(t.step(1)).toBe(0) // held: no repeat
    expect(t.step(0.9)).toBe(0)
    expect(t.step(0)).toBe(0) // re-armed
    expect(t.step(-1)).toBeCloseTo(step, 9)
  })
  it('needs the stick to relax below the re-arm level (hysteresis) and ignores weak pushes', () => {
    const t = new SnapTurner()
    expect(t.step(0.5)).toBe(0) // below the enter threshold
    expect(t.step(1)).not.toBe(0)
    expect(t.step(0.5)).toBe(0) // still above rearm: not armed
    expect(t.step(0.75)).toBe(0)
    expect(t.step(0.2)).toBe(0) // rearm
    expect(t.step(0.75)).not.toBe(0)
  })
  it('reset() re-arms', () => {
    const t = new SnapTurner()
    t.step(1)
    t.reset()
    expect(t.step(1)).not.toBe(0)
  })
})

describe('turning pivots around the head, not the rig origin', () => {
  // Head stands 1 m off the rig origin; the avatar root is under the head.
  const head = { x: 1, z: 0 }
  const root = { x: 5, z: 7 }
  const headWorld = (origin: { x: number; z: number }, yaw: number) => {
    const r = rotateXZ(head.x, head.z, yaw, { x: 0, z: 0 })
    return { x: origin.x + r.x, z: origin.z + r.z }
  }

  it('the head stays on the root through any yaw change', () => {
    for (const yaw of [0, Math.PI / 6, -Math.PI / 6, 2.2, -3]) {
      const origin = rigOriginFor(root.x, root.z, head.x, head.z, yaw, { x: 0, z: 0 })
      const w = headWorld(origin, yaw)
      expect(w.x).toBeCloseTo(root.x, 9)
      expect(w.z).toBeCloseTo(root.z, 9)
    }
  })

  it('a snap turn moves the rig origin on a circle around the head (rotating about the origin would swing the user)', () => {
    const before = rigOriginFor(root.x, root.z, head.x, head.z, 0, { x: 0, z: 0 })
    const yaw = (30 * Math.PI) / 180
    const after = rigOriginFor(root.x, root.z, head.x, head.z, yaw, { x: 0, z: 0 })
    // Same distance to the head (the origin orbits it)...
    expect(Math.hypot(after.x - root.x, after.z - root.z)).toBeCloseTo(Math.hypot(before.x - root.x, before.z - root.z), 9)
    // ...and it is not where a naive "rotate the rig about its own origin" would leave it.
    expect(Math.hypot(after.x - before.x, after.z - before.z)).toBeGreaterThan(0.1)
  })
})

describe('headings', () => {
  it('headingFromForward matches the avatar convention (forward = (sin h, cos h))', () => {
    expect(headingFromForward(0, 1, 0)).toBeCloseTo(0, 9)
    expect(headingFromForward(1, 0, 0)).toBeCloseTo(Math.PI / 2, 9)
    expect(headingFromForward(0, 0, 1.25)).toBe(1.25) // looking straight up/down keeps the old heading
  })

  it('followHeading leaves the body alone inside the dead band and eases past it', () => {
    expect(followHeading(0, 0.5, 0.9, 5, 0.016)).toBe(0)
    const moved = followHeading(0, 2, 0.9, 5, 0.1)
    expect(moved).toBeGreaterThan(0)
    expect(moved).toBeLessThan(2 - 0.9) // never overshoots the band edge
    // wraps through ±π
    const w = followHeading(3, -3, 0.5, 50, 1)
    expect(Math.abs(wrapAngle(w - 3))).toBeLessThan(0.5)
  })
})

describe('worldToAvatar', () => {
  it('a user looking along the avatar heading sends the identity quaternion, at the right offset', () => {
    // Avatar at (2,0,3) facing heading ry=0.7. Camera looks along heading => camera yaw = ry + π.
    const ry = 0.7
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), ry + Math.PI)
    const out = worldToAvatar(2, 1.6, 3, q, 2, 0, 3, ry, { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 })
    expect(out.x).toBeCloseTo(0, 9)
    expect(out.y).toBeCloseTo(1.6, 9)
    expect(out.z).toBeCloseTo(0, 9)
    expect(Math.abs(out.qw)).toBeCloseTo(1, 6)
    expect(out.qx).toBeCloseTo(0, 6)
    expect(out.qy).toBeCloseTo(0, 6)
  })

  it('a point 0.5 m in front of the avatar (along its heading) is +Z in the avatar frame', () => {
    const ry = 1.1
    const out = worldToAvatar(
      Math.sin(ry) * 0.5, 1, Math.cos(ry) * 0.5, new THREE.Quaternion(),
      0, 0, 0, ry, { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 },
    )
    expect(out.x).toBeCloseTo(0, 9)
    expect(out.z).toBeCloseTo(0.5, 9)
  })
})
