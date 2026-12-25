// Immersive (WebXR immersive-vr) layer for the world.
//
// DESIGN — one rule keeps VR and the existing avatar logic from fighting:
// the avatar root (World.localRoot) is always "under the head". Physical
// walking, stick movement and teleporting all end up as a velocity/position on
// the avatar root, which CharacterController collides against boxes exactly as
// for a keyboard player; THEN the rig (the dolly the camera and controllers are
// children of) is placed so the headset's current spot sits over the root. So
//  - nothing is double counted (the rig is derived from the root, never added
//    to it), PC viewers see room-scale steps via the ordinary MSG_STATE, and a
//    wall that blocks the root pushes the rig back instead of letting the head
//    pass through;
//  - turning pivots around the head: the rig yaw changes and the rig origin is
//    recomputed from the (unchanged) root, see xrMath.rigOriginFor.
// The rig's Y is the avatar's feet height in 'local-floor' space, so the real
// floor is the virtual floor (or box top) and no eye-height scaling is done on
// the local side: a short or tall user simply is that height. Remote viewers
// scale the pose to THEIR copy of the avatar (see AvatarRig/REFERENCE_EYE_HEIGHT).
//
// Controls (VRChat Touch layout): left stick move (relative to where the head
// faces), right stick turn (snap 30° by default, or smooth), A jump, X mute
// toggle, B/Y open/close the in-VR settings panel (move: smooth/teleport,
// turn: snap/smooth, mic, exit). Trigger = script interact on the pointed
// object, or "click" while the panel is open. Teleport mode: push the left
// stick forward to aim an arc, release to go. Comfort settings are changed
// INSIDE VR through that panel (they persist in localStorage); the HUD button
// outside VR only enters/exits.
import * as THREE from 'three'
import type { XrDrive } from '../world/CharacterController'
import type { XrPose } from '../net/protocol'
import { t } from '../i18n'
import { aimTeleport, type TeleportHit } from './teleport'
import { loadXrPrefs, saveXrPrefs, type MoveMode, type TurnMode, type XrPrefs } from './xrPrefs'
import { getXrVoice, toggleMicFromXr } from './xrHost'
import { VoiceHud, type VoiceHudView, type XrVoice } from './voiceHud'
import {
  applyDeadzone,
  EdgeButton,
  followHeading,
  headingFromForward,
  rigOriginFor,
  rotateXZ,
  SnapTurner,
  worldToAvatar,
  type PoseOut,
} from './xrMath'

/** Everything the immersive layer needs from the World, injected so it stays testable and decoupled. */
export interface XrHost {
  readonly renderer: THREE.WebGLRenderer
  readonly scene: THREE.Scene
  readonly camera: THREE.PerspectiveCamera
  readonly localRoot: THREE.Object3D
  /** Install/clear the headset drive on the CharacterController. */
  setDrive(drive: XrDrive | null): void
  /** Current avatar heading (the `ry` of MSG_STATE). */
  heading(): number
  /** Highest standable surface at (x,z) not above fromY, or null. */
  groundAt(x: number, z: number, fromY: number): number | null
  /** Move the avatar root onto (x,y,z), keeping its heading. */
  teleport(x: number, y: number, z: number): void
  /** Script interaction along a world ray. */
  interact(ray: THREE.Raycaster): void
  sendPose(pose: XrPose): void
  /** Presenting started/ended: the host hides/restores the local avatar, camera, canvas size. */
  presentChanged(presenting: boolean): void
}

const WALK_SPEED = 2.2 // m/s, constant: no acceleration ramps
const SMOOTH_TURN_RATE = (100 * Math.PI) / 180 // rad/s at full deflection
const STICK_DEADZONE = 0.18
const POSE_INTERVAL_MS = 55 // ~18 Hz
const MAX_PHYSICAL_STEP = 1.5 // m/frame; more is a tracking reset, not walking
const BODY_BAND = 0.9 // rad the head may turn before the body follows
const BODY_RATE = 5
const VIGNETTE_MAX = 0.9
const MENU_W = 0.8
const MENU_H = 0.6
const MENU_PX_W = 640
const MENU_PX_H = 480

type Hand = {
  index: number
  handedness: 'left' | 'right' | 'none'
  source: XRInputSource | null
  trigger: EdgeButton
  primary: EdgeButton
  secondary: EdgeButton
}

type MenuButton = { id: string; x: number; y: number; w: number; h: number; label: () => string; active: () => boolean }

export class XrManager {
  readonly rig = new THREE.Group()
  prefs: XrPrefs = loadXrPrefs()
  lastError: string | null = null
  sentPoses = 0

  private session: XRSession | null = null
  private starting = false
  private visible = true
  private readonly listeners = new Set<() => void>()

  private readonly drive: XrDrive = { vx: 0, vz: 0, yaw: 0, jump: false }
  private rigYaw = 0
  private headingBody = 0
  private prevHeadX = 0
  private prevHeadZ = 0
  private havePrevHead = false
  /** Frames since begin(): the camera holds a real headset pose only after the first XR render. */
  private frames = 0
  private desktopFov = 60
  private readonly turner = new SnapTurner()
  private lastPoseAt = 0
  private disposed = false

  private readonly hands: [Hand, Hand]
  private readonly grips: [THREE.Group, THREE.Group]
  private readonly rays: [THREE.Group, THREE.Group]
  private readonly rayLines: THREE.Line[] = []
  private readonly sharedGeoms: THREE.BufferGeometry[] = []
  private readonly sharedMats: THREE.Material[] = []

  // Teleport aiming.
  private aiming = false
  private readonly arcPoints = new Float32Array(3 * 64)
  private readonly arcGeom = new THREE.BufferGeometry()
  private readonly arcLine: THREE.Line
  private readonly marker: THREE.Mesh
  private readonly tpHit: TeleportHit = { x: 0, y: 0, z: 0 }
  private tpValid = false

  // Vignette.
  private readonly vignette: THREE.Mesh
  private readonly vignetteMat: THREE.ShaderMaterial
  private vignetteLevel = 0

  // Own mic state and who is talking.
  private readonly voiceHud = new VoiceHud()
  private shownVoice: XrVoice | null = null

  // In-VR settings panel.
  private menuOpen = false
  private readonly menuCanvas: HTMLCanvasElement
  private readonly menuTex: THREE.CanvasTexture
  private readonly menuMesh: THREE.Mesh
  private menuHover = -1
  private readonly menuButtons: MenuButton[]

  // Scratch (hot path: nothing below allocates per frame).
  private readonly s = {
    stick: { x: 0, y: 0 },
    v: new THREE.Vector3(),
    v2: new THREE.Vector3(),
    q: new THREE.Quaternion(),
    ray: new THREE.Raycaster(),
    pose: { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 } as PoseOut,
    rot: { x: 0, z: 0 },
    origin: { x: 0, z: 0 },
    dir: new THREE.Vector3(),
    one: new THREE.Vector3(),
    wp: new THREE.Vector3(),
  }

  private readonly host: XrHost

  constructor(host: XrHost) {
    this.host = host
    const mkHand = (index: number): Hand => ({
      index,
      handedness: 'none',
      source: null,
      trigger: new EdgeButton(),
      primary: new EdgeButton(),
      secondary: new EdgeButton(),
    })
    this.hands = [mkHand(0), mkHand(1)]
    const xr = host.renderer.xr
    this.grips = [xr.getControllerGrip(0), xr.getControllerGrip(1)]
    this.rays = [xr.getController(0), xr.getController(1)]
    for (let i = 0; i < 2; i++) {
      // getController() is typed as a plain Group; the events come from XRTargetRaySpace.
      const ray = this.rays[i] as unknown as THREE.XRTargetRaySpace
      ray.addEventListener('connected', (e) => this.onConnected(i, e.data))
      ray.addEventListener('disconnected', () => this.onDisconnected(i))
    }
    this.buildControllerVisuals()

    this.arcGeom.setAttribute('position', new THREE.BufferAttribute(this.arcPoints, 3))
    this.arcLine = new THREE.Line(this.arcGeom, new THREE.LineBasicMaterial({ color: 0x4cc3ff }))
    this.arcLine.frustumCulled = false
    this.arcLine.visible = false
    this.marker = new THREE.Mesh(
      new THREE.RingGeometry(0.18, 0.26, 28).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x4cc3ff, side: THREE.DoubleSide }),
    )
    this.marker.visible = false

    this.vignetteMat = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uLevel: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader:
        'varying vec2 vUv; uniform float uLevel; void main(){ float r = length(vUv - 0.5) * 2.0; gl_FragColor = vec4(0.0,0.0,0.0, smoothstep(0.3, 0.75, r) * uLevel); }',
    })
    this.vignette = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.vignetteMat)
    this.vignette.position.z = -0.5
    this.vignette.renderOrder = 1000
    this.vignette.frustumCulled = false
    this.vignette.visible = false

    this.menuCanvas = document.createElement('canvas')
    this.menuCanvas.width = MENU_PX_W
    this.menuCanvas.height = MENU_PX_H
    this.menuTex = new THREE.CanvasTexture(this.menuCanvas)
    this.menuTex.colorSpace = THREE.SRGBColorSpace
    this.menuMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(MENU_W, MENU_H),
      new THREE.MeshBasicMaterial({ map: this.menuTex, transparent: true, depthTest: false }),
    )
    this.menuMesh.renderOrder = 900
    this.menuMesh.visible = false
    this.menuButtons = this.buildMenuButtons()
  }

  // --- state exposed to the UI / debug ------------------------------------

  get presenting(): boolean {
    return this.session !== null
  }
  /** True while requestSession is pending (the button must not be pressed twice). */
  get busy(): boolean {
    return this.starting
  }
  get moveMode(): MoveMode {
    return this.prefs.moveMode
  }
  get turnMode(): TurnMode {
    return this.prefs.turnMode
  }
  get menuIsOpen(): boolean {
    return this.menuOpen
  }
  rigDebug(): { x: number; y: number; z: number; yaw: number } | null {
    return this.session ? { x: this.rig.position.x, y: this.rig.position.y, z: this.rig.position.z, yaw: this.rigYaw } : null
  }

  /** What the in-headset voice display shows, and where it lands in each eye (-1..1 = inside that eye's view). */
  voiceHudDebug(): { view: VoiceHudView; eyes: { x: [number, number]; y: [number, number] }[] } | null {
    if (!this.session) return null
    const { mesh } = this.voiceHud
    const { width, height } = mesh.geometry.parameters
    mesh.updateWorldMatrix(true, false)
    const eyes = this.host.renderer.xr.getCamera().cameras.map((eye) => {
      const at = (x: number, y: number) =>
        new THREE.Vector3(x, y, 0).applyMatrix4(mesh.matrixWorld).applyMatrix4(eye.matrixWorldInverse).applyMatrix4(eye.projectionMatrix)
      const [a, b] = [at(-width / 2, -height / 2), at(width / 2, height / 2)]
      return { x: [a.x, b.x] as [number, number], y: [a.y, b.y] as [number, number] }
    })
    return { view: this.voiceHud.view, eyes }
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }
  private notify(): void {
    for (const cb of this.listeners) cb()
  }

  setMoveMode(m: MoveMode): void {
    this.prefs = { ...this.prefs, moveMode: m }
    saveXrPrefs(this.prefs)
    this.aiming = false
    this.redrawMenu()
    this.notify()
  }
  setTurnMode(m: TurnMode): void {
    this.prefs = { ...this.prefs, turnMode: m }
    saveXrPrefs(this.prefs)
    this.turner.reset()
    this.redrawMenu()
    this.notify()
  }

  // --- session lifecycle --------------------------------------------------

  /** Button handler: must be called synchronously from the click so requestSession keeps the user activation. */
  toggle(): void {
    if (this.session) this.exit()
    else void this.enter()
  }

  async enter(): Promise<void> {
    if (this.session || this.starting || this.disposed) return
    const xr = navigator.xr
    if (!xr) return
    this.starting = true
    this.lastError = null
    this.notify()
    let session: XRSession
    try {
      // First await in the click's task: user activation is still live.
      session = await xr.requestSession('immersive-vr', {
        requiredFeatures: ['local-floor'],
        optionalFeatures: ['hand-tracking', 'bounded-floor'],
      })
    } catch (err) {
      this.starting = false
      this.fail(err)
      return
    }
    if (this.disposed) {
      void session.end().catch(() => {})
      this.starting = false
      return
    }
    try {
      const rx = this.host.renderer.xr
      rx.setReferenceSpaceType('local-floor')
      rx.enabled = true // without it three renders to the page and never moves the camera
      // three calls gl.makeXRCompatible() itself when the context was not
      // created xrCompatible, so the canvas needs nothing special here.
      await rx.setSession(session)
    } catch (err) {
      this.starting = false
      this.host.renderer.xr.enabled = false
      void session.end().catch(() => {})
      this.fail(err)
      return
    }
    this.starting = false
    this.begin(session)
  }

  exit(): void {
    const s = this.session
    if (!s) return
    // 'end' fires asynchronously and runs the real teardown; calling it
    // directly too makes the button path and the headset-initiated path one.
    void s.end().catch(() => {})
  }

  private fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err)
    this.lastError = t('xr.failed', { reason: msg.slice(0, 120) })
    this.notify()
    // The message is transient: clear it so a stale error does not outlive the next attempt.
    setTimeout(() => {
      if (!this.session && !this.disposed && this.lastError) {
        this.lastError = null
        this.notify()
      }
    }, 8000)
  }

  private begin(session: XRSession): void {
    this.session = session
    this.visible = session.visibilityState === 'visible'
    session.addEventListener('end', this.onSessionEnd)
    session.addEventListener('visibilitychange', this.onVisibility)

    const { scene, camera, localRoot } = this.host
    this.rigYaw = this.host.heading() + Math.PI // avatars face +Z, a headset looks down -Z
    this.frames = 0
    this.desktopFov = camera.fov
    this.headingBody = this.host.heading()
    this.drive.vx = this.drive.vz = 0
    this.drive.yaw = this.headingBody
    this.drive.jump = false
    this.havePrevHead = false
    this.turner.reset()
    for (const h of this.hands) {
      h.trigger.reset()
      h.primary.reset()
      h.secondary.reset()
    }
    scene.add(this.rig)
    this.rig.position.copy(localRoot.position)
    this.rig.rotation.set(0, this.rigYaw, 0)
    camera.position.set(0, 0, 0)
    camera.quaternion.identity()
    this.rig.add(camera)
    camera.add(this.vignette, this.voiceHud.mesh)
    this.shownVoice = null
    for (let i = 0; i < 2; i++) this.rig.add(this.grips[i], this.rays[i])
    scene.add(this.arcLine, this.marker, this.menuMesh)
    this.host.setDrive(this.drive)
    this.host.presentChanged(true)
    this.notify()
  }

  private readonly onVisibility = (): void => {
    this.visible = this.session?.visibilityState === 'visible'
    this.drive.vx = this.drive.vz = 0
    this.drive.jump = false
    this.aiming = false
  }

  private readonly onSessionEnd = (): void => {
    const s = this.session
    if (!s) return
    s.removeEventListener('end', this.onSessionEnd)
    s.removeEventListener('visibilitychange', this.onVisibility)
    this.session = null
    const { scene, camera, renderer } = this.host
    renderer.xr.enabled = false
    this.host.setDrive(null)
    this.drive.vx = this.drive.vz = 0
    camera.remove(this.vignette, this.voiceHud.mesh)
    this.voiceHud.setMenuOpen(false)
    this.vignette.visible = false
    this.rig.remove(camera)
    for (let i = 0; i < 2; i++) this.rig.remove(this.grips[i], this.rays[i])
    scene.remove(this.rig, this.arcLine, this.marker, this.menuMesh)
    // The desktop camera pose is rewritten by CameraController on the next
    // tick; just make sure no XR transform lingers on it.
    camera.position.set(0, 2, 4)
    camera.quaternion.identity()
    camera.scale.set(1, 1, 1)
    camera.fov = this.desktopFov // three overwrote it with the headset's
    camera.zoom = 1
    this.menuOpen = false
    this.menuMesh.visible = false
    this.aiming = false
    this.arcLine.visible = false
    this.marker.visible = false
    // Explicit end marker, twice: the channel is unreliable and a stuck arm is worse than a duplicate.
    this.host.sendPose({ active: false, head: null, left: null, right: null })
    setTimeout(() => {
      if (!this.disposed) this.host.sendPose({ active: false, head: null, left: null, right: null })
    }, 150)
    this.host.presentChanged(false)
    this.notify()
  }

  dispose(): void {
    if (this.disposed) return
    if (this.session) {
      const s = this.session
      this.onSessionEnd()
      void s.end().catch(() => {})
    }
    this.disposed = true
    this.listeners.clear()
    for (const g of this.sharedGeoms) g.dispose()
    for (const m of this.sharedMats) m.dispose()
    this.arcGeom.dispose()
    ;(this.arcLine.material as THREE.Material).dispose()
    this.marker.geometry.dispose()
    ;(this.marker.material as THREE.Material).dispose()
    this.vignette.geometry.dispose()
    this.vignetteMat.dispose()
    this.voiceHud.dispose()
    this.menuMesh.geometry.dispose()
    ;(this.menuMesh.material as THREE.Material).dispose()
    this.menuTex.dispose()
  }

  // --- per-frame ----------------------------------------------------------

  /** Before CharacterController.update: read input, decide the drive. */
  beforePhysics(delta: number): void {
    if (!this.session) return
    this.syncVoice()
    const { camera } = this.host
    const s = this.s
    const drive = this.drive

    // Head, in reference-space coordinates, as three updated the camera this frame.
    const hx = camera.position.x
    const hz = camera.position.z
    s.v.set(0, 0, -1).applyQuaternion(camera.quaternion)
    // Camera heading in the rig frame (rotation.y sense), then in the world.
    const camYawLocal = Math.atan2(-s.v.x, -s.v.z)
    const tracked = this.frames++ > 0
    // Whatever way the user happens to face in their room, they enter looking where their avatar looks.
    if (this.frames === 2) this.rigYaw = this.headingBody + Math.PI - camYawLocal
    const camYaw = this.rigYaw + camYawLocal

    // Physical walking: how far the head moved in the room since last frame,
    // in world axes. Ignored on the first frame and for tracking resets.
    let px = 0
    let pz = 0
    if (this.havePrevHead) {
      rotateXZ(hx - this.prevHeadX, hz - this.prevHeadZ, this.rigYaw, s.rot)
      if (Math.hypot(s.rot.x, s.rot.z) < MAX_PHYSICAL_STEP) {
        px = s.rot.x
        pz = s.rot.z
      }
    }
    this.prevHeadX = hx
    this.prevHeadZ = hz
    this.havePrevHead = tracked

    // --- input ---
    let moveX = 0
    let moveY = 0
    let turnX = 0
    let jump = false
    let interactHand: Hand | null = null
    for (const hand of this.hands) {
      const src = this.findSource(hand)
      const gp = src?.gamepad
      if (!src || !gp || gp.mapping !== 'xr-standard' || !this.visible) {
        hand.trigger.reset()
        hand.primary.reset()
        hand.secondary.reset()
        continue
      }
      const ax = gp.axes
      const b = gp.buttons
      const sx = ax[2] ?? 0
      const sy = ax[3] ?? 0
      applyDeadzone(sx, sy, STICK_DEADZONE, s.stick)
      if (src.handedness === 'left') {
        moveX = s.stick.x
        moveY = s.stick.y
        if (hand.primary.pressed(!!b[4]?.pressed)) toggleMicFromXr()
      } else if (src.handedness === 'right') {
        turnX = s.stick.x
        jump = !!b[4]?.pressed
        hand.primary.pressed(false)
      }
      if (hand.secondary.pressed(!!b[5]?.pressed)) this.setMenu(!this.menuOpen)
      if (hand.trigger.pressed(!!b[0]?.pressed)) interactHand = hand
    }

    // --- menu / interact ---
    if (this.menuOpen) {
      this.updateMenuHover()
      if (interactHand && this.menuHover >= 0) this.activateMenuButton(this.menuHover)
    } else if (interactHand) {
      this.rayOf(interactHand.index, s.ray.ray.origin, s.ray.ray.direction)
      this.host.interact(s.ray)
    }

    // --- turning (about the head: only the yaw changes, the rig origin is re-derived after physics) ---
    if (this.menuOpen) {
      // The panel owns the sticks' attention; no accidental turning while pointing at it.
    } else if (this.prefs.turnMode === 'snap') {
      this.rigYaw += this.turner.step(turnX)
    } else {
      this.rigYaw -= turnX * SMOOTH_TURN_RATE * delta
    }

    // --- locomotion ---
    let vx = 0
    let vz = 0
    let stickSpeed = 0
    if (!this.menuOpen && this.visible) {
      if (this.prefs.moveMode === 'smooth') {
        // Stick up is y<0. Forward = where the head faces, flattened onto the floor.
        const fwdX = -Math.sin(camYaw)
        const fwdZ = -Math.cos(camYaw)
        const rightX = Math.cos(camYaw)
        const rightZ = -Math.sin(camYaw)
        vx = (fwdX * -moveY + rightX * moveX) * WALK_SPEED
        vz = (fwdZ * -moveY + rightZ * moveX) * WALK_SPEED
        stickSpeed = Math.hypot(vx, vz) / WALK_SPEED
      } else {
        this.updateTeleport(moveY)
      }
    } else {
      this.aiming = false
    }
    this.updateAimVisuals()

    // Heading: the body follows the head after a dead band, never the stick.
    const headHeading = headingFromForward(-Math.sin(camYaw), -Math.cos(camYaw), this.headingBody)
    this.headingBody = followHeading(this.headingBody, headHeading, BODY_BAND, BODY_RATE, delta)
    drive.yaw = this.headingBody
    const inv = delta > 1e-4 ? 1 / delta : 0
    drive.vx = vx + px * inv
    drive.vz = vz + pz * inv
    drive.jump = jump && this.visible

    // Vignette follows the VIRTUAL motion (stick/smooth turn), not the user's own steps.
    const turning = !this.menuOpen && this.prefs.turnMode === 'smooth' ? Math.abs(turnX) : 0
    const target = Math.min(1, Math.max(stickSpeed, turning * 0.8)) * VIGNETTE_MAX
    this.vignetteLevel += (target - this.vignetteLevel) * (1 - Math.exp(-(target > this.vignetteLevel ? 12 : 5) * delta))
    this.vignetteMat.uniforms.uLevel.value = this.vignetteLevel
    this.vignette.visible = this.vignetteLevel > 0.01
  }

  private syncVoice(): void {
    const voice = getXrVoice()
    if (voice === this.shownVoice) return // a new object only when the HUD rendered
    const micChanged = voice.mic !== this.shownVoice?.mic
    this.shownVoice = voice
    this.voiceHud.update(voice)
    if (micChanged && this.menuOpen) this.redrawMenu()
  }

  /** After CharacterController.update: put the rig over the (collided) root, keep the panel/pose up to date. */
  afterPhysics(now: number): void {
    if (!this.session) return
    const { camera, localRoot } = this.host
    const o = rigOriginFor(localRoot.position.x, localRoot.position.z, camera.position.x, camera.position.z, this.rigYaw, this.s.origin)
    this.rig.position.set(o.x, localRoot.position.y, o.z)
    this.rig.rotation.set(0, this.rigYaw, 0)
    this.rig.updateMatrixWorld(true)

    if (this.frames > 1 && now - this.lastPoseAt >= POSE_INTERVAL_MS) {
      this.lastPoseAt = now
      this.sendPose()
    }
  }

  private sendPose(): void {
    const { camera, localRoot } = this.host
    const ry = this.host.heading()
    const rx = localRoot.position.x
    const rY = localRoot.position.y
    const rz = localRoot.position.z
    const s = this.s
    const point = (obj: THREE.Object3D, visible: boolean): PoseOut | null => {
      if (!visible) return null
      obj.matrixWorld.decompose(s.wp, s.q, s.one)
      const out = worldToAvatar(s.wp.x, s.wp.y, s.wp.z, s.q, rx, rY, rz, ry, { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 })
      return out
    }
    const head = point(camera, true)
    let left: PoseOut | null = null
    let right: PoseOut | null = null
    for (let i = 0; i < 2; i++) {
      const hd = this.hands[i].handedness
      if (hd === 'none') continue
      const p = point(this.grips[i], this.grips[i].visible)
      if (hd === 'left') left = p
      else right = p
    }
    this.host.sendPose({ active: true, head, left, right })
    this.sentPoses++
  }

  // --- input sources ------------------------------------------------------

  private onConnected(i: number, src: XRInputSource): void {
    const h = this.hands[i]
    h.source = src
    h.handedness = src.handedness === 'left' || src.handedness === 'right' ? src.handedness : 'none'
    // Tint left/right differently so a viewer of the local hands can tell them apart.
    const mat = (this.grips[i].children[0] as THREE.Mesh | undefined)?.material as THREE.MeshStandardMaterial | undefined
    if (mat) mat.color.set(h.handedness === 'left' ? 0x4c8dff : 0xff7a59)
  }

  private onDisconnected(i: number): void {
    const h = this.hands[i]
    h.source = null
    h.handedness = 'none'
  }

  private findSource(hand: Hand): XRInputSource | null {
    return hand.source
  }

  private rayOf(index: number, origin: THREE.Vector3, dir: THREE.Vector3): void {
    const g = this.rays[index]
    g.matrixWorld.decompose(origin, this.s.q, this.s.one)
    dir.set(0, 0, -1).applyQuaternion(this.s.q)
  }

  // --- teleport -----------------------------------------------------------

  private updateTeleport(moveY: number): void {
    const left = this.hands.find((h) => h.handedness === 'left') ?? this.hands[0]
    const pushing = -moveY > 0.55
    if (pushing) {
      this.aiming = true
      this.rayOf(left.index, this.s.v, this.s.dir)
      const res = aimTeleport(this.s.v, this.s.dir, this.host.groundAt, this.tpHit, this.arcPoints)
      this.tpValid = res.hit
      this.arcGeom.setDrawRange(0, res.count)
      ;(this.arcGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true
    } else if (this.aiming) {
      this.aiming = false
      if (this.tpValid) {
        // Land with the HEAD over the target (root is under the head), so
        // the user's offset inside the room does not skew the destination.
        this.host.teleport(this.tpHit.x, this.tpHit.y, this.tpHit.z)
      }
      this.tpValid = false
    }
  }

  private updateAimVisuals(): void {
    this.arcLine.visible = this.aiming
    this.marker.visible = this.aiming && this.tpValid
    if (this.marker.visible) this.marker.position.set(this.tpHit.x, this.tpHit.y + 0.02, this.tpHit.z)
    const mat = this.arcLine.material as THREE.LineBasicMaterial
    mat.color.set(this.tpValid ? 0x4cc3ff : 0xff5a5a)
  }

  // --- controllers' look --------------------------------------------------

  private buildControllerVisuals(): void {
    const body = new THREE.BoxGeometry(0.04, 0.04, 0.13)
    const ball = new THREE.SphereGeometry(0.03, 12, 10)
    const rayGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1.2)])
    const rayMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 })
    this.sharedGeoms.push(body, ball, rayGeom)
    this.sharedMats.push(rayMat)
    for (let i = 0; i < 2; i++) {
      const mat = new THREE.MeshStandardMaterial({ color: 0x9aa4b8, roughness: 0.6 })
      this.sharedMats.push(mat)
      const m = new THREE.Mesh(body, mat)
      m.position.z = 0.03
      const b = new THREE.Mesh(ball, mat)
      b.position.z = -0.04
      this.grips[i].add(m, b)
      const line = new THREE.Line(rayGeom, rayMat)
      this.rays[i].add(line)
      this.rayLines.push(line)
    }
  }

  // --- in-VR panel --------------------------------------------------------

  private buildMenuButtons(): MenuButton[] {
    const row = (y: number): { y: number; h: number } => ({ y, h: 64 })
    const r1 = row(90)
    const r2 = row(180)
    const r3 = row(270)
    const r4 = row(370)
    return [
      { id: 'move:smooth', x: 200, ...r1, w: 200, label: () => t('xr.menu.smooth'), active: () => this.prefs.moveMode === 'smooth' },
      { id: 'move:teleport', x: 420, ...r1, w: 200, label: () => t('xr.menu.teleport'), active: () => this.prefs.moveMode === 'teleport' },
      { id: 'turn:snap', x: 200, ...r2, w: 200, label: () => t('xr.menu.snap'), active: () => this.prefs.turnMode === 'snap' },
      { id: 'turn:smooth', x: 420, ...r2, w: 200, label: () => t('xr.menu.smooth'), active: () => this.prefs.turnMode === 'smooth' },
      { id: 'mic', x: 200, ...r3, w: 420, label: () => t('xr.menu.mic'), active: () => getXrVoice().mic === 'on' },
      { id: 'exit', x: 200, ...r4, w: 200, label: () => t('xr.exit'), active: () => false },
      { id: 'close', x: 420, ...r4, w: 200, label: () => t('xr.menu.close'), active: () => false },
    ]
  }

  private setMenu(open: boolean): void {
    this.menuOpen = open
    this.menuMesh.visible = open
    this.voiceHud.setMenuOpen(open)
    this.aiming = false
    if (!open) return
    // Float the panel ~1 m ahead of where the head faces, at chest-to-eye height, facing the user. It stays put in the world.
    const { camera } = this.host
    camera.updateWorldMatrix(true, false)
    camera.matrixWorld.decompose(this.s.wp, this.s.q, this.s.one)
    this.s.dir.set(0, 0, -1).applyQuaternion(this.s.q)
    this.s.dir.y = 0
    if (this.s.dir.lengthSq() < 1e-4) this.s.dir.set(0, 0, -1)
    this.s.dir.normalize()
    this.menuMesh.position.copy(this.s.wp).addScaledVector(this.s.dir, 1).setY(this.s.wp.y - 0.15)
    this.menuMesh.lookAt(this.s.wp.x, this.menuMesh.position.y, this.s.wp.z)
    this.menuMesh.updateMatrixWorld(true)
    this.redrawMenu()
  }

  private redrawMenu(): void {
    const ctx = this.menuCanvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, MENU_PX_W, MENU_PX_H)
    ctx.fillStyle = 'rgba(18,22,32,0.92)'
    ctx.beginPath()
    ctx.roundRect(0, 0, MENU_PX_W, MENU_PX_H, 28)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = 'bold 40px sans-serif'
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillText(t('xr.menu.title'), 28, 48)
    ctx.font = '30px sans-serif'
    ctx.fillStyle = '#c9d1e3'
    ctx.fillText(t('xr.menu.move'), 28, 122)
    ctx.fillText(t('xr.menu.turn'), 28, 212)
    ctx.textAlign = 'center'
    this.menuButtons.forEach((b, i) => {
      ctx.fillStyle = b.active() ? '#2f6fed' : i === this.menuHover ? '#46506b' : '#2a3247'
      ctx.beginPath()
      ctx.roundRect(b.x, b.y, b.w, b.h, 14)
      ctx.fill()
      if (i === this.menuHover) {
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 4
        ctx.stroke()
      }
      ctx.fillStyle = '#ffffff'
      ctx.font = '30px sans-serif'
      ctx.fillText(b.label(), b.x + b.w / 2, b.y + b.h / 2)
    })
    this.menuTex.needsUpdate = true
  }

  private updateMenuHover(): void {
    const s = this.s
    let hover = -1
    for (const hand of this.hands) {
      if (hand.handedness === 'none') continue
      this.rayOf(hand.index, s.ray.ray.origin, s.ray.ray.direction)
      const hit = s.ray.intersectObject(this.menuMesh, false)[0]
      if (!hit?.uv) continue
      const px = hit.uv.x * MENU_PX_W
      const py = (1 - hit.uv.y) * MENU_PX_H
      hover = this.menuButtons.findIndex((b) => px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h)
      if (hover >= 0) break
    }
    if (hover !== this.menuHover) {
      this.menuHover = hover
      this.redrawMenu()
    }
  }

  private activateMenuButton(i: number): void {
    switch (this.menuButtons[i]?.id) {
      case 'move:smooth': this.setMoveMode('smooth'); break
      case 'move:teleport': this.setMoveMode('teleport'); break
      case 'turn:snap': this.setTurnMode('snap'); break
      case 'turn:smooth': this.setTurnMode('smooth'); break
      case 'mic': toggleMicFromXr(); break
      case 'close': this.setMenu(false); break
      case 'exit': this.exit(); break
    }
  }
}
