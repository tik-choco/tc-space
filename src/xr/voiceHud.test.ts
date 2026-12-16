import { describe, expect, it } from 'vitest'
import { fit, voiceHudView, type XrVoice } from './voiceHud'

const row = (name: string, speaking: boolean, muted = false) => ({ name, color: '#123456', speaking, muted })
const voice = (over: Partial<XrVoice>): XrVoice => ({ mic: 'off', selfSpeaking: false, rows: [], ...over })

describe('voiceHudView', () => {
  it('lists only people who are talking', () => {
    const view = voiceHudView(voice({ rows: [row('Ann', false), row('Bo', true)] }))
    expect(view.speakers.map((s) => s.name)).toEqual(['Bo'])
    expect(view.more).toBe(0)
  })

  it('keeps audible people when there are too many, and counts the rest', () => {
    const view = voiceHudView(voice({ rows: [row('Muted', true, true), row('A', true), row('B', true), row('C', true), row('D', true)] }))
    expect(view.speakers.map((s) => s.name)).toEqual(['A', 'B', 'C'])
    expect(view.more).toBe(2)
  })

  it('never shows us talking with the mic closed', () => {
    for (const mic of ['off', 'pending', 'error'] as const) {
      expect(voiceHudView(voice({ mic, selfSpeaking: true })).selfSpeaking).toBe(false)
    }
    expect(voiceHudView(voice({ mic: 'on', selfSpeaking: true })).selfSpeaking).toBe(true)
  })
})

describe('fit', () => {
  const measure = (s: string) => [...s].length
  it('leaves short text alone and shortens long text to the width', () => {
    expect(fit('Paul', 4, measure)).toBe('Paul')
    expect(fit('Pauline', 4, measure)).toBe('Pau…')
    expect(fit('😀😀😀😀', 3, measure)).toBe('😀😀…')
  })
})
