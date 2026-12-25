// Visual + animation wrapper for one player (local or remote). Holds either a
// loaded VRM (animated via an AnimationMixer: procedural clips, with baked
// first-party walk/run swapped in once fetched) or the primitive fallback
// avatar (animated directly in update(), no bones needed).
import * as THREE from 'three'
import type { VRM } from '@pixiv/three-vrm'
import type { AnimState } from '../shared/types'
import { loadBakedSourceClips, retargetBakedClip } from './bakedClips'
import { MOUTH_CANDIDATES } from './npcPresence'
import { gazeQuaternion } from './gazeMath'
import { buildProceduralClips } from './proceduralClips'
import { createPrimitiveAvatar, PRIMITIVE_AVATAR_HEIGHT, type PrimitiveAvatar } from './primitiveAvatar'
import { disposeVrm } from './vrmLoader'
import { applyTwoBoneIk } from '../xr/boneIk'
import type { RemotePoseTracker } from '../xr/remotePose'

/**
 * A VR user's standing eye height assumed by the wire format. MSG_POSE carries
 * the user's REAL metres, so the receiver scales the whole pose uniformly
 * (about the feet) by avatarEye / this: a short avatar gets proportionally
 * short arms, and a hand lands where it would on a user of the avatar's size.
 */
const REFERENCE_EYE_HEIGHT = 1.6
const _poseV = new THREE.Vector3()
const _poseHint = new THREE.Vector3()
const _poseQ = new THREE.Quaternion()
const _poseChain = new THREE.Quaternion()
const _poseWant = new THREE.Quaternion()
const _poseRootQ = new THREE.Quaternion()

/** Scratch object reused every frame by applyGaze() — this runs in the render loop, so no per-frame allocations. */
const _gazeQuat = new THREE.Quaternion()

/** Per-anim motion parameters for the boneless primitive avatar. */
const PRIMITIVE_MOTION: Record<AnimState, { baseY: number; amp: number; freq: number; lean: number }> = {
  idle: { baseY: 0, amp: 0.012, freq: 2.2, lean: 0 },
  walk: { baseY: 0.005, amp: 0.028, freq: 9, lean: 0.07 },
  run: { baseY: 0.01, amp: 0.045, freq: 13, lean: 0.15 },
  jump: { baseY: 0.06, amp: 0.01, freq: 3, lean: -0.06 },
  fall: { baseY: 0, amp: 0.015, freq: 5, lean: -0.12 },
  // Same -0.22m drop as CROUCH_HIPS_DROP in proceduralClips.ts, so the
  // capsule and a loaded VRM crouch to a visually consistent height. amp/freq
  // are a slow, small breathing bob (still) vs. a shorter, slower gait bob
  // (walking) — the capsule has no knees to bend, so baseY does all the work.
  crouch: { baseY: -0.22, amp: 0.01, freq: 2, lean: 0.08 },
  crouchWalk: { baseY: -0.22, amp: 0.02, freq: 5, lean: 0.09 },
}

export class AvatarRig {
  /** Container the owner positions/rotates. Avatar visuals live under it. */
  readonly root: THREE.Group

  private vrm: VRM | null = null
  private mixer: THREE.AnimationMixer | null = null
  private actions: Partial<Record<AnimState, THREE.AnimationAction>> = {}
  private currentAction: THREE.AnimationAction | null = null
  private primitive: PrimitiveAvatar | null = null
  private anim: AnimState = 'idle'
  private animTime = 0
  private color: string
  private height = PRIMITIVE_AVATAR_HEIGHT
  private firstPerson = false
  private disposed = false
  /** Resolved mouth expression name (see MOUTH_CANDIDATES), or null when the loaded VRM/primitive has none — set in setVrm(). */
  private mouthExpressionName: string | null = null
  /** True when the loaded VRM is a VRM 0.x source — see applyGaze()'s doc for why that needs an axis conjugation. */
  private flipVrm0 = false
  /** Remote immersive pose source (see setImmersivePose), or null for plain animation. */
  private poseSource: RemotePoseTracker | null = null
  /** True once this rig has written head/arm bones from a pose — they must be reset before the mixer runs again, see update(). */
  private poseTouched = false

  constructor(color: string) {
    this.root = new THREE.Group()
    this.color = color
    this.installPrimitive()
  }

  get animState(): AnimState {
    return this.anim
  }

  /** Approximate top-of-head height, for placing name tags / chat bubbles. */
  getHeight(): number {
    return this.height
  }

  setColor(color: string): void {
    this.color = color
    this.primitive?.setColor(color)
  }

  /** Swap the visual to a loaded VRM, or back to the primitive with `null`. */
  setVrm(vrm: VRM | null, bakedClips = true): void {
    if (this.disposed) {
      if (vrm) disposeVrm(vrm)
      return
    }
    this.removeCurrentVisual()
    if (vrm) {
      this.vrm = vrm
      // Same VRM0 detection proceduralClips.ts already uses to conjugate its
      // baked clip quaternions — applyGaze() needs the identical correction
      // for the extra rotation it layers on top, or gaze would come out
      // mirrored on VRM0 sources (see its doc for the underlying quirk).
      this.flipVrm0 = vrm.meta.metaVersion === '0'
      const expressionNames = new Set(
        (vrm.expressionManager?.expressions ?? [])
          .map((expression) => expression.expressionName)
          .filter((name): name is string => Boolean(name)),
      )
      this.mouthExpressionName = MOUTH_CANDIDATES.find((name) => expressionNames.has(name)) ?? null
      this.root.add(vrm.scene)
      this.mixer = new THREE.AnimationMixer(vrm.scene)
      const clips = buildProceduralClips(vrm)
      this.actions = {}
      // Not typed against AnimState (this.actions is a Partial), so a new
      // state needs adding here by hand — every AnimState needs an action or
      // playAnim() silently no-ops for it on a loaded VRM.
      for (const state of ['idle', 'walk', 'run', 'jump', 'fall', 'crouch', 'crouchWalk'] as const) {
        const action = this.mixer.clipAction(clips[state])
        action.setLoop(THREE.LoopRepeat, Infinity)
        this.actions[state] = action
      }
      this.height = this.measureVrmHeight(vrm)
      this.currentAction = null
      this.playAnim(this.anim, 0)
      if (bakedClips) this.upgradeToBakedClips(vrm)
    } else {
      this.mouthExpressionName = null
      this.flipVrm0 = false
      this.installPrimitive()
    }
    this.applyFirstPerson()
  }

  /** Crossfade to the clip for `state` (VRM) or retune the primitive motion. */
  playAnim(state: AnimState, fade = 0.2): void {
    this.anim = state
    const action = this.actions[state]
    if (!action) return
    action.reset()
    action.setEffectiveTimeScale(1)
    action.setEffectiveWeight(1)
    if (this.currentAction && this.currentAction !== action) {
      if (fade > 0) {
        action.crossFadeFrom(this.currentAction, fade, true)
      } else {
        this.currentAction.stop()
      }
    }
    action.play()
    this.currentAction = action
  }

  /** Attach (or detach with null) the tracker whose smoothed head/hand pose overrides the animation while it has weight. */
  setImmersivePose(source: RemotePoseTracker | null): void {
    this.poseSource = source
  }

  /** Eye height of the current visual, metres above the feet. */
  private eyeHeight(): number {
    return this.height - (this.vrm ? 0.1 : 0.19)
  }

  /**
   * World positions of the head and hands AS RENDERED (VRM bones / primitive
   * proxies), for tests that must check what a viewer sees rather than what
   * arrived on the wire. The flags say which points exist and are shown.
   */
  getRenderedPoints(out: { head: THREE.Vector3; left: THREE.Vector3; right: THREE.Vector3 }): { head: boolean; left: boolean; right: boolean } {
    this.root.updateWorldMatrix(true, true)
    if (this.vrm) {
      const h = this.vrm.humanoid
      const head = h.getRawBoneNode('head')
      const l = h.getRawBoneNode('leftHand')
      const r = h.getRawBoneNode('rightHand')
      head?.getWorldPosition(out.head)
      l?.getWorldPosition(out.left)
      r?.getWorldPosition(out.right)
      return { head: !!head, left: !!l, right: !!r }
    }
    if (this.primitive) {
      this.primitive.head.getWorldPosition(out.head)
      this.primitive.hands[0].getWorldPosition(out.left)
      this.primitive.hands[1].getWorldPosition(out.right)
      return { head: true, left: this.primitive.hands[0].visible, right: this.primitive.hands[1].visible }
    }
    return { head: false, left: false, right: false }
  }

  /** Hide the head (VRM) / whole body (primitive) while in first person. */
  setFirstPerson(firstPerson: boolean): void {
    if (this.firstPerson === firstPerson) return
    this.firstPerson = firstPerson
    this.applyFirstPerson()
  }

  /**
   * Advance idle/(baked) animation. `presence` — an NPC's head-gaze offset
   * and lipsync mouth weight (see npcPresence.ts/NpcView.ts) — is layered on
   * top of this frame's pose BETWEEN mixer.update() (which writes this
   * frame's clip-driven bone rotations) and vrm.update() (which turns
   * expression weights into blendshapes and resolves spring bones from
   * whatever pose is current) — composed there so it adds to the idle pose
   * instead of being overwritten by it or missing this frame's expression
   * pass. Omitted entirely for a plain player avatar, which has nothing to
   * layer on.
   */
  update(delta: number, presence?: { gazeYaw: number; gazePitch: number; mouthWeight: number }): void {
    this.animTime += delta
    const pose = this.poseSource?.engaged ? this.poseSource : null
    if (this.vrm) {
      // A bone the active clips don't animate keeps whatever we last wrote to
      // it, so a pose that ended would leave the head/arms stuck. Putting them
      // back to the normalized rest (identity) first makes the mixer's output
      // (or rest) the base again, every frame, and the pose a pure overlay.
      if (this.poseTouched) this.resetPoseBones()
      this.mixer?.update(delta)
      if (presence) {
        this.applyGaze(presence.gazeYaw, presence.gazePitch)
        this.applyMouth(presence.mouthWeight)
      }
      if (pose) this.applyPoseVrm(pose)
      this.vrm.update(delta)
    } else if (this.primitive) {
      const motion = PRIMITIVE_MOTION[this.anim]
      const group = this.primitive.group
      const k = 1 - Math.exp(-10 * delta)
      const targetY = motion.baseY + motion.amp * Math.sin(this.animTime * motion.freq)
      group.position.y += (targetY - group.position.y) * k
      group.rotation.x += (motion.lean - group.rotation.x) * k
      if (pose || this.poseTouched) this.applyPosePrimitive(pose)
    }
  }

  dispose(): void {
    this.removeCurrentVisual()
    this.disposed = true
  }

  /**
   * Replace the procedural walk/run actions with the baked first-party clips
   * (fetched once, cached module-level) as soon as they are available. Runs
   * async; procedural clips keep playing until then and remain the fallback
   * whenever the baked clips fail to load or retarget.
   */
  private upgradeToBakedClips(vrm: VRM): void {
    void loadBakedSourceClips().then((sources) => {
      // Ignore if the avatar was swapped/disposed while fetching.
      if (this.vrm !== vrm || !this.mixer) return
      for (const state of ['walk', 'run'] as const) {
        const source = sources[state]
        if (!source) continue
        const clip = retargetBakedClip(vrm, source, state)
        if (!clip) continue
        const old = this.actions[state]
        const action = this.mixer.clipAction(clip)
        action.setLoop(THREE.LoopRepeat, Infinity)
        this.actions[state] = action
        if (old && this.currentAction === old) {
          this.playAnim(state, 0.2) // crossfade from the procedural clip
        } else {
          old?.stop()
        }
      }
    })
  }

  private installPrimitive(): void {
    this.primitive = createPrimitiveAvatar(this.color)
    this.root.add(this.primitive.group)
    this.height = PRIMITIVE_AVATAR_HEIGHT
  }

  private removeCurrentVisual(): void {
    if (this.vrm) {
      this.root.remove(this.vrm.scene)
      this.mixer?.stopAllAction()
      disposeVrm(this.vrm)
      this.vrm = null
      this.mixer = null
      this.actions = {}
      this.currentAction = null
    }
    if (this.primitive) {
      this.root.remove(this.primitive.group)
      this.primitive.dispose()
      this.primitive = null
    }
  }

  /**
   * Rotates the (normalized rig) head bone by (yaw, pitch) as an EXTRA local
   * rotation on top of whatever this frame's clip already set — a
   * quaternion multiply, not an Euler overwrite, so it composes with the
   * idle pose instead of fighting it. The sign conventions (including the
   * VRM 0.x axis conjugation) live in gazeMath.ts, where they are unit
   * tested — see that file before changing anything about them. A silent
   * no-op without a head bone: no VRM loaded (primitive fallback) or a VRM
   * missing one.
   */
  private applyGaze(yaw: number, pitch: number): void {
    const head = this.vrm?.humanoid?.getNormalizedBoneNode('head')
    if (!head) return
    head.quaternion.multiply(gazeQuaternion(yaw, pitch, this.flipVrm0, _gazeQuat))
  }

  /**
   * Drives the resolved mouth expression (see MOUTH_CANDIDATES/setVrm) at
   * `weight`. A silent no-op when the loaded VRM has none of the candidate
   * names — or on the primitive fallback, which has no expressionManager at
   * all — so an NPC's lipsync stays safe on any model.
   */
  private applyMouth(weight: number): void {
    if (!this.mouthExpressionName) return
    this.vrm?.expressionManager?.setValue(this.mouthExpressionName, weight)
  }

  private static readonly POSE_BONES = [
    'head', 'leftUpperArm', 'leftLowerArm', 'rightUpperArm', 'rightLowerArm',
  ] as const

  private resetPoseBones(): void {
    this.poseTouched = false
    const humanoid = this.vrm?.humanoid
    if (!humanoid) return
    for (const name of AvatarRig.POSE_BONES) humanoid.getNormalizedBoneNode(name)?.quaternion.identity()
  }

  /**
   * Layers a VR user's head rotation and hand positions over this frame's
   * animation (after mixer.update, before vrm.update — same slot as gaze).
   * Everything is solved in world space so VRM 0.x (scene spun a half turn)
   * and 1.0 need no per-version handling; see boneIk.ts. Missing bones are
   * skipped individually.
   */
  private applyPoseVrm(src: RemotePoseTracker): void {
    const vrm = this.vrm
    if (!vrm) return
    const humanoid = vrm.humanoid
    this.root.updateWorldMatrix(true, false)
    vrm.scene.updateWorldMatrix(false, true)
    const scale = Math.min(1.5, Math.max(0.5, this.eyeHeight() / REFERENCE_EYE_HEIGHT))

    const head = humanoid.getNormalizedBoneNode('head')
    if (head && head.parent && src.head.weight > 0.001) {
      // Orientation of the head in the avatar frame -> bone local:
      //   local = parentChain^-1 * want * sceneRest
      // where parentChain is every ancestor between the rig root and the head
      // as animated THIS frame, and sceneRest is the VRM scene's own rotation
      // (identity for 1.0, a half turn for a rotated 0.x) — the normalized
      // bones' rest orientation. For a 0.x model facing +Z with an identity
      // pose, want=I gives local=I, as it must.
      _poseChain.identity()
      for (let n: THREE.Object3D | null = head.parent; n && n !== this.root; n = n.parent) {
        _poseChain.premultiply(n.quaternion)
      }
      _poseWant.copy(src.head.quat).multiply(vrm.scene.quaternion)
      _poseQ.copy(_poseChain).invert().multiply(_poseWant)
      head.quaternion.slerp(_poseQ, src.head.weight)
      this.poseTouched = true
    }

    this.root.getWorldQuaternion(_poseRootQ)
    for (const side of ['left', 'right'] as const) {
      const pt = side === 'left' ? src.left : src.right
      if (pt.weight < 0.001) continue
      const upper = humanoid.getNormalizedBoneNode(side === 'left' ? 'leftUpperArm' : 'rightUpperArm')
      const lower = humanoid.getNormalizedBoneNode(side === 'left' ? 'leftLowerArm' : 'rightLowerArm')
      const hand = humanoid.getNormalizedBoneNode(side === 'left' ? 'leftHand' : 'rightHand')
      if (!upper || !lower || !hand) continue
      _poseV.copy(pt.pos).multiplyScalar(scale).applyMatrix4(this.root.matrixWorld)
      // Avatars face +Z, so their left is +X. Elbow out to the side, down and slightly back.
      _poseHint.set(side === 'left' ? 0.6 : -0.6, -1, -0.5).applyQuaternion(_poseRootQ)
      if (applyTwoBoneIk(upper, lower, hand, _poseV, _poseHint, pt.weight)) this.poseTouched = true
    }
  }

  /** Primitive avatar: the head sphere and two hand blocks follow the pose; at weight 0 they return to rest. */
  private applyPosePrimitive(src: RemotePoseTracker | null): void {
    const prim = this.primitive
    if (!prim) return
    const scale = Math.min(1.5, Math.max(0.5, this.eyeHeight() / REFERENCE_EYE_HEIGHT))
    const hw = src?.head.weight ?? 0
    if (hw > 0.001 && src) {
      // The head group's origin is ~4 cm below the eyes the headset reports.
      _poseV.copy(src.head.pos).multiplyScalar(scale)
      _poseV.y -= 0.04
      prim.head.position.set(0, 1.32, 0).lerp(_poseV, hw)
      prim.head.quaternion.identity().slerp(src.head.quat, hw)
    } else {
      prim.head.position.set(0, 1.32, 0)
      prim.head.quaternion.identity()
    }
    let any = hw > 0.001
    for (let i = 0; i < 2; i++) {
      const pt = src ? (i === 0 ? src.left : src.right) : null
      const hand = prim.hands[i]
      const w = pt?.weight ?? 0
      hand.visible = w > 0.001
      if (!pt || !hand.visible) continue
      any = true
      _poseV.copy(pt.pos).multiplyScalar(scale)
      hand.position.set(i === 0 ? 0.3 : -0.3, 0.9, 0.1).lerp(_poseV, w)
      hand.quaternion.identity().slerp(pt.quat, w)
    }
    this.poseTouched = any
  }

  private measureVrmHeight(vrm: VRM): number {
    const head = vrm.humanoid.getRawBoneNode('head')
    if (!head) return PRIMITIVE_AVATAR_HEIGHT
    vrm.scene.updateWorldMatrix(true, true)
    const headWorld = new THREE.Vector3()
    const rootWorld = new THREE.Vector3()
    head.getWorldPosition(headWorld)
    this.root.getWorldPosition(rootWorld)
    return Math.max(0.6, headWorld.y - rootWorld.y + 0.18)
  }

  private applyFirstPerson(): void {
    if (this.vrm) {
      const head = this.vrm.humanoid.getRawBoneNode('head')
      head?.scale.setScalar(this.firstPerson ? 0.001 : 1)
    }
    if (this.primitive) {
      this.primitive.group.visible = !this.firstPerson
    }
  }
}
