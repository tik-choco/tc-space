// Comfort preferences for the immersive mode, persisted like the rest of the
// app's settings (`tc-vrsns2:` prefix, versioned key, tolerant of a missing or
// corrupt entry and of storage being unavailable).
export type MoveMode = 'smooth' | 'teleport'
export type TurnMode = 'snap' | 'smooth'

export type XrPrefs = {
  moveMode: MoveMode
  turnMode: TurnMode
}

export const XR_PREFS_KEY = 'tc-vrsns2:xr-prefs-v1'

/** Comfort-first defaults: snap turning, smooth (but vignetted) walking. */
export const DEFAULT_XR_PREFS: XrPrefs = { moveMode: 'smooth', turnMode: 'snap' }

export function parseXrPrefs(raw: unknown): XrPrefs {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    moveMode: o.moveMode === 'teleport' ? 'teleport' : 'smooth',
    turnMode: o.turnMode === 'smooth' ? 'smooth' : 'snap',
  }
}

export function loadXrPrefs(): XrPrefs {
  try {
    const raw = localStorage.getItem(XR_PREFS_KEY)
    return raw ? parseXrPrefs(JSON.parse(raw)) : { ...DEFAULT_XR_PREFS }
  } catch {
    return { ...DEFAULT_XR_PREFS }
  }
}

export function saveXrPrefs(prefs: XrPrefs): void {
  try {
    localStorage.setItem(XR_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // Storage full/blocked: the choice just won't outlive this tab.
  }
}
