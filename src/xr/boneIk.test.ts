import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { applyTwoBoneIk } from './boneIk'

const L1 = 0.3
const L2 = 0.28

/** shoulder(1.4 m up) → elbow → wrist along +X, under a "scene" optionally spun like a VRM 0.x one. */
function arm(sceneYaw = 0) {
  const scene = new THREE.Group()
  scene.rotation.y = sceneYaw
  const upper = new THREE.Object3D()
  upper.position.set(0, 1.4, 0)
  const lower = new THREE.Object3D()
  lower.position.set(L1, 0, 0)
  const hand = new THREE.Object3D()
  hand.position.set(L2, 0, 0)
  scene.add(upper)
  upper.add(lower)
  lower.add(hand)
  scene.updateMatrixWorld(true)
  return { scene, upper, lower, hand }
}

const world = (o: THREE.Object3D) => o.getWorldPosition(new THREE.Vector3())
const DOWN = new THREE.Vector3(0, -1, 0)

describe('applyTwoBoneIk', () => {
  for (const [label, yaw] of [['VRM 1.0 (scene identity)', 0], ['VRM 0.x (scene spun a half turn)', Math.PI]] as const) {
    it(`puts the hand on a reachable target within 1 cm — ${label}`, () => {
      const { upper, lower, hand } = arm(yaw)
      const targets = [
        new THREE.Vector3(0.25, 1.2, 0.3),
        new THREE.Vector3(-0.1, 1.3, 0.4),
        new THREE.Vector3(0.0, 1.0, -0.2),
        new THREE.Vector3(0.45, 1.5, 0.1),
      ]
      for (const target of targets) {
        expect(applyTwoBoneIk(upper, lower, hand, target, DOWN)).toBe(true)
        expect(world(hand).distanceTo(target)).toBeLessThan(0.01)
        // Bone lengths are preserved (pure rotations).
        expect(world(lower).distanceTo(world(upper))).toBeCloseTo(L1, 6)
        expect(world(hand).distanceTo(world(lower))).toBeCloseTo(L2, 6)
      }
    })
  }

  it('clamps an unreachable target to just inside full extension, pointing at it, without NaN', () => {
    const { upper, lower, hand } = arm()
    const target = new THREE.Vector3(3, 1.4, 0)
    expect(applyTwoBoneIk(upper, lower, hand, target, DOWN)).toBe(true)
    const h = world(hand)
    expect(Number.isFinite(h.x + h.y + h.z)).toBe(true)
    expect(h.x).toBeCloseTo((L1 + L2) * 0.995, 3)
    expect(h.y).toBeCloseTo(1.4, 3)
    expect(h.z).toBeCloseTo(0, 3)
  })

  it('handles a target on top of the shoulder (fully folded) and a hint parallel to the reach', () => {
    const { upper, lower, hand } = arm()
    expect(applyTwoBoneIk(upper, lower, hand, new THREE.Vector3(0.01, 1.4, 0), DOWN)).toBe(true)
    const h = world(hand)
    expect(Number.isFinite(h.x + h.y + h.z)).toBe(true)
    // |l1-l2| = 0.02: it cannot fold tighter than that.
    expect(h.distanceTo(world(upper))).toBeGreaterThan(0.015)
    expect(applyTwoBoneIk(upper, lower, hand, new THREE.Vector3(0, 0.6, 0), DOWN)).toBe(true) // reach straight down, hint straight down
    expect(Number.isFinite(world(hand).y)).toBe(true)
  })

  it('bends the elbow toward the pole hint', () => {
    const a = arm()
    applyTwoBoneIk(a.upper, a.lower, a.hand, new THREE.Vector3(0.3, 1.3, 0.2), new THREE.Vector3(0, -1, 0))
    const down = world(a.lower).y
    const b = arm()
    applyTwoBoneIk(b.upper, b.lower, b.hand, new THREE.Vector3(0.3, 1.3, 0.2), new THREE.Vector3(0, 1, 0))
    const up = world(b.lower).y
    expect(down).toBeLessThan(up)
  })

  it('rejects non-finite input and zero weight, leaving the bones untouched', () => {
    const { upper, lower, hand } = arm()
    const before = upper.quaternion.clone()
    expect(applyTwoBoneIk(upper, lower, hand, new THREE.Vector3(NaN, 1, 0), DOWN)).toBe(false)
    expect(applyTwoBoneIk(upper, lower, hand, new THREE.Vector3(0.2, 1.2, 0), new THREE.Vector3(0, Infinity, 0))).toBe(false)
    expect(applyTwoBoneIk(upper, lower, hand, new THREE.Vector3(0.2, 1.2, 0), DOWN, 0)).toBe(false)
    expect(upper.quaternion.equals(before)).toBe(true)
  })

  it('weight blends between the animated pose and the solved one', () => {
    const full = arm()
    const half = arm()
    const target = new THREE.Vector3(0.1, 1.0, 0.3)
    applyTwoBoneIk(full.upper, full.lower, full.hand, target, DOWN, 1)
    applyTwoBoneIk(half.upper, half.lower, half.hand, target, DOWN, 0.5)
    half.scene.updateMatrixWorld(true)
    const rest = new THREE.Vector3(L1 + L2, 1.4, 0)
    const dFull = world(full.hand).distanceTo(target)
    const dHalf = world(half.hand).distanceTo(target)
    expect(dFull).toBeLessThan(0.01)
    expect(dHalf).toBeGreaterThan(dFull)
    expect(dHalf).toBeLessThan(rest.distanceTo(target))
  })

  it('an arm it solved can be reset to the rest pose by identity quaternions (no stuck bones)', () => {
    const { scene, upper, lower, hand } = arm()
    applyTwoBoneIk(upper, lower, hand, new THREE.Vector3(0.1, 1.0, 0.3), DOWN)
    upper.quaternion.identity()
    lower.quaternion.identity()
    scene.updateMatrixWorld(true)
    expect(world(hand).distanceTo(new THREE.Vector3(L1 + L2, 1.4, 0))).toBeLessThan(1e-9)
  })
})
