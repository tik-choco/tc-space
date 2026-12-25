// HUD button for immersive VR. Rendered only while a room is joined (GameOverlay
// is only mounted then) and only when the browser reports immersive-vr support.
// Unmounting — leaving the room — ends a live session.
import { useEffect, useState } from 'preact/hooks'
import { useTranslation } from '../i18n'
import { getActiveXr, setXrMicToggle, setXrVoice, subscribeActiveXr, watchXrSupport } from './xrHost'
import type { VoiceUi } from '../voice/types'
import type { MicState } from '../ui/uiContract'
import './xr.css'

export function XrToggle(props: { onToggleMic: () => void; micState: MicState; voice: VoiceUi }) {
  const { t } = useTranslation()
  const [supported, setSupported] = useState(false)
  const [, rerender] = useState(0)

  useEffect(() => watchXrSupport(setSupported), [])

  // Follow the active World's XrManager (it changes when the World is rebuilt) and its own state changes.
  useEffect(() => {
    let off: (() => void) | null = null
    const attach = (): void => {
      off?.()
      off = getActiveXr()?.subscribe(() => rerender((n) => n + 1)) ?? null
      rerender((n) => n + 1)
    }
    attach()
    const offActive = subscribeActiveXr(attach)
    return () => {
      offActive()
      off?.()
    }
  }, [])

  // X on the left controller mutes through the same function as the HUD voice button.
  setXrMicToggle(props.onToggleMic)
  // The page's voice panel cannot be seen in a headset; XrManager draws this instead.
  setXrVoice({ mic: props.micState, selfSpeaking: props.voice.selfSpeaking, rows: props.voice.rows })

  // Leaving the room (this component unmounting) must not strand the user inside a headset session.
  useEffect(
    () => () => {
      setXrMicToggle(null)
      getActiveXr()?.exit()
    },
    [],
  )

  const xr = getActiveXr()
  if (!supported || !xr) return null
  const presenting = xr.presenting
  return (
    <>
      <button
        type="button"
        class="hud-pill xr-toggle"
        aria-pressed={presenting}
        disabled={xr.busy}
        // requestSession needs the click's user activation: toggle() calls it synchronously.
        onClick={() => xr.toggle()}
      >
        <span>{presenting ? t('xr.exit') : t('xr.enter')}</span>
      </button>
      {xr.lastError && (
        <span class="xr-error" role="status">
          {xr.lastError}
        </span>
      )}
    </>
  )
}
