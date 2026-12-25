// Pure arithmetic for spatial voice, kept free of Web Audio so it can be tested
// without a browser. The audible-range convention is shared with placed sounds
// (shared/audioFalloff.ts): one pair of numbers, full volume up to `falloffStart`
// and linear fade to silence at `audibleRange`.
import { placementFalloff } from '../shared/audioFalloff'

/**
 * Voice falloff: full volume to 8 m, silent at 60 m.
 * The listener rides the camera, and in third person the camera sits ~4-5 m
 * behind the avatar, so a friend standing 3 m in front of you is already ~8 m
 * from the "ears". Anything tighter would make near voices quieter just because
 * of the camera. 60 m keeps a whole small group audible (gain 0.58 at 30 m)
 * while still letting someone across the map fade out.
 */
export const VOICE_FALLOFF = placementFalloff(60, 8)

/** Slider range: 0-200 %. Above 100 % is a boost for quiet mics. */
export const VOLUME_MIN = 0
export const VOLUME_MAX = 2
export const clampVolume = (v: number): number =>
  Number.isFinite(v) ? Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, v)) : 1

/** The gain actually applied; local mute wins over any volume. */
export const effectiveGain = (volume: number, muted: boolean): number => (muted ? 0 : clampVolume(volume))

/** Root-mean-square of a time-domain block (-1..1): a cheap loudness reading. */
export function rms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
  return Math.sqrt(sum / samples.length)
}

export const SPEAK_ON = 0.015 // ~ -36 dBFS: above room noise, below quiet speech
export const SPEAK_OFF = 0.008
export const SPEAK_HOLD_MS = 450 // bridges pauses between words

/** Hysteresis + hold, so the indicator neither flickers nor lingers. */
export class SpeakingGate {
  speaking = false
  private quietSince = 0

  update(level: number, now: number): boolean {
    if (level >= (this.speaking ? SPEAK_OFF : SPEAK_ON)) {
      this.quietSince = now
      this.speaking = true
    } else if (this.speaking && now - this.quietSince >= SPEAK_HOLD_MS) {
      this.speaking = false
    }
    return this.speaking
  }

  reset(): void {
    this.speaking = false
    this.quietSince = 0
  }
}
