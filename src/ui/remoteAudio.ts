// Plays remote peers' voice tracks, spatialised.
//
//   MediaStream -> MediaStreamAudioSourceNode -+-> AnalyserNode            (speaking; before the gain)
//                                              +-> GainNode -> PannerNode -> listener input
//
// The listener input is the three AudioListener's master gain, so voices follow
// the camera/headset with no extra bookkeeping. Chrome only feeds a remote
// WebRTC stream into Web Audio if it is ALSO attached to a media element, so
// every peer keeps a hidden element — muted while the graph plays (never
// double-play). If Web Audio is missing or throws, the element plays alone with
// element.volume/muted instead.
import { vrsnsDebug } from '../lib/debugHook'
import {
  SpeakingGate,
  VOICE_FALLOFF,
  effectiveGain,
  rms,
} from '../voice/voiceMath'
import { getVoiceSetting, setVoiceSetting } from '../voice/voiceSettings'

type Vec3 = { x: number; y: number; z: number }
export type VoiceEnv = {
  /** The shared context and the node every voice joins; null when Web Audio is unavailable. */
  audio: () => { context: AudioContext; input: AudioNode } | null
  position: (id: string) => Vec3 | null
}

type Graph = {
  context: AudioContext
  nodes: AudioNode[]
  analyser: AnalyserNode
  gain: GainNode
  panner: PannerNode
  buf: Float32Array<ArrayBuffer>
}

type Entry = {
  el: HTMLAudioElement
  media: MediaStream | MediaStreamTrack
  graph: Graph | null
  gate: SpeakingGate
  level: number
  pos: Vec3 | null
  untrack: () => void
}

/** Positions are pushed at ~25 Hz; speaking is sampled every 3rd tick (~8 Hz, under the 15 Hz budget). */
const TICK_MS = 40
const LEVEL_EVERY = 3
/** Samples per reading: ~85 ms at 48 kHz, most of the gap between readings, so a short "yes" cannot fall between two. */
const LEVEL_WINDOW = 4096
/** Panner position glide, so a 10 Hz network position does not zipper. */
const POS_TAU = 0.06
const GAIN_TAU = 0.02

export type VoiceSnapshot = { blocked: boolean; selfSpeaking: boolean; voices: Record<string, { speaking: boolean }> }

export class RemoteAudioSink {
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private ticks = 0
  private playBlocked = false
  private blocked = false
  private selfSpeaking = false
  private local: { nodes: AudioNode[]; analyser: AnalyserNode; buf: Float32Array<ArrayBuffer>; stream: MediaStream } | null = null
  private localGate = new SpeakingGate()
  private context: AudioContext | null = null
  private disposed = false
  private readonly onGesture = () => this.resume()
  private readonly onState = () => this.refreshBlocked()

  private env: VoiceEnv
  private now: () => number

  // (No parameter properties: tsconfig's erasableSyntaxOnly forbids them.)
  constructor(env: VoiceEnv, now: () => number = () => performance.now()) {
    this.env = env
    this.now = now
    if (typeof window !== 'undefined') {
      // Autoplay policy: an AudioContext starts suspended until the page has
      // seen a gesture, so the first tap/key anywhere retries.
      for (const type of GESTURES) window.addEventListener(type, this.onGesture, true)
    }
  }

  /** Called whenever anything the HUD shows changes (never per frame). */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  snapshot(): VoiceSnapshot {
    const voices: VoiceSnapshot['voices'] = {}
    for (const [id, e] of this.entries) voices[id] = { speaking: e.gate.speaking }
    return { blocked: this.blocked, selfSpeaking: this.selfSpeaking, voices }
  }

  set(peerId: string, media: MediaStreamTrack | MediaStream | null): void {
    if (this.disposed) return
    if (!media) {
      this.remove(peerId)
      return
    }
    let e = this.entries.get(peerId)
    if (e && sameMedia(e.media, media)) {
      this.play(e.el)
      return
    }
    if (e) this.teardown(e) // track replaced: never keep the old graph/listeners
    const el = e?.el ?? this.makeElement()
    const stream = media instanceof MediaStream ? media : new MediaStream([media])
    e = { el, media, graph: null, gate: e?.gate ?? new SpeakingGate(), level: 0, pos: null, untrack: () => {} }
    e.gate.reset()
    this.entries.set(peerId, e)
    el.srcObject = stream
    e.graph = this.buildGraph(peerId, stream)
    this.applySetting(peerId, e)
    e.untrack = this.watchTracks(peerId, e, stream)
    this.play(el)
    this.ensureTimer()
    this.refreshBlocked()
    this.emit()
  }

  remove(peerId: string): void {
    const e = this.entries.get(peerId)
    if (!e) return
    this.teardown(e)
    e.el.remove()
    this.entries.delete(peerId)
    this.stopTimerIfIdle()
    this.refreshBlocked()
    this.emit()
  }

  setVolume(peerId: string, volume: number): void {
    setVoiceSetting(peerId, { volume })
    this.afterSettingChange(peerId)
  }

  setMuted(peerId: string, muted: boolean): void {
    setVoiceSetting(peerId, { muted })
    this.afterSettingChange(peerId)
  }

  /** Starts (or retries) audio; safe to call from any user gesture. */
  resume(): void {
    if (this.disposed) return
    const ctx = this.context
    if (ctx && ctx.state !== 'running') void ctx.resume().then(this.onState, this.onState)
    for (const e of this.entries.values()) this.play(e.el)
  }

  /** Watches our own mic so the HUD can show "you are speaking". Null stops it. */
  setLocalMic(stream: MediaStream | null): void {
    if (this.disposed || this.local?.stream === stream) return
    this.dropLocal()
    if (!stream || stream.getAudioTracks().length === 0) return
    const env = this.env.audio()
    if (!env) return
    const nodes: AudioNode[] = []
    try {
      const src = env.context.createMediaStreamSource(stream)
      nodes.push(src)
      const analyser = env.context.createAnalyser()
      analyser.fftSize = LEVEL_WINDOW
      nodes.push(analyser)
      src.connect(analyser) // deliberately not connected onward: we must never hear ourselves
      this.local = { nodes, analyser, buf: new Float32Array(analyser.fftSize), stream }
      this.adopt(env.context)
      this.ensureTimer()
    } catch (err) {
      console.debug('[voice] local analyser failed', err)
      disconnectAll(nodes)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (typeof window !== 'undefined') {
      for (const type of GESTURES) window.removeEventListener(type, this.onGesture, true)
    }
    for (const id of [...this.entries.keys()]) {
      const e = this.entries.get(id)!
      this.teardown(e)
      e.el.remove()
    }
    this.entries.clear()
    this.dropLocal()
    this.context?.removeEventListener?.('statechange', this.onState)
    this.context = null
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.listeners.clear()
  }

  /** window.__vrsnsDebug.voice, only wired up under ?debug. */
  debugState() {
    const peers: Record<string, unknown> = {}
    for (const [id, e] of this.entries) {
      const s = getVoiceSetting(id)
      peers[id] = {
        gain: effectiveGain(s.volume, s.muted),
        muted: s.muted,
        speaking: e.gate.speaking,
        level: e.level,
        position: e.pos ? [e.pos.x, e.pos.y, e.pos.z] : null,
        hasTrack: this.hasLiveTrack(e),
        spatial: e.graph !== null,
      }
    }
    return { context: this.context?.state ?? 'none', peers, selfSpeaking: this.selfSpeaking }
  }

  // --- internals -------------------------------------------------------------

  private makeElement(): HTMLAudioElement {
    const el = document.createElement('audio')
    el.autoplay = true
    el.style.display = 'none'
    document.body.appendChild(el)
    return el
  }

  private play(el: HTMLAudioElement): void {
    const p = el.play() as Promise<void> | undefined
    p?.then(
      () => {
        if (!this.playBlocked) return
        this.playBlocked = [...this.entries.values()].some((e) => e.el.paused)
        this.refreshBlocked()
      },
      () => {
        this.playBlocked = true
        this.refreshBlocked()
      },
    )
  }

  private buildGraph(id: string, stream: MediaStream): Graph | null {
    const env = this.env.audio()
    if (!env) return null
    const { context, input } = env
    const nodes: AudioNode[] = []
    try {
      const src = context.createMediaStreamSource(stream)
      nodes.push(src)
      const analyser = context.createAnalyser()
      analyser.fftSize = LEVEL_WINDOW
      nodes.push(analyser)
      const gain = context.createGain()
      nodes.push(gain)
      const panner = context.createPanner()
      nodes.push(panner)
      panner.panningModel = 'HRTF'
      panner.distanceModel = 'linear'
      panner.refDistance = VOICE_FALLOFF.refDistance
      panner.maxDistance = VOICE_FALLOFF.maxDistance
      panner.rolloffFactor = VOICE_FALLOFF.rolloffFactor
      src.connect(analyser) // before the gain: a locally muted friend still shows as speaking
      src.connect(gain)
      gain.connect(panner)
      panner.connect(input)
      this.adopt(context)
      return { context, nodes, analyser, gain, panner, buf: new Float32Array(analyser.fftSize) }
    } catch (err) {
      console.debug('[voice] spatial graph failed for', id, '- using plain playback', err)
      disconnectAll(nodes)
      return null
    }
  }

  private adopt(context: AudioContext): void {
    if (this.context === context) return
    this.context?.removeEventListener?.('statechange', this.onState)
    this.context = context
    context.addEventListener?.('statechange', this.onState)
    // The click that joined the room usually came before this context was ours to resume.
    if (context.state !== 'running') void context.resume().then(this.onState, this.onState)
  }

  /** Applies volume/mute to whichever path is playing. */
  private applySetting(id: string, e: Entry): void {
    const s = getVoiceSetting(id)
    const g = effectiveGain(s.volume, s.muted)
    if (e.graph) {
      e.el.muted = true
      e.graph.gain.gain.setTargetAtTime(g, e.graph.context.currentTime, GAIN_TAU)
    } else {
      e.el.muted = s.muted
      e.el.volume = Math.min(1, s.volume) // an element cannot boost above 100 %
    }
  }

  private afterSettingChange(id: string): void {
    const e = this.entries.get(id)
    if (e) this.applySetting(id, e)
    this.emit()
  }

  private hasLiveTrack(e: Entry): boolean {
    const tracks = e.media instanceof MediaStream ? e.media.getAudioTracks() : [e.media]
    return tracks.some((t) => t.readyState === 'live')
  }

  /** track mute/unmute/ended: a muted remote must not look like it is speaking; an ended one is gone. */
  private watchTracks(id: string, e: Entry, stream: MediaStream): () => void {
    const tracks = stream.getAudioTracks()
    const onMute = () => {
      if (!e.gate.speaking) return
      e.gate.reset()
      this.emit()
    }
    const onUnmute = () => {
      this.play(e.el)
      void this.context?.resume?.()
    }
    const onEnded = () => {
      if (this.entries.get(id) === e && !this.hasLiveTrack(e)) this.remove(id)
    }
    for (const t of tracks) {
      t.addEventListener('mute', onMute)
      t.addEventListener('unmute', onUnmute)
      t.addEventListener('ended', onEnded)
    }
    return () => {
      for (const t of tracks) {
        t.removeEventListener('mute', onMute)
        t.removeEventListener('unmute', onUnmute)
        t.removeEventListener('ended', onEnded)
      }
    }
  }

  private teardown(e: Entry): void {
    e.untrack()
    if (e.graph) disconnectAll(e.graph.nodes)
    e.graph = null
    e.el.srcObject = null
    e.el.muted = true
  }

  private refreshBlocked(): void {
    const suspended = this.context !== null && this.context.state !== 'running'
    const next = this.entries.size > 0 && (suspended || this.playBlocked)
    if (next === this.blocked) return
    this.blocked = next
    this.emit()
  }

  private ensureTimer(): void {
    if (this.timer === null) this.timer = setInterval(() => this.tick(), TICK_MS)
  }

  private stopTimerIfIdle(): void {
    if (this.timer !== null && this.entries.size === 0 && !this.local) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private tick(): void {
    const sampleLevels = ++this.ticks % LEVEL_EVERY === 0
    let changed = false
    const now = this.now()
    for (const [id, e] of this.entries) {
      const g = e.graph
      if (!g) continue
      this.pushPosition(id, e, g)
      if (!sampleLevels) continue
      g.analyser.getFloatTimeDomainData(g.buf)
      e.level = rms(g.buf)
      const was = e.gate.speaking
      if (e.gate.update(e.level, now) !== was) changed = true
    }
    if (sampleLevels && this.local) {
      this.local.analyser.getFloatTimeDomainData(this.local.buf)
      const was = this.selfSpeaking
      this.selfSpeaking = this.localGate.update(rms(this.local.buf), now)
      if (was !== this.selfSpeaking) changed = true
    }
    if (changed) this.emit()
  }

  /** Smoothly moves the panner to the peer's current eye position. */
  private pushPosition(id: string, e: Entry, g: Graph): void {
    const p = this.env.position(id)
    if (!p) return
    e.pos = p
    const t = g.context.currentTime
    const pn = g.panner
    if (pn.positionX) {
      pn.positionX.setTargetAtTime(p.x, t, POS_TAU)
      pn.positionY.setTargetAtTime(p.y, t, POS_TAU)
      pn.positionZ.setTargetAtTime(p.z, t, POS_TAU)
    } else pn.setPosition(p.x, p.y, p.z)
  }

  private dropLocal(): void {
    if (this.local) disconnectAll(this.local.nodes)
    this.local = null
    this.localGate.reset()
    if (this.selfSpeaking) {
      this.selfSpeaking = false
      this.emit()
    }
    this.stopTimerIfIdle()
  }

  private emit(): void {
    for (const fn of [...this.listeners]) fn()
  }
}

const GESTURES = ['pointerdown', 'keydown', 'touchend', 'click'] as const

function sameMedia(a: MediaStream | MediaStreamTrack, b: MediaStream | MediaStreamTrack): boolean {
  if (a === b) return true
  const track = (m: MediaStream | MediaStreamTrack) => (m instanceof MediaStream ? m.getAudioTracks()[0] : m)
  return track(a) !== undefined && track(a) === track(b)
}

function disconnectAll(nodes: AudioNode[]): void {
  for (const n of nodes) {
    try {
      n.disconnect()
    } catch {
      // already disconnected
    }
  }
}

/** ?debug only: mirrors the sink onto window.__vrsnsDebug.voice (debugHook.ts's type is not ours to edit). */
export function attachVoiceDebug(sink: RemoteAudioSink): () => void {
  const bag = vrsnsDebug as unknown as { voice?: unknown } | null
  if (!bag) return () => {}
  Object.defineProperty(bag, 'voice', { get: () => sink.debugState(), configurable: true, enumerable: true })
  return () => {
    delete bag.voice
  }
}
