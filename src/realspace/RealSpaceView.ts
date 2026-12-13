import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { inspectAvatarUsage } from '../avatar/share'
import { libraryTermsByChecksum, sha256Hex, vrmBytesByChecksum } from '../interop/vrmLibrary'
import { NpcView, stepYawTowards } from '../world/NpcView'
import { MarkerDetector } from './markerDetector'
import { estimateMarkerPose, focalLengthPx, PoseSmoother, type CameraPose, type MarkerCorners } from './markerPose'
import type { createResidentController, ResidentSnapshot } from './residentPort'
import { SPOTS } from './room'
import { MarkerTracking, type TrackingStatus } from './tracking'
import { XR_UNIT_METRES, XrPlacement, type XrStatus } from './webxr'

type Resident = { id: string; name: string; vrmChecksum?: string }
type AvatarNote = 'missing' | 'usage' | 'invalid' | null
type Callbacks = {
  tracking: (status: TrackingStatus) => void
  avatar: (note: AvatarNote) => void
  cameraFailed: () => void
  rendererFailed: () => void
  xrStatus: (status: XrStatus) => void
  xrEnded: () => void
}

const SIMPLE_BACKGROUND = new THREE.Color(0x242937)
const SIMPLE_TARGET = new THREE.Vector3(0, 0.55, 0)
const SIMPLE_DIRECTION = new THREE.Vector3(2.6, 3.6, 5.8).normalize()
const DETECT_INTERVAL_MS = 1000 / 18

function addMesh(parent: THREE.Group, geometry: THREE.BufferGeometry, color: number, x: number, y: number, z: number) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness: 0.85 }))
  mesh.position.set(x, y, z)
  parent.add(mesh)
  return mesh
}

function createFurniture() {
  const furniture = new THREE.Group()
  const { seat, lamp } = SPOTS
  addMesh(furniture, new THREE.CylinderGeometry(0.38, 0.41, 0.09, 32), 0x714b3d, seat.x, 0.045, seat.z - 0.52)
  const cushion = addMesh(furniture, new THREE.SphereGeometry(1, 24, 12), 0xd08763, seat.x, 0.115, seat.z - 0.52)
  cushion.scale.set(0.37, 0.1, 0.35)

  const x = lamp.x + 0.36
  const z = lamp.z - 0.37
  addMesh(furniture, new THREE.CylinderGeometry(0.19, 0.22, 0.07, 24), 0x655050, x, 0.035, z)
  addMesh(furniture, new THREE.CylinderGeometry(0.035, 0.046, 1.17, 16), 0x655050, x, 0.62, z)
  const shade = addMesh(furniture, new THREE.CylinderGeometry(0.145, 0.3, 0.31, 32), 0xffca81, x, 1.25, z)
  shade.material.emissive.setHex(0xff9f46)
  shade.material.emissiveIntensity = 0.23
  const light = new THREE.PointLight(0xffc681, 3, 3)
  light.position.set(x, 1.08, z)
  furniture.add(light)
  return { furniture, light }
}

function makeContactShadow() {
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.82), new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: `varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `varying vec2 vUv;
      void main() {
        float opacity = 0.33 * (1.0 - smoothstep(0.09, 0.5, length(vUv - 0.5)));
        gl_FragColor = vec4(0.05, 0.04, 0.06, opacity);
      }`,
  }))
  shadow.rotation.x = -Math.PI / 2
  return shadow
}

export type RealSpaceReadout = {
  residentPosition: { x: number; y: number; z: number } | null
  cameraPosition: { x: number; y: number; z: number } | null
  composited: boolean
  residentUuid: string | null
  /** WebXR only: the room's origin in the session's space, in metres. */
  roomOrigin: { x: number; y: number; z: number } | null
}

export class RealSpaceView {
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera(49, 1, 0.025, 80)
  private readonly arCamera = new THREE.PerspectiveCamera(49, 1, 0.025, 80)
  private readonly xrCamera = new THREE.PerspectiveCamera(60, 1, 0.03, 30)
  /** Everything in the room. Room coordinates are its local ones in every view. */
  private readonly roomRoot = new THREE.Group()
  private readonly lampLight: THREE.PointLight
  private readonly reticle: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>
  private xrSession: XRSession | null = null
  private xrPlacement: XrPlacement | null = null
  private xrStatus: XrStatus = 'searching'
  private readonly furniture: THREE.Group
  private readonly floor: THREE.Mesh
  private readonly shadow: ReturnType<typeof makeContactShadow>
  private readonly controls: OrbitControls
  private readonly observer: ResizeObserver
  private detector: MarkerDetector | null = null
  private readonly frameCanvas = document.createElement('canvas')
  private readonly frameContext = this.frameCanvas.getContext('2d', { willReadFrequently: true })
  private readonly tracking = new MarkerTracking()
  private readonly smoother = new PoseSmoother()
  private lastPose: CameraPose | undefined
  private trackingStatus: TrackingStatus = 'searching'
  private view: ResidentSnapshot['view'] = 'idle'
  private npc: NpcView | null = null
  private residentId: string | null = null
  private checksum: string | undefined
  private avatarLoad: AbortController | null = null
  private displayHeading = 0
  private wasWalking = false
  private frame = 0
  private lastFrame: number | null = null
  private lastDetection = -Infinity
  private lastVideoTime = -1
  private videoWidth = 0
  private videoHeight = 0
  private width = 1
  private height = 1
  private composited = false
  private disposed = false
  private readonly canvas: HTMLCanvasElement
  private readonly video: HTMLVideoElement
  private readonly room: ReturnType<typeof createResidentController>
  private readonly callbacks: Callbacks

  constructor(canvas: HTMLCanvasElement, video: HTMLVideoElement, room: ReturnType<typeof createResidentController>, callbacks: Callbacks) {
    this.canvas = canvas
    this.video = video
    this.room = room
    this.callbacks = callbacks
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))

    const { furniture, light } = createFurniture()
    this.furniture = furniture
    this.lampLight = light
    this.floor = addMesh(this.furniture, new THREE.BoxGeometry(4.25, 0.12, 3.65), 0xa29588, 0, -0.06, 0)
    this.shadow = makeContactShadow()
    this.reticle = new THREE.Mesh(
      new THREE.RingGeometry(0.035, 0.042, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 }),
    )
    this.reticle.visible = false
    this.roomRoot.add(this.shadow, this.furniture)
    this.scene.add(this.roomRoot, this.reticle, new THREE.HemisphereLight(0xfff3e6, 0x858cae, 2))
    const key = new THREE.DirectionalLight(0xfff7e9, 2)
    key.position.set(-3, 6, 3)
    this.scene.add(key)

    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.target.copy(SIMPLE_TARGET)
    this.controls.enableDamping = true
    this.controls.enablePan = false
    this.controls.minDistance = 2.5
    this.controls.maxDistance = 32
    this.controls.maxPolarAngle = Math.PI * 0.48
    this.controls.enabled = false
    this.resize()
    this.camera.position.copy(SIMPLE_DIRECTION).multiplyScalar(2.55 / (Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * Math.min(1, this.camera.aspect)))
      .add(SIMPLE_TARGET)
    this.controls.update()
    this.observer = new ResizeObserver(this.resize)
    this.observer.observe(canvas)
    canvas.addEventListener('webglcontextlost', callbacks.rendererFailed)
    this.frame = requestAnimationFrame(this.renderFrame)
  }

  setResident({ id, name, vrmChecksum }: Resident): void {
    if (this.npc && this.residentId === id) {
      this.npc.setName(name)
      if (this.checksum === vrmChecksum) return
      this.npc.clearVrm()
    } else {
      this.removeNpc()
      this.npc = new NpcView(name, 0.32)
      this.residentId = id
      const { x, z, spot } = this.room.room
      this.displayHeading = spot ? SPOTS[spot].heading : 0
      this.wasWalking = false
      this.npc.root.position.set(x, 0, z)
      this.npc.root.rotation.y = this.displayHeading
      this.npc.setRestHeading(this.displayHeading)
      this.roomRoot.add(this.npc.root)
    }

    this.avatarLoad?.abort()
    this.avatarLoad = null
    this.checksum = vrmChecksum
    this.callbacks.avatar(null)
    if (!vrmChecksum) return
    const load = new AbortController()
    this.avatarLoad = load
    void this.loadAvatar(this.npc, vrmChecksum, load.signal)
  }

  private async loadAvatar(npc: NpcView, checksum: string, signal: AbortSignal): Promise<void> {
    let note: AvatarNote = null
    try {
      const bytes = await vrmBytesByChecksum(checksum)
      if (signal.aborted) return
      if (!bytes) {
        note = 'missing'
      } else {
        const usage = await inspectAvatarUsage(bytes, { libraryTerms: libraryTermsByChecksum, sha256: sha256Hex })
        if (usage.selfUse !== 'allow') note = 'usage'
        else if (!await npc.loadVrm(bytes, { localOnly: true, signal })) note = 'invalid'
      }
    } catch {
      note = 'invalid'
    }
    if (!signal.aborted) this.callbacks.avatar(note)
  }

  setView(view: ResidentSnapshot['view']): void {
    if (this.view === view) return
    if (this.view === 'xr') this.leaveXr()
    this.view = view
    this.controls.enabled = view === 'simple'
    this.floor.visible = view === 'simple'
    this.scene.background = view === 'simple' ? SIMPLE_BACKGROUND : null
    this.resetTracking()
    this.videoWidth = 0
    this.videoHeight = 0
    this.clear()
    this.room.setView(view)
  }

  readout(): RealSpaceReadout {
    const position = this.npc?.root.position
    const camera = this.view === 'ar' ? this.arCamera : this.camera
    const { x, y, z } = this.view === 'xr' ? this.roomRoot.worldToLocal(this.xrCamera.position.clone()) : camera.position
    const origin = this.roomRoot.position
    return {
      residentPosition: position ? { x: position.x, y: position.y, z: position.z } : null,
      cameraPosition: this.view === 'idle' ? null : { x, y, z },
      composited: this.composited,
      residentUuid: this.npc?.root.uuid ?? null,
      roomOrigin: this.view === 'xr' && this.roomRoot.visible ? { x: origin.x, y: origin.y, z: origin.z } : null,
    }
  }

  /** Shows the room through an immersive-ar session. Rejects if the session cannot be used. */
  async enterXr(session: XRSession): Promise<void> {
    const { xr } = this.renderer
    this.setView('xr')
    this.xrSession = session
    this.xrStatus = 'searching'
    this.callbacks.xrStatus('searching')
    this.roomRoot.visible = false
    this.lastFrame = null
    xr.enabled = true
    xr.setReferenceSpaceType('local')
    this.renderer.setAnimationLoop(this.renderXrFrame)
    await xr.setSession(session)
    const stillOpen = () => this.xrSession === session && !this.disposed
    if (!stillOpen()) throw new Error('The AR session was closed')
    // Added after three.js's own listener, which restores the canvas first.
    session.addEventListener('end', this.onXrEnd)
    const placement = await XrPlacement.create(session, xr.getReferenceSpace()!)
    if (!stillOpen()) {
      placement.dispose()
      throw new Error('The AR session was closed')
    }
    this.xrPlacement = placement
  }

  placeAgain(): void {
    this.xrPlacement?.placeAgain()
  }

  private onXrEnd = () => {
    if (!this.xrSession) return
    this.leaveXr()
    this.callbacks.xrEnded()
  }

  private leaveXr(): Promise<void> {
    const session = this.xrSession
    this.xrSession = null
    this.xrPlacement?.dispose()
    this.xrPlacement = null
    this.reticle.visible = false
    this.roomRoot.visible = true
    this.placeRoom(null)
    this.lastFrame = null
    const restore = () => {
      if (this.xrSession) return
      this.renderer.setAnimationLoop(null)
      this.renderer.xr.enabled = false
      if (!this.disposed) this.resize()
    }
    // end() rejects when the device has ended the session already.
    return (session?.end() ?? Promise.resolve()).then(restore, restore)
  }

  private placeRoom(place: THREE.Matrix4 | null): void {
    const { position, quaternion, scale: size } = this.roomRoot
    const scale = place ? XR_UNIT_METRES : 1
    ;(place ?? new THREE.Matrix4()).decompose(position, quaternion, size)
    size.setScalar(scale)
    // Lights ignore the scale of their parents.
    this.lampLight.distance = 3 * scale
    this.lampLight.intensity = 3 * scale * scale
  }

  private renderXrFrame = (now: number, frame?: XRFrame) => {
    if (this.view !== 'xr' || !frame) return
    const delta = this.lastFrame === null ? 0 : Math.min(0.1, Math.max(0, now - this.lastFrame) / 1000)
    this.lastFrame = now
    const state = this.xrPlacement?.update(frame)
    const status = state?.status ?? 'searching'
    if (status !== this.xrStatus) {
      this.xrStatus = status
      this.callbacks.xrStatus(status)
    }
    this.room.setView('xr', status === 'tracking')

    this.reticle.visible = !!state?.surface
    if (state?.surface) this.reticle.position.copy(state.surface)
    this.roomRoot.visible = !!state?.room
    if (state?.room && state.viewer) {
      // A VRM's hair and clothes move in world units, so the resident is stepped
      // at its usual size and only then put on the desk.
      this.placeRoom(null)
      this.roomRoot.updateMatrixWorld(true)
      const viewer = state.viewer.clone().applyMatrix4(state.room.clone().invert()).divideScalar(XR_UNIT_METRES)
      this.stepRoom(this.composited ? delta : 0, viewer)
      this.placeRoom(state.room)
    }
    this.renderer.render(this.scene, this.xrCamera)
    this.composited = this.roomRoot.visible
  }

  private resize = () => {
    if (this.renderer.xr.isPresenting) return
    this.width = Math.max(1, this.canvas.clientWidth)
    this.height = Math.max(1, this.canvas.clientHeight)
    this.renderer.setSize(this.width, this.height, false)
    this.camera.aspect = this.width / this.height
    this.camera.updateProjectionMatrix()
    this.updateArProjection()
  }

  private updateArProjection(): void {
    if (!this.videoWidth || !this.videoHeight) return
    const { near, far } = this.arCamera
    const scale = Math.max(this.width / this.videoWidth, this.height / this.videoHeight)
    // CSS cover crops equal margins on opposite sides of the video. Convert
    // the visible rectangle back to source pixels to build the same frustum.
    const x = (this.videoWidth - this.width / scale) / 2
    const y = (this.videoHeight - this.height / scale) / 2
    const unit = near / focalLengthPx(this.videoWidth, this.videoHeight)
    const left = (x - this.videoWidth / 2) * unit
    const top = (this.videoHeight / 2 - y) * unit
    this.arCamera.projectionMatrix.makePerspective(left, -left, top, -top, near, far)
    this.arCamera.projectionMatrixInverse.copy(this.arCamera.projectionMatrix).invert()
  }

  private resetTracking(): void {
    this.tracking.reset()
    this.trackingStatus = 'searching'
    this.callbacks.tracking('searching')
    this.lastDetection = -Infinity
    this.lastVideoTime = -1
    this.smoother.reset()
    this.lastPose = undefined
    this.frameCanvas.width = 0
    this.frameCanvas.height = 0
  }

  private trackFrame(now: number): boolean {
    const { videoWidth, videoHeight, currentTime, readyState } = this.video
    if (videoWidth !== this.videoWidth || videoHeight !== this.videoHeight) {
      this.resetTracking()
      this.videoWidth = videoWidth
      this.videoHeight = videoHeight
      this.updateArProjection()
    }

    let status = this.tracking.update(now)
    if (status === 'lost' && this.trackingStatus !== 'lost') {
      this.smoother.reset()
      this.lastPose = undefined
    }
    if (videoWidth && videoHeight && readyState >= 2 && currentTime !== this.lastVideoTime && now - this.lastDetection >= DETECT_INTERVAL_MS) {
      this.lastDetection = now
      this.lastVideoTime = currentTime
      const pose = this.detectPose(videoWidth, videoHeight)
      status = this.tracking.update(now, pose !== null)
      if (pose) {
        this.lastPose = pose
        if (status === 'tracking') {
          const smoothed = this.smoother.update(pose)
          this.arCamera.position.copy(smoothed.position)
          this.arCamera.quaternion.copy(smoothed.quaternion)
          this.arCamera.updateMatrixWorld()
        }
      }
    }

    if (status !== this.trackingStatus) {
      this.trackingStatus = status
      this.callbacks.tracking(status)
    }
    this.room.setView('ar', status === 'tracking')
    return status === 'tracking'
  }

  private detectPose(videoWidth: number, videoHeight: number): CameraPose | null {
    if (!this.frameContext) throw new Error('Camera frame canvas unavailable')
    this.detector ??= new MarkerDetector()
    const scale = Math.min(1, 640 / Math.max(videoWidth, videoHeight))
    const width = Math.max(1, Math.round(videoWidth * scale))
    const height = Math.max(1, Math.round(videoHeight * scale))
    if (this.frameCanvas.width !== width) this.frameCanvas.width = width
    if (this.frameCanvas.height !== height) this.frameCanvas.height = height
    this.frameContext.drawImage(this.video, 0, 0, width, height)
    const corners = this.detector.detect(this.frameContext.getImageData(0, 0, width, height))
    if (!corners) return null
    const imageWidth = videoWidth * scale
    const imageHeight = videoHeight * scale
    const sourcePoint = ({ x, y }: MarkerCorners[number]) => ({ x: x * imageWidth / width, y: y * imageHeight / height })
    const normalized: MarkerCorners = [sourcePoint(corners[0]), sourcePoint(corners[1]), sourcePoint(corners[2]), sourcePoint(corners[3])]
    return estimateMarkerPose(normalized, imageWidth, imageHeight, focalLengthPx(imageWidth, imageHeight), this.lastPose)
  }

  private renderFrame = (now: number) => {
    this.frame = requestAnimationFrame(this.renderFrame)
    // An AR session runs on its own frames and clock.
    if (this.view === 'xr' || this.renderer.xr.isPresenting) return
    const delta = this.lastFrame === null ? 0 : Math.min(0.1, Math.max(0, now - this.lastFrame) / 1000)
    this.lastFrame = now
    if (this.view === 'idle') return

    let camera = this.camera
    if (this.view === 'ar') {
      try {
        if (!this.trackFrame(now)) {
          this.clear()
          return
        }
      } catch {
        this.callbacks.cameraFailed()
        return
      }
      camera = this.arCamera
    } else {
      this.controls.update()
    }

    this.stepRoom(this.composited ? delta : 0, camera.position)
    this.renderer.render(this.scene, camera)
    this.composited = true
  }

  /** Advances the resident. `viewer` is in room coordinates. */
  private stepRoom(step: number, viewer: THREE.Vector3): void {
    const room = this.room.step(step)
    if (this.npc) {
      const { root } = this.npc
      root.position.set(room.x, 0, room.z)
      this.shadow.position.set(room.x, 0.006, room.z)
      if (room.spot) this.npc.setRestHeading(SPOTS[room.spot].heading)
      else if (this.wasWalking && room.status === 'waiting') this.npc.setRestHeading(this.displayHeading)
      this.wasWalking = room.status === 'walking'
      this.displayHeading = this.npc.update(step, [viewer]) ?? this.displayHeading
      root.rotation.y = stepYawTowards(root.rotation.y, this.displayHeading, step)
    }
  }

  private clear(): void {
    this.renderer.setClearColor(0x000000, 0)
    this.renderer.clear()
    this.composited = false
  }

  private removeNpc(): void {
    this.avatarLoad?.abort()
    if (!this.npc) return
    this.npc.root.removeFromParent()
    this.npc.dispose()
    this.npc = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const leaving = this.leaveXr()
    cancelAnimationFrame(this.frame)
    this.observer.disconnect()
    this.canvas.removeEventListener('webglcontextlost', this.callbacks.rendererFailed)
    this.controls.dispose()
    this.removeNpc()
    this.furniture.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose()
        object.material.dispose()
      }
    })
    this.shadow.geometry.dispose()
    this.shadow.material.dispose()
    this.reticle.geometry.dispose()
    this.reticle.material.dispose()
    this.scene.clear()
    this.frameCanvas.width = 0
    this.frameCanvas.height = 0
    this.detector = null
    // three.js still restores its state when the session ends.
    void leaving.then(() => {
      this.renderer.dispose()
      this.renderer.forceContextLoss()
    })
  }
}
