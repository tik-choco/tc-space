import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteAudioSink, type VoiceEnv } from './remoteAudio'
import { VOICE_FALLOFF } from '../voice/voiceMath'
import { clearVoiceSettings } from '../voice/voiceSettings'

// Just enough Web Audio / DOM to observe the graph without a browser.
class Param {
  value = 0
  setTargetAtTime(v: number) {
    this.value = v
  }
}
class Node {
  out: Node[] = []
  disconnects = 0
  connect(n: Node) {
    this.out.push(n)
    return n
  }
  disconnect() {
    this.out = []
    this.disconnects++
  }
}
class Analyser extends Node {
  fftSize = 0
  level = 0
  getFloatTimeDomainData(buf: Float32Array) {
    buf.fill(this.level)
  }
}
class Gain extends Node {
  gain = new Param()
}
class Panner extends Node {
  positionX = new Param()
  positionY = new Param()
  positionZ = new Param()
  panningModel = ''
  distanceModel = ''
  refDistance = 0
  maxDistance = 0
  rolloffFactor = 0
}
class Ctx {
  state = 'running'
  currentTime = 0
  analysers: Analyser[] = []
  gains: Gain[] = []
  panners: Panner[] = []
  sources: Node[] = []
  failSource = false
  private handlers = new Set<() => void>()
  createMediaStreamSource() {
    if (this.failSource) throw new Error('no audio tracks')
    const n = new Node()
    this.sources.push(n)
    return n
  }
  createAnalyser() {
    const n = new Analyser()
    this.analysers.push(n)
    return n
  }
  createGain() {
    const n = new Gain()
    this.gains.push(n)
    return n
  }
  createPanner() {
    const n = new Panner()
    this.panners.push(n)
    return n
  }
  addEventListener(_: string, fn: () => void) {
    this.handlers.add(fn)
  }
  removeEventListener(_: string, fn: () => void) {
    this.handlers.delete(fn)
  }
  setState(s: string) {
    this.state = s
    for (const fn of [...this.handlers]) fn()
  }
  resume() {
    this.setState('running')
    return Promise.resolve()
  }
  get listenerCount() {
    return this.handlers.size
  }
}
class Track {
  readyState = 'live'
  private h = new Map<string, Set<() => void>>()
  addEventListener(t: string, fn: () => void) {
    if (!this.h.has(t)) this.h.set(t, new Set())
    this.h.get(t)!.add(fn)
  }
  removeEventListener(t: string, fn: () => void) {
    this.h.get(t)?.delete(fn)
  }
  fire(t: string) {
    for (const fn of [...(this.h.get(t) ?? [])]) fn()
  }
  get listenerCount() {
    return [...this.h.values()].reduce((n, s) => n + s.size, 0)
  }
}
class Stream {
  tracks: Track[]
  constructor(tracks: unknown[] = [new Track()]) {
    this.tracks = tracks as Track[]
  }
  getAudioTracks() {
    return this.tracks
  }
}
type El = { muted: boolean; volume: number; srcObject: unknown; paused: boolean; autoplay: boolean; style: object; play: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }

let ctx: Ctx
let input: Node
let elements: El[]
let winHandlers: Map<string, () => void>
let removedWin: string[]
let clock: number
let positions: Record<string, { x: number; y: number; z: number } | null>

function makeSink(opts: { noAudio?: boolean } = {}) {
  const env: VoiceEnv = {
    audio: () => (opts.noAudio ? null : { context: ctx as unknown as AudioContext, input: input as unknown as AudioNode }),
    position: (id) => positions[id] ?? null,
  }
  return new RemoteAudioSink(env, () => clock)
}
const tracksOf = (s: Stream) => s.getAudioTracks()
const asMedia = (s: Stream) => s as unknown as MediaStream
/** Advance time; level sampling happens every 3rd 40 ms tick. */
const step = (ms: number) => {
  clock += ms
  vi.advanceTimersByTime(ms)
}

beforeEach(() => {
  vi.useFakeTimers()
  clearVoiceSettings()
  ctx = new Ctx()
  input = new Node()
  elements = []
  winHandlers = new Map()
  removedWin = []
  clock = 0
  positions = {}
  vi.stubGlobal('MediaStream', Stream)
  vi.stubGlobal('window', {
    addEventListener: (t: string, fn: () => void) => winHandlers.set(t, fn),
    removeEventListener: (t: string) => removedWin.push(t),
  })
  vi.stubGlobal('document', {
    body: { appendChild: vi.fn() },
    createElement: () => {
      const el: El = {
        muted: false,
        volume: 1,
        srcObject: null,
        paused: false,
        autoplay: false,
        style: {},
        play: vi.fn(() => Promise.resolve()),
        remove: vi.fn(),
      }
      elements.push(el)
      return el
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('spatial playback', () => {
  it('routes source -> gain -> panner -> listener input, analyser before the gain, element muted', () => {
    const sink = makeSink()
    sink.set('a', asMedia(new Stream()))
    const [src] = ctx.sources
    expect(src.out).toContain(ctx.analysers[0])
    expect(src.out).toContain(ctx.gains[0])
    expect(ctx.gains[0].out).toEqual([ctx.panners[0]])
    expect(ctx.panners[0].out).toEqual([input])
    expect(ctx.panners[0].refDistance).toBe(VOICE_FALLOFF.refDistance)
    expect(ctx.panners[0].maxDistance).toBe(VOICE_FALLOFF.maxDistance)
    expect(ctx.panners[0].distanceModel).toBe('linear')
    expect(elements).toHaveLength(1)
    expect(elements[0].muted).toBe(true) // never double-play
    sink.dispose()
  })

  it('mute gives gain 0 but the peer still shows as speaking; volume scales; unmute restores', () => {
    const sink = makeSink()
    sink.set('a', asMedia(new Stream()))
    sink.setVolume('a', 1.5)
    expect(ctx.gains[0].gain.value).toBe(1.5)
    sink.setMuted('a', true)
    expect(ctx.gains[0].gain.value).toBe(0)
    ctx.analysers[0].level = 0.1
    step(40 * 3 * 2)
    expect(sink.snapshot().voices.a.speaking).toBe(true)
    expect((sink.debugState().peers.a as { gain: number }).gain).toBe(0)
    sink.setMuted('a', false)
    expect(ctx.gains[0].gain.value).toBe(1.5)
    expect(elements[0].muted).toBe(true)
    sink.dispose()
  })

  it('pushes the peer position to the panner and follows it', () => {
    const sink = makeSink()
    positions.a = { x: 1, y: 2, z: 3 }
    sink.set('a', asMedia(new Stream()))
    step(40)
    expect([ctx.panners[0].positionX.value, ctx.panners[0].positionY.value, ctx.panners[0].positionZ.value]).toEqual([1, 2, 3])
    positions.a = { x: -4, y: 2, z: 0 }
    step(40)
    expect(ctx.panners[0].positionX.value).toBe(-4)
    sink.dispose()
  })

  it('reports speaking only on change, within the sample budget', () => {
    const sink = makeSink()
    const changes = vi.fn()
    sink.subscribe(changes)
    sink.set('a', asMedia(new Stream()))
    changes.mockClear()
    ctx.analysers[0].level = 0.1
    step(40 * 3 * 5) // five samples loud
    expect(changes).toHaveBeenCalledTimes(1)
    expect(sink.snapshot().voices.a.speaking).toBe(true)
    ctx.analysers[0].level = 0
    step(2000)
    expect(changes).toHaveBeenCalledTimes(2)
    expect(sink.snapshot().voices.a.speaking).toBe(false)
    sink.dispose()
  })

  it('tracks our own mic speaking without routing it to the output', () => {
    const sink = makeSink()
    sink.setLocalMic(asMedia(new Stream()))
    expect(ctx.analysers[0].out).toEqual([])
    ctx.analysers[0].level = 0.1
    step(40 * 3 * 3)
    expect(sink.snapshot().selfSpeaking).toBe(true)
    sink.setLocalMic(null)
    expect(sink.snapshot().selfSpeaking).toBe(false)
    sink.dispose()
  })
})

describe('one voice over two links', () => {
  const SAMPLE = 40 * 3
  /** What the panner is fed from: index of the source whose sound is played. */
  const playedSource = () => ctx.sources.findIndex((src) => src.out.some((n) => n instanceof Gain && n.out.length > 0))
  let first: Stream, second: Stream, sink: RemoteAudioSink
  beforeEach(() => {
    ;[first, second] = [new Stream(), new Stream()]
    sink = makeSink()
  })
  afterEach(() => sink.dispose())

  it('plays the newest, and changes to the other when only that one sounds', () => {
    sink.set('a', [asMedia(first), asMedia(second)])
    expect(elements[0].srcObject).toBe(second)
    expect(elements.every((e) => e.muted)).toBe(true)
    ctx.analysers[1].level = 0.1
    step(SAMPLE * 10)
    expect(elements[0].srcObject).toBe(first)
    expect(playedSource()).toBe(2) // rebuilt on the link that sounds
    ctx.analysers[2].level = 0.1
    step(SAMPLE * 3)
    expect(sink.snapshot().voices.a.speaking).toBe(true)
  })

  it('stays while the played link gives any sound, or while both are silent', () => {
    sink.set('a', [asMedia(first), asMedia(second)])
    step(SAMPLE * 20)
    ctx.analysers[0].level = 0.0001 // room noise
    ctx.analysers[1].level = 0.1
    step(SAMPLE * 20)
    expect(elements[0].srcObject).toBe(second)
  })

  it('does not give up a link that sounds for a newer one', () => {
    sink.set('a', asMedia(first))
    ctx.analysers[0].level = 0.1
    step(SAMPLE * 2)
    sink.set('a', [asMedia(first), asMedia(second)])
    expect(elements[0].srcObject).toBe(first)
    sink.set('a', [asMedia(second)])
    expect(elements[0].srcObject).toBe(second)
  })

  it('goes on with the other link when the played track ends, and leaves nothing behind', () => {
    sink.set('a', [asMedia(first), asMedia(second)])
    second.tracks[0].readyState = 'ended'
    second.tracks[0].fire('ended')
    expect(elements[0].srcObject).toBe(first)
    sink.set('a', [])
    expect(elements.every((e) => e.remove.mock.calls.length === 1)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('lifecycle', () => {
  it('replacing a track tears the old graph and listeners down; remove leaves nothing behind', () => {
    const sink = makeSink()
    const first = new Stream()
    sink.set('a', asMedia(first))
    const oldNodes = [ctx.sources[0], ctx.analysers[0], ctx.gains[0], ctx.panners[0]]
    expect(first.tracks[0].listenerCount).toBe(3)
    const second = new Stream()
    sink.set('a', asMedia(second))
    expect(oldNodes.every((n) => n.disconnects > 0)).toBe(true)
    expect(first.tracks[0].listenerCount).toBe(0)
    expect(elements).toHaveLength(1) // element reused, not duplicated
    expect(elements[0].srcObject).toBe(second)
    sink.remove('a')
    expect(elements[0].remove).toHaveBeenCalled()
    expect(second.tracks[0].listenerCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(sink.snapshot().voices).toEqual({})
    sink.dispose()
  })

  it('keeps volume/mute across a peer rejoining with the same id', () => {
    const sink = makeSink()
    sink.set('a', asMedia(new Stream()))
    sink.setMuted('a', true)
    sink.setVolume('a', 0.5)
    sink.remove('a')
    sink.set('a', asMedia(new Stream()))
    expect(ctx.gains[1].gain.value).toBe(0)
    sink.setMuted('a', false)
    expect(ctx.gains[1].gain.value).toBe(0.5)
    sink.dispose()
  })

  it('an ended track removes the peer; mute clears speaking; unmute retries playback', () => {
    const sink = makeSink()
    const s = new Stream()
    sink.set('a', asMedia(s))
    ctx.analysers[0].level = 0.1
    step(40 * 3 * 3)
    expect(sink.snapshot().voices.a.speaking).toBe(true)
    tracksOf(s)[0].fire('mute')
    expect(sink.snapshot().voices.a.speaking).toBe(false)
    const plays = elements[0].play.mock.calls.length
    tracksOf(s)[0].fire('unmute')
    expect(elements[0].play.mock.calls.length).toBe(plays + 1)
    tracksOf(s)[0].readyState = 'ended'
    tracksOf(s)[0].fire('ended')
    expect(sink.snapshot().voices.a).toBeUndefined()
    expect(elements[0].remove).toHaveBeenCalled()
    sink.dispose()
  })

  it('dispose removes timers, window listeners, context listener and every element', () => {
    const sink = makeSink()
    sink.set('a', asMedia(new Stream()))
    sink.set('b', asMedia(new Stream()))
    expect(ctx.listenerCount).toBe(1)
    sink.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(ctx.listenerCount).toBe(0)
    expect(removedWin.sort()).toEqual([...winHandlers.keys()].sort())
    expect(elements.every((e) => e.remove.mock.calls.length === 1)).toBe(true)
    sink.set('c', asMedia(new Stream())) // after dispose: ignored
    expect(elements).toHaveLength(2)
  })
})

describe('fallbacks and blocked audio', () => {
  it('plays through the element alone when Web Audio is unavailable', () => {
    const sink = makeSink({ noAudio: true })
    sink.set('a', asMedia(new Stream()))
    expect(elements[0].muted).toBe(false)
    sink.setVolume('a', 1.5)
    expect(elements[0].volume).toBe(1) // an element cannot boost
    sink.setVolume('a', 0.3)
    expect(elements[0].volume).toBe(0.3)
    sink.setMuted('a', true)
    expect(elements[0].muted).toBe(true)
    sink.dispose()
  })

  it('falls back (and leaks no nodes) when the graph cannot be built', () => {
    ctx.failSource = true
    const sink = makeSink()
    sink.set('a', asMedia(new Stream()))
    expect(elements[0].muted).toBe(false)
    expect((sink.debugState().peers.a as { spatial: boolean }).spatial).toBe(false)
    sink.dispose()
  })

  it('shows blocked while the context is suspended and clears once a gesture resumes it', () => {
    ctx.state = 'suspended'
    // Without a gesture the browser leaves resume() pending.
    const resume = vi.spyOn(ctx, 'resume').mockImplementationOnce(() => new Promise(() => {}))
    const sink = makeSink()
    sink.set('a', asMedia(new Stream()))
    expect(resume).toHaveBeenCalledOnce() // tried at once: the page may already have had its gesture
    expect(sink.snapshot().blocked).toBe(true)
    winHandlers.get('pointerdown')!()
    expect(ctx.state).toBe('running')
    expect(sink.snapshot().blocked).toBe(false)
    sink.dispose()
  })

  it('treats a rejected element play() as blocked and retries on resume', async () => {
    const sink = makeSink({ noAudio: true })
    const rejecting = vi.fn(() => Promise.reject(new Error('NotAllowedError')))
    const origCreate = (document as unknown as { createElement: () => El }).createElement
    vi.stubGlobal('document', {
      body: { appendChild: vi.fn() },
      createElement: () => {
        const el = origCreate()
        el.play = rejecting
        return el
      },
    })
    sink.set('a', asMedia(new Stream()))
    await Promise.resolve()
    await Promise.resolve()
    expect(sink.snapshot().blocked).toBe(true)
    elements[0].play = vi.fn(() => Promise.resolve())
    sink.resume()
    await Promise.resolve()
    await Promise.resolve()
    expect(sink.snapshot().blocked).toBe(false)
    sink.dispose()
  })
})
