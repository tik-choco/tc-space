import { describe, expect, it } from 'vitest'
import {
  SPEAK_HOLD_MS,
  SPEAK_OFF,
  SPEAK_ON,
  SpeakingGate,
  VOICE_FALLOFF,
  clampVolume,
  effectiveGain,
  rms,
} from './voiceMath'
import { clearVoiceSettings, getVoiceSetting, setVoiceSetting } from './voiceSettings'

describe('gain math', () => {
  it('mute wins over any volume and volume is clamped to 0-200 %', () => {
    expect(effectiveGain(1.5, false)).toBe(1.5)
    expect(effectiveGain(1.5, true)).toBe(0)
    expect(clampVolume(9)).toBe(2)
    expect(clampVolume(-1)).toBe(0)
    expect(clampVolume(Number.NaN)).toBe(1)
  })

  it('keeps conversational distance at full volume (third-person camera is metres behind)', () => {
    expect(VOICE_FALLOFF.refDistance).toBeGreaterThanOrEqual(8)
    expect(VOICE_FALLOFF.maxDistance).toBeGreaterThan(VOICE_FALLOFF.refDistance)
    expect(VOICE_FALLOFF.rolloffFactor).toBe(1)
  })

  it('rms reads loudness of a block', () => {
    expect(rms([])).toBe(0)
    expect(rms([0.5, -0.5, 0.5, -0.5])).toBeCloseTo(0.5)
  })
})

describe('SpeakingGate', () => {
  const loud = SPEAK_ON * 2
  const quiet = SPEAK_OFF / 2

  it('turns on at the first loud reading (a short "yes" is one reading) and holds through pauses', () => {
    const gate = new SpeakingGate()
    expect(gate.update(quiet, 0)).toBe(false)
    expect(gate.update(loud, 100)).toBe(true)
    expect(gate.update(quiet, 200)).toBe(true)
    expect(gate.update(quiet, 100 + SPEAK_HOLD_MS - 1)).toBe(true)
    expect(gate.update(quiet, 100 + SPEAK_HOLD_MS)).toBe(false)
  })

  it('stays on between the two thresholds (hysteresis)', () => {
    const gate = new SpeakingGate()
    gate.update(loud, 0)
    gate.update(loud, 100)
    const between = (SPEAK_ON + SPEAK_OFF) / 2
    for (let t = 200; t < 5000; t += 100) expect(gate.update(between, t)).toBe(true)
  })
})

describe('voiceSettings', () => {
  it('remembers per id, clamps, and defaults to full volume', () => {
    clearVoiceSettings()
    expect(getVoiceSetting('p')).toEqual({ volume: 1, muted: false })
    setVoiceSetting('p', { volume: 5 })
    setVoiceSetting('p', { muted: true })
    expect(getVoiceSetting('p')).toEqual({ volume: 2, muted: true })
    expect(getVoiceSetting('other')).toEqual({ volume: 1, muted: false })
  })
})
