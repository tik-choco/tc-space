// A tiny registry so the HUD button (rendered by the UI layer, which does not
// own the World) can reach the active immersive controller, and so the world
// can reach the app's own mic toggle and voice state without either importing the other.
import type { XrManager } from './XrManager'
import type { XrVoice } from './voiceHud'

let active: XrManager | null = null
let micToggle: (() => void) | null = null
const listeners = new Set<() => void>()

export function setActiveXr(m: XrManager | null): void {
  active = m
  for (const cb of listeners) cb()
}

export function getActiveXr(): XrManager | null {
  return active
}

export function subscribeActiveXr(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** The app's toggleMic, handed over by the HUD button each render (X on the left controller calls it). */
export function setXrMicToggle(fn: (() => void) | null): void {
  micToggle = fn
}

export function toggleMicFromXr(): void {
  micToggle?.()
}

let voice: XrVoice = { mic: 'off', selfSpeaking: false, rows: [] }

/** Mic state and who is talking, handed over by the HUD each render for the in-headset display. */
export function setXrVoice(v: XrVoice): void {
  voice = v
}

export function getXrVoice(): XrVoice {
  return voice
}

/**
 * Tells `cb` whether an immersive-vr session can be requested right now, and
 * again whenever the browser says devices changed (a headset plugged in /
 * Link started). Returns the unsubscribe.
 */
export function watchXrSupport(cb: (supported: boolean) => void): () => void {
  const xr = typeof navigator !== 'undefined' ? navigator.xr : undefined
  if (!xr) {
    cb(false)
    return () => {}
  }
  let alive = true
  const check = (): void => {
    xr.isSessionSupported('immersive-vr').then(
      (ok) => {
        if (alive) cb(ok)
      },
      () => {
        if (alive) cb(false)
      },
    )
  }
  check()
  xr.addEventListener('devicechange', check)
  return () => {
    alive = false
    xr.removeEventListener('devicechange', check)
  }
}
