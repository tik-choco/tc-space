import { useEffect, useRef } from 'preact/hooks'
import { Mic, MicOff, Volume2, VolumeX, X } from 'lucide-preact'
import { useTranslation } from '../i18n'
import type { MicState } from '../ui/uiContract'
import type { VoiceUi } from './types'
import './voice.css'

type Props = {
  voice: VoiceUi
  micState: MicState
  selfName: string
  selfColor: string
  onClose: () => void
  /** Same hook the chat input uses: while focus is in here the game must not read WASD/Enter/V. */
  onFocusChange: (focused: boolean) => void
}

export const VOICE_PANEL_ID = 'voice-panel'

/** Participant list with per-person volume/mute, opened from the HUD peer pill. */
export function VoicePanel({ voice, micState, selfName, selfColor, onClose, onFocusChange }: Props) {
  const { t } = useTranslation()
  const ref = useRef<HTMLElement>(null)
  const focused = useRef(false)

  const setFocused = (next: boolean) => {
    if (focused.current === next) return
    focused.current = next
    onFocusChange(next)
  }

  useEffect(() => {
    // A tap outside closes it, so on a phone it never stays over the controls.
    // The pill itself toggles, so it is excluded here.
    const onDown = (e: Event) => {
      const target = e.target as Element | null
      if (!ref.current || ref.current.contains(target) || target?.closest?.('.peer-pill')) return
      onClose()
    }
    const el = ref.current
    // focusin/focusout bubble (plain focus/blur do not), so one pair covers every control.
    const onIn = () => setFocused(true)
    const onOut = (e: FocusEvent) => {
      if (!el?.contains(e.relatedTarget as Node | null)) setFocused(false)
    }
    el?.addEventListener('focusin', onIn)
    el?.addEventListener('focusout', onOut)
    document.addEventListener('pointerdown', onDown, true)
    return () => {
      el?.removeEventListener('focusin', onIn)
      el?.removeEventListener('focusout', onOut)
      document.removeEventListener('pointerdown', onDown, true)
      if (focused.current) onFocusChange(false)
    }
  }, [])

  const allMuted = voice.rows.length > 0 && voice.rows.every((r) => r.muted)
  const micLabel =
    micState === 'on' ? t('voice.micOn') : micState === 'error' ? t('voice.micError') : t('voice.micOff')

  return (
    <section
      id={VOICE_PANEL_ID}
      ref={ref}
      class="voice-panel"
      role="group"
      aria-label={t('voice.title')}
      // Nothing typed or pressed in here (arrows on a slider, Space on a
      // button, V, Enter) may reach the game's window-level key handlers.
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          onClose()
        }
      }}
      onKeyUp={(e) => e.stopPropagation()}
    >
      <header class="voice-panel-head">
        <h2>{t('voice.title')}</h2>
        {voice.rows.length > 0 && (
          <button
            type="button"
            class="voice-btn"
            aria-pressed={allMuted}
            onClick={() => voice.muteAll(!allMuted)}
          >
            {allMuted ? t('voice.unmuteAll') : t('voice.muteAll')}
          </button>
        )}
        <button type="button" class="voice-btn voice-icon-btn" aria-label={t('voice.close')} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <ul class="voice-list">
        <li class="voice-row is-self" data-self="true" data-speaking={String(voice.selfSpeaking)}>
          <span class="voice-dot" style={{ background: selfColor }} aria-hidden="true" />
          <span class="voice-name">{selfName || t('hud.you')} <small>({t('hud.you')})</small></span>
          <span class="voice-state">
            {micState === 'on' ? <Mic size={14} aria-hidden="true" /> : <MicOff size={14} aria-hidden="true" />}
            {voice.selfSpeaking ? t('voice.speaking') : micLabel}
          </span>
        </li>
        {voice.rows.map((r) => {
          const pct = Math.round(r.volume * 100)
          const name = r.name
          return (
            <li class="voice-row" key={r.id} data-peer-id={r.id} data-speaking={String(r.speaking)} data-muted={String(r.muted)}>
              <span class="voice-dot" style={{ background: r.color }} aria-hidden="true" />
              <span class="voice-name">{name}</span>
              <span class="voice-state">
                {r.speaking ? <Volume2 size={14} aria-hidden="true" /> : null}
                {r.speaking ? t('voice.speaking') : r.hasVoice ? '' : t('voice.noMic')}
              </span>
              <input
                type="range"
                min={0}
                max={200}
                step={5}
                value={pct}
                aria-label={t('voice.volume', { name })}
                aria-valuetext={`${pct}%`}
                onInput={(e) => voice.setVolume(r.id, Number((e.currentTarget as HTMLInputElement).value) / 100)}
              />
              <span class="voice-pct" aria-hidden="true">{pct}%</span>
              <button
                type="button"
                class="voice-btn voice-icon-btn"
                aria-pressed={r.muted}
                aria-label={t(r.muted ? 'voice.unmute' : 'voice.mute', { name })}
                title={t(r.muted ? 'voice.unmute' : 'voice.mute', { name })}
                onClick={() => voice.setMuted(r.id, !r.muted)}
              >
                {r.muted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
              </button>
            </li>
          )
        })}
      </ul>
      {voice.rows.length === 0 && <p class="voice-note">{t('voice.empty')}</p>}
      <p class="voice-note">{t('voice.sessionOnly')}</p>
    </section>
  )
}

/** Shown while the browser refuses to start sound; a tap is the user gesture it needs. */
export function VoiceBlockedHint({ onResume }: { onResume: () => void }) {
  const { t } = useTranslation()
  return (
    <button type="button" class="hud-pill voice-blocked" onClick={onResume}>
      <VolumeX size={15} aria-hidden="true" />
      <span>{t('voice.blocked')}</span>
    </button>
  )
}
