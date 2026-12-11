import { useEffect, useRef, useState } from 'preact/hooks'
import { useTranslation } from '../i18n'
import { World } from '../world/World'
import { MobileControls } from './MobileControls'

type Props = {
  onExit: () => void
  /** The app already knows this device cannot render 3D (the session's own
   * World failed to construct). Retrying cannot change that, so skip the 3D
   * attempt and show setup guidance with a static summary of the controls. */
  rendererUnavailable?: boolean
}

export function ControlsPreview({ onExit, rendererUnavailable = false }: Props) {
  const { t } = useTranslation()
  const canvas = useRef<HTMLCanvasElement>(null)
  const exit = useRef<HTMLButtonElement>(null)
  const world = useRef<World | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (rendererUnavailable) {
      exit.current?.focus()
      return
    }
    if (!canvas.current) return
    try {
      world.current = new World(canvas.current)
      world.current.start()
      setFailed(false)
      canvas.current.focus()
    } catch {
      world.current?.dispose()
      world.current = null
      exit.current?.focus()
      setFailed(true)
      return
    }
    return () => {
      world.current?.dispose()
      world.current = null
    }
  }, [attempt, rendererUnavailable])

  if (rendererUnavailable) {
    return (
      <div class="join-screen preview-static" role="region" aria-labelledby="preview-static-title">
        <div class="join-card">
          <h2 id="preview-static-title" class="preview-static-title">{t('preview.staticTitle')}</h2>
          <p role="alert">{t('preview.unsupported')}</p>
          <p class="preview-static-hint">{t('preview.unsupportedHelp')}</p>
          <h3 class="preview-static-subtitle">{t('preview.staticControls')}</h3>
          <ul class="preview-static-list">
            <li>{t('preview.desktop')}</li>
            <li>{t('preview.touch')}</li>
          </ul>
          <button type="button" class="btn btn-primary" ref={exit} onClick={onExit}>
            {t('preview.exit')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      <canvas class="world-canvas" ref={canvas} tabIndex={-1} aria-label={t('preview.open')} />
      <div class="preview-bar">
        <button type="button" class="btn btn-ghost" ref={exit} onClick={onExit}>
          {t('preview.exit')}
        </button>
        {failed ? (
          <>
            <button type="button" class="btn" onClick={() => setAttempt((previous) => previous + 1)}>
              {t('preview.retry')}
            </button>
            <p role="alert">{t('preview.error')}</p>
          </>
        ) : (
          <>
            <p class="preview-desktop">{t('preview.desktop')}</p>
            <p class="preview-touch">{t('preview.touch')}</p>
          </>
        )}
      </div>
      {!failed && (
        <MobileControls
          onMove={(x, y) => world.current?.setMobileMove(x, y)}
          onJump={(pressed) => world.current?.setMobileJump(pressed)}
          onSprint={(pressed) => world.current?.setMobileSprint(pressed)}
          onCrouch={(pressed) => world.current?.setMobileCrouch(pressed)}
          onToggleView={() => world.current?.toggleView()}
        />
      )}
    </>
  )
}
