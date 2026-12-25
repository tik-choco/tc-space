import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_XR_PREFS, loadXrPrefs, parseXrPrefs, saveXrPrefs, XR_PREFS_KEY } from './xrPrefs'

function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() { return m.size },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k) },
    setItem: (k, v) => { m.set(k, v) },
  }
}

describe('xr prefs', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults to the comfort-first choice: snap turning, smooth walking', () => {
    expect(DEFAULT_XR_PREFS).toEqual({ moveMode: 'smooth', turnMode: 'snap' })
    expect(loadXrPrefs()).toEqual(DEFAULT_XR_PREFS)
  })

  it('uses the repo key convention and round-trips', () => {
    expect(XR_PREFS_KEY.startsWith('tc-vrsns2:')).toBe(true)
    saveXrPrefs({ moveMode: 'teleport', turnMode: 'smooth' })
    expect(JSON.parse(localStorage.getItem(XR_PREFS_KEY) as string)).toEqual({ moveMode: 'teleport', turnMode: 'smooth' })
    expect(loadXrPrefs()).toEqual({ moveMode: 'teleport', turnMode: 'smooth' })
  })

  it('falls back to defaults on garbage, unknown values and missing storage', () => {
    localStorage.setItem(XR_PREFS_KEY, '{not json')
    expect(loadXrPrefs()).toEqual(DEFAULT_XR_PREFS)
    expect(parseXrPrefs({ moveMode: 'warp', turnMode: 7 })).toEqual(DEFAULT_XR_PREFS)
    expect(parseXrPrefs(null)).toEqual(DEFAULT_XR_PREFS)
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
    })
    expect(loadXrPrefs()).toEqual(DEFAULT_XR_PREFS)
    expect(() => saveXrPrefs(DEFAULT_XR_PREFS)).not.toThrow()
  })
})
