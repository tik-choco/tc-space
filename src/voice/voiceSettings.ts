// Per-person volume/mute, by peer node id.
//
// Deliberately NOT persisted. Nothing identifies a person across sessions:
// PlayerProfile is only name/color/avatarCid (all chosen by the sender, so a
// name is spoofable and a "muted" person could dodge it by renaming), and node
// ids are not known to survive a reload. Persisting by name would let an
// impersonator inherit someone's volume or escape a mute, so settings live for
// the page session only, at module level so they outlast a peer's leave/rejoin
// (same id) and room switches.
import { clampVolume } from './voiceMath'

export type PeerVoiceSetting = { volume: number; muted: boolean }

const MAX_REMEMBERED = 256
const settings = new Map<string, PeerVoiceSetting>()

export function getVoiceSetting(id: string): PeerVoiceSetting {
  return settings.get(id) ?? { volume: 1, muted: false }
}

export function setVoiceSetting(id: string, patch: Partial<PeerVoiceSetting>): PeerVoiceSetting {
  const next = { ...getVoiceSetting(id), ...patch }
  next.volume = clampVolume(next.volume)
  settings.delete(id) // re-insert: Map order doubles as recency for the cap below
  settings.set(id, next)
  if (settings.size > MAX_REMEMBERED) settings.delete(settings.keys().next().value as string)
  return next
}

export function clearVoiceSettings(): void {
  settings.clear()
}
