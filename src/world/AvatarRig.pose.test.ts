// A VR peer's pose on a real, loader-parsed VRM: 0.x and 1.0 skeletons differ
// by a half turn, which is exactly what hand-written bone stand-ins would miss.
import * as THREE from 'three'
import { beforeEach, expect, it, vi } from 'vitest'
import { glb } from '../avatar/testVrm'
import type { XrPoint, XrPose } from '../net/protocol'
import { RemotePoseTracker } from '../xr/remotePose'
import { AvatarRig } from './AvatarRig'
import { loadVrmFromBytes } from './vrmLoader'

vi.mock('./bakedClips', () => ({ loadBakedSourceClips: () => new Promise(() => {}), retargetBakedClip: () => null }))

/** A bare T-pose skeleton, 1.6 m tall, as a VRM of either version. `l` is the side the left arm is on. */
function skeleton(version: '0' | '1'): Uint8Array {
  const l = version === '1' ? 1 : -1
  const bones: Array<[string, string | null, number, number, number]> = [
    ['hips', null, 0, 0.9, 0], ['spine', 'hips', 0, 0.1, 0], ['chest', 'spine', 0, 0.15, 0],
    ['neck', 'chest', 0, 0.25, 0], ['head', 'neck', 0, 0.1, 0],
  ]
  for (const [side, s] of [['left', l], ['right', -l]] as const) {
    bones.push(
      [`${side}UpperArm`, 'chest', 0.15 * s, 0.2, 0], [`${side}LowerArm`, `${side}UpperArm`, 0.27 * s, 0, 0],
      [`${side}Hand`, `${side}LowerArm`, 0.25 * s, 0, 0], [`${side}UpperLeg`, 'hips', 0.1 * s, 0, 0],
      [`${side}LowerLeg`, `${side}UpperLeg`, 0, -0.42, 0], [`${side}Foot`, `${side}LowerLeg`, 0, -0.42, 0],
    )
  }
  const index = (name: string) => bones.findIndex((b) => b[0] === name)
  const nodes = bones.map(([name, , x, y, z]) => {
    const children = bones.flatMap((b, i) => (b[1] === name ? [i] : []))
    return { name, translation: [x, y, z], ...(children.length ? { children } : {}) }
  })
  const extensions = version === '1'
    ? { VRMC_vrm: {
        specVersion: '1.0',
        meta: { name: 'test', authors: ['test'], licenseUrl: 'https://vrm.dev/licenses/1.0/' },
        humanoid: { humanBones: Object.fromEntries(bones.map(([name]) => [name, { node: index(name) }])) },
      } }
    : { VRM: { specVersion: '0.0', meta: {}, humanoid: { humanBones: bones.map(([bone]) => ({ bone, node: index(bone) })) } } }
  return glb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes, extensionsUsed: Object.keys(extensions), extensions })
}

const point = (x: number, y: number, z: number): XrPoint => ({ x, y, z, qx: 0, qy: 0, qz: 0, qw: 1 })
const out = { head: new THREE.Vector3(), left: new THREE.Vector3(), right: new THREE.Vector3() }

let now = 0
beforeEach(() => { now = 0 })

async function posedRig(version: '0' | '1') {
  const parent = new THREE.Group()
  parent.position.set(3, 0, -2)
  const rig = new AvatarRig('#5b73c9')
  rig.root.rotation.y = 0.8
  parent.add(rig.root)
  const vrm = await loadVrmFromBytes(skeleton(version))
  rig.setVrm(vrm)
  const tracker = new RemotePoseTracker()
  rig.setImmersivePose(tracker)
  const run = (pose: XrPose | null, seconds = 2) => {
    for (let t = 0; t < seconds; t += 1 / 60) {
      now += 1000 / 60
      if (pose) tracker.receive(pose, now)
      tracker.update(1 / 60, now)
      rig.update(1 / 60)
    }
    parent.updateMatrixWorld(true)
    rig.getRenderedPoints(out)
    return { left: rig.root.worldToLocal(out.left.clone()), right: rig.root.worldToLocal(out.right.clone()) }
  }
  const scale = (rig.getHeight() - 0.1) / 1.6
  return { vrm, run, scale }
}

it.each(['0', '1'] as const)('puts both hands of a VRM %s where the VR user holds them', async (version) => {
  const { run, scale } = await posedRig(version)
  // Avatar frame: facing +Z, so the left hand is at +X.
  const hands = run({ active: true, head: point(0, 1.6, 0), left: point(0.35, 1.5, 0.3), right: point(-0.25, 1.1, 0.35) })
  expect(hands.left.distanceTo(new THREE.Vector3(0.35, 1.5, 0.3).multiplyScalar(scale))).toBeLessThan(0.02)
  expect(hands.right.distanceTo(new THREE.Vector3(-0.25, 1.1, 0.35).multiplyScalar(scale))).toBeLessThan(0.02)
})

it.each(['0', '1'] as const)('turns the head of a VRM %s the way the VR user looks', async (version) => {
  const { vrm, run } = await posedRig(version)
  const look = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, 0.7, 0, 'YXZ'))
  const head = { ...point(0, 1.6, 0), qx: look.x, qy: look.y, qz: look.z, qw: look.w }
  run({ active: true, head, left: null, right: null })
  // Where the face points: the model's rest forward is +Z for 1.0 and -Z for 0.x, before rotateVRM0.
  const forward = new THREE.Vector3(0, 0, version === '1' ? 1 : -1)
    .applyQuaternion(vrm.humanoid.getRawBoneNode('head')!.getWorldQuaternion(new THREE.Quaternion()))
  const wanted = new THREE.Vector3(0, 0, 1).applyQuaternion(look).applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.8)
  expect(forward.angleTo(wanted)).toBeLessThan(0.03)
})

it.each(['0', '1'] as const)('lets the arms of a VRM %s back down when the pose stops arriving', async (version) => {
  const { run } = await posedRig(version)
  const before = run(null)
  run({ active: true, head: point(0, 1.6, 0), left: point(0.3, 1.9, 0.1), right: point(-0.3, 1.9, 0.1) })
  const after = run(null, 4)
  expect(after.left.distanceTo(before.left)).toBeLessThan(0.05)
  expect(after.right.distanceTo(before.right)).toBeLessThan(0.05)
})
