// A remote peer's avatar: primitive fallback (or their VRM once received),
// name tag, chat bubble, and smoothing/interpolation toward the ~10Hz state
// snapshots. Modeled on tc-vrsns RemotePlayer, simplified to PlayerState.
import * as THREE from 'three'
import type { VRM } from '@pixiv/three-vrm'
import type { PlayerProfile, PlayerState } from '../shared/types'
import { AvatarRig } from './AvatarRig'
import { normalizeAngle, shortestAngleDelta } from './CharacterController'
import { CharacterStateMachine } from './stateMachine'
import type { XrPose } from '../net/protocol'
import { RemotePoseTracker } from '../xr/remotePose'
import { BUBBLE_GAP_ABOVE_TAG, ChatBubble, NameTag } from './overheadSprites'

const POSITION_FOLLOW = 12
const ROTATION_FOLLOW = 10
const SNAP_DISTANCE = 8

export class RemotePlayerView {
  readonly root: THREE.Group
  private rig: AvatarRig
  private stateMachine: CharacterStateMachine
  private nameTag: NameTag
  private chatBubble: ChatBubble
  private profile: PlayerProfile
  private displayedCid?: string

  private targetPosition = new THREE.Vector3()
  private targetYaw = 0
  private currentYaw = 0
  private hasSynced = false
  /** Smoothed MSG_POSE of a peer in VR; carries no weight (so no effect) for everyone else. */
  private readonly pose = new RemotePoseTracker()
  private readonly debugPoints = { head: new THREE.Vector3(), left: new THREE.Vector3(), right: new THREE.Vector3() }

  constructor(profile: PlayerProfile) {
    this.root = new THREE.Group()
    this.rig = new AvatarRig(profile.color)
    this.root.add(this.rig.root)
    this.stateMachine = new CharacterStateMachine(this.rig)
    this.rig.setImmersivePose(this.pose)
    this.nameTag = new NameTag()
    this.chatBubble = new ChatBubble()
    this.root.add(this.nameTag.sprite)
    this.root.add(this.chatBubble.sprite)
    this.profile = profile
    this.setProfile(profile)
  }

  /** This peer's current display name — what event/onTriggerEnter hands a script (see ScriptRuntime.tick). */
  get displayName(): string {
    return this.profile.name
  }

  setProfile(profile: PlayerProfile): void {
    this.profile = profile
    this.updateNameTag()
    this.rig.setColor(profile.color)
  }

  setVrm(vrm: VRM | null, cid?: string): void {
    this.rig.setVrm(vrm)
    this.displayedCid = cid
    this.updateNameTag()
  }

  private updateNameTag(): void {
    const { name, color, avatarCid, avatarCredit } = this.profile
    this.nameTag.setLabel(name, color, this.displayedCid && this.displayedCid === avatarCid ? avatarCredit : undefined)
  }

  /** This avatar's measured height, so an NPC can aim its gaze at THIS player's eye line rather than an assumed one (see World.collectNearbyPlayers). Tracks the equipped VRM, so it updates when a peer swaps avatars. */
  eyeHeight(): number {
    return this.rig.getHeight()
  }

  applyState(s: PlayerState): void {
    this.targetPosition.set(s.x, s.y, s.z)
    this.targetYaw = normalizeAngle(s.ry)
    this.stateMachine.setAnimState(s.anim)
    if (!this.hasSynced || this.root.position.distanceTo(this.targetPosition) > SNAP_DISTANCE) {
      this.root.position.copy(this.targetPosition)
      this.currentYaw = this.targetYaw
      this.hasSynced = true
    }
  }

  /** A peer's head/hand pose (or its end marker); update() eases it in/out. */
  applyPose(p: XrPose): void {
    this.pose.receive(p, performance.now())
  }

  /** Latest pose as received (debug hook), or null when none is live. */
  get lastPose(): XrPose | null {
    return this.pose.last
  }

  /** World positions of head/hands as RENDERED this frame (debug hook); null = not shown. */
  renderedPoints(): { head: THREE.Vector3 | null; left: THREE.Vector3 | null; right: THREE.Vector3 | null } {
    const shown = this.rig.getRenderedPoints(this.debugPoints)
    return {
      head: shown.head ? this.debugPoints.head : null,
      left: shown.left ? this.debugPoints.left : null,
      right: shown.right ? this.debugPoints.right : null,
    }
  }

  showChatBubble(text: string): void {
    this.chatBubble.show(text)
  }

  update(delta: number): void {
    const posAlpha = 1 - Math.exp(-POSITION_FOLLOW * delta)
    this.root.position.lerp(this.targetPosition, posAlpha)

    const rotStep = 1 - Math.exp(-ROTATION_FOLLOW * delta)
    this.currentYaw = normalizeAngle(
      this.currentYaw + shortestAngleDelta(this.currentYaw, this.targetYaw) * rotStep,
    )
    this.rig.root.rotation.set(0, this.currentYaw, 0)

    this.pose.update(delta, performance.now())
    this.rig.update(delta)
    this.chatBubble.update()

    const tagY = this.rig.getHeight() + 0.25
    this.nameTag.sprite.position.set(0, tagY, 0)
    // Anchor by the bubble's BOTTOM edge, not its centre, so it grows
    // upward as lines stack instead of sinking into the name tag below it
    // (see BUBBLE_GAP_ABOVE_TAG's comment for the derivation).
    this.chatBubble.sprite.position.set(0, tagY + this.nameTag.creditHeight + BUBBLE_GAP_ABOVE_TAG + this.chatBubble.worldHeight / 2, 0)
  }

  dispose(): void {
    this.rig.dispose()
    this.nameTag.dispose()
    this.chatBubble.dispose()
  }
}
