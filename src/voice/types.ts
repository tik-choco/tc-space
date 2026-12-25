// The slice of voice state the HUD sees (built by useSession from the sink).
export type VoiceRow = {
  id: string
  name: string
  color: string
  speaking: boolean
  /** 0..2 */
  volume: number
  muted: boolean
  /** A remote mic track is currently playing for this peer. */
  hasVoice: boolean
}

export type VoiceUi = {
  rows: VoiceRow[]
  selfSpeaking: boolean
  /** Browser refuses to start audio until the user interacts. */
  blocked: boolean
  setVolume: (id: string, volume: number) => void
  setMuted: (id: string, muted: boolean) => void
  muteAll: (muted: boolean) => void
  /** Retry audio start from a user gesture. */
  resume: () => void
}
