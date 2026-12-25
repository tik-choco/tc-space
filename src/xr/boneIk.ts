// Analytic two-bone IK (shoulder → elbow → wrist) for an avatar's arm, solved in
// WORLD space and applied as a world-space rotation delta on each bone.
//
// Why world space: a VRM 0.x scene is spun half a turn about Y relative to a
// 1.0 one (VRMUtils.rotateVRM0) so the normalized bones' local axes differ
// between versions — gazeMath has to conjugate for that. Working with world
// positions and `parent⁻¹ · delta · world` never mentions a local axis, so the
// same code is right for both. (Verified on loader-parsed
// 0.x and 1.0 skeletons in world/AvatarRig.pose.test.ts.)
import * as THREE from 'three'

const _s = new THREE.Vector3()
const _e = new THREE.Vector3()
const _h = new THREE.Vector3()
const _t = new THREE.Vector3()
const _dir = new THREE.Vector3()
const _pole = new THREE.Vector3()
const _a = new THREE.Vector3()
const _b = new THREE.Vector3()
const _newE = new THREE.Vector3()
const _dq = new THREE.Quaternion()
const _pq = new THREE.Quaternion()
const _wq = new THREE.Quaternion()
const _keepUpper = new THREE.Quaternion()
const _keepLower = new THREE.Quaternion()

/** Rotates `bone` by a world-space delta, keeping its parent chain untouched. */
function applyWorldDelta(bone: THREE.Object3D, dq: THREE.Quaternion): void {
  bone.parent!.getWorldQuaternion(_pq)
  _wq.copy(_pq).multiply(bone.quaternion) // current world orientation
  _wq.premultiply(dq)
  bone.quaternion.copy(_pq.invert()).multiply(_wq)
  bone.updateMatrixWorld(true)
}

/**
 * Bends `upper`/`lower` so `hand` (a child of `lower`) reaches `target` (world).
 * An unreachable target is clamped to just inside full extension (and just
 * outside full fold), so the arm points at it without hyper-extending or
 * flipping. `poleHint` (world direction) picks which way the elbow bends.
 * `weight` 0..1 blends the solved local rotations toward the pre-solve ones.
 * Returns false (bones untouched) for a degenerate chain or non-finite input.
 */
export function applyTwoBoneIk(
  upper: THREE.Object3D,
  lower: THREE.Object3D,
  hand: THREE.Object3D,
  target: THREE.Vector3,
  poleHint: THREE.Vector3,
  weight = 1,
): boolean {
  if (!(weight > 0)) return false
  if (!Number.isFinite(target.x + target.y + target.z + poleHint.x + poleHint.y + poleHint.z)) return false
  upper.updateWorldMatrix(true, true)
  upper.getWorldPosition(_s)
  lower.getWorldPosition(_e)
  hand.getWorldPosition(_h)
  const l1 = _s.distanceTo(_e)
  const l2 = _e.distanceTo(_h)
  if (l1 < 1e-4 || l2 < 1e-4) return false
  _t.copy(target).sub(_s)
  const d = _t.length()
  if (d < 1e-5) return false
  _dir.copy(_t).multiplyScalar(1 / d)
  const dc = Math.min((l1 + l2) * 0.995, Math.max(Math.abs(l1 - l2) + 1e-3, d))

  // Elbow bends toward the hint's component perpendicular to the shoulder→target line.
  _pole.copy(poleHint).addScaledVector(_dir, -poleHint.dot(_dir))
  if (_pole.lengthSq() < 1e-8) {
    // Hint parallel to the reach: keep whichever side the current pose bends to.
    _pole.copy(_e).sub(_s)
    _pole.addScaledVector(_dir, -_pole.dot(_dir))
    if (_pole.lengthSq() < 1e-8) _pole.set(0, -1, 0).addScaledVector(_dir, _dir.y)
  }
  _pole.normalize()
  const a = (l1 * l1 - l2 * l2 + dc * dc) / (2 * dc)
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a))
  _newE.copy(_s).addScaledVector(_dir, a).addScaledVector(_pole, h)

  _keepUpper.copy(upper.quaternion)
  _keepLower.copy(lower.quaternion)

  _a.copy(_e).sub(_s).normalize()
  _b.copy(_newE).sub(_s).normalize()
  applyWorldDelta(upper, _dq.setFromUnitVectors(_a, _b))

  lower.getWorldPosition(_e)
  hand.getWorldPosition(_h)
  _a.copy(_h).sub(_e).normalize()
  _t.copy(_s).addScaledVector(_dir, dc) // clamped reach point
  _b.copy(_t).sub(_e).normalize()
  applyWorldDelta(lower, _dq.setFromUnitVectors(_a, _b))

  if (weight < 1) {
    // slerp(a, b, t) mutates a: blend the saved pre-solve rotation toward the solved one.
    upper.quaternion.copy(_keepUpper.slerp(upper.quaternion, weight))
    lower.quaternion.copy(_keepLower.slerp(lower.quaternion, weight))
    upper.updateMatrixWorld(true)
  }
  return true
}
