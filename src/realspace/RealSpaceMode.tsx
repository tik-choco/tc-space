import { Clock3, Mail } from 'lucide-preact'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { CompanionPanel } from '../companion/CompanionPanel'
import type { CompanionActionResult } from '../companion/session'
import { useCompanion } from '../companion/useCompanion'
import { useTranslation } from '../i18n'
import { listTownCharacters, subscribeTownCharacters } from '../interop/townCharacters'
import { CameraSession, type CameraError } from './camera'
import { RealSpaceView, type RealSpaceReadout } from './RealSpaceView'
import { createResidentController, type ResidentCommand, type ResidentPort } from './residentPort'
import { createRoomState, DEFAULT_RESIDENT_ID, loadRoomState, saveRoomState } from './room'
import type { SpotId } from './room'
import type { TrackingStatus } from './tracking'
import { isXrSupported, requestXrSession, type XrStatus } from './webxr'
import './realSpace.css'

type FallbackReason = CameraError | 'ended' | 'hidden' | 'chosen' | 'xrDenied' | 'xrUnsupported' | 'xrFailed' | 'xrEnded'
type AvatarNote = 'missing' | 'usage' | 'invalid' | null

const XR_REASONS = { denied: 'xrDenied', unsupported: 'xrUnsupported', failed: 'xrFailed' } as const

declare global {
  interface Window {
    __tcRealSpace?: { port: ResidentPort; view: RealSpaceReadout }
  }
}

function roomStorage(): Storage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

export function RealSpaceMode({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const companion = useCompanion()
  const companionDialog = useRef<HTMLDialogElement>(null)
  const companionButton = useRef<HTMLButtonElement>(null)
  const companionDialogId = useId()
  const [controller] = useState(() => createResidentController(loadRoomState(roomStorage()) ?? createRoomState()))
  const [snapshot, setSnapshot] = useState(() => controller.port.snapshot())
  const [characters, setCharacters] = useState(listTownCharacters)
  const [camera] = useState(() => new CameraSession())
  const [requesting, setRequesting] = useState(false)
  const [tracking, setTracking] = useState<TrackingStatus>('searching')
  const [xrSupported, setXrSupported] = useState<boolean | null>(null)
  const [xrStatus, setXrStatus] = useState<XrStatus>('searching')
  const [reason, setReason] = useState<FallbackReason>('chosen')
  const [avatarNote, setAvatarNote] = useState<AvatarNote>(null)
  const [rendererFailed, setRendererFailed] = useState(false)
  const main = useRef<HTMLElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const renderView = useRef<RealSpaceView | null>(null)
  const request = useRef({ generation: 0, pending: false, xr: false, video: null as HTMLVideoElement | null })
  const selected = characters.find(({ id }) => id === snapshot.residentId) ?? characters[0]
  const residentId = selected?.id ?? DEFAULT_RESIDENT_ID
  const companionState = companion.snapshot.state
  const residentName = companionState?.companion.name ?? selected?.name ?? t('realSpace.defaultResident')
  const checksum = selected?.vrmChecksum

  const save = () => saveRoomState(controller.room, roomStorage())

  const detachCamera = () => {
    const active = request.current
    active.generation += 1
    active.pending = false
    active.xr = false
    camera.stop()
    const attachedVideo = active.video
    active.video = null
    if (attachedVideo) attachedVideo.srcObject = null
  }

  const stop = () => {
    detachCamera()
    renderView.current?.dispose()
    renderView.current = null
    save()
  }

  const showSimple = (why: FallbackReason) => {
    detachCamera()
    renderView.current?.setView('simple')
    setRequesting(false)
    setReason(why)
  }

  const showRendererError = () => {
    stop()
    controller.setView('idle')
    setRequesting(false)
    setRendererFailed(true)
  }

  useLayoutEffect(() => {
    const unsubscribeCharacters = subscribeTownCharacters(setCharacters)
    const unsubscribePort = controller.port.subscribe((next) => {
      setSnapshot(next)
      save()
    })
    setCharacters(listTownCharacters())
    camera.onEnded = () => showSimple('ended')

    const hide = () => {
      const { pending, xr, video } = request.current
      // The browser may cover the page with its own AR prompts before a session opens.
      if ((pending && !xr) || video || controller.port.snapshot().view === 'xr') showSimple('hidden')
      save()
    }
    const onVisibilityChange = () => { if (document.hidden) hide() }
    window.addEventListener('pagehide', hide)
    document.addEventListener('visibilitychange', onVisibilityChange)

    const debug = new URLSearchParams(location.search).has('debug') ? {
      port: controller.port,
      view: {
        get residentPosition() { return renderView.current?.readout().residentPosition ?? null },
        get cameraPosition() { return renderView.current?.readout().cameraPosition ?? null },
        get composited() { return renderView.current?.readout().composited ?? false },
        get residentUuid() { return renderView.current?.readout().residentUuid ?? null },
        get roomOrigin() { return renderView.current?.readout().roomOrigin ?? null },
      },
    } : null
    if (debug) window.__tcRealSpace = debug

    return () => {
      unsubscribeCharacters()
      unsubscribePort()
      camera.onEnded = undefined
      window.removeEventListener('pagehide', hide)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (window.__tcRealSpace === debug) delete window.__tcRealSpace
      stop()
    }
  }, [])

  useEffect(() => {
    let current = true
    void isXrSupported().then((supported) => { if (current) setXrSupported(supported) })
    const root = main.current
    // A tap on the controls must not also choose a place behind them.
    const keepTap = (event: Event) => { if (event.target !== root) event.preventDefault() }
    root?.addEventListener('beforexrselect', keepTap)
    return () => {
      current = false
      root?.removeEventListener('beforexrselect', keepTap)
    }
  }, [])

  useLayoutEffect(() => {
    controller.selectResident(residentId)
    renderView.current?.setResident({ id: residentId, name: residentName, vrmChecksum: checksum })
  }, [residentId, residentName, checksum])

  const ensureView = () => {
    if (renderView.current) return true
    if (!canvas.current || !video.current) return false
    try {
      renderView.current = new RealSpaceView(canvas.current, video.current, controller, {
        tracking: setTracking,
        avatar: setAvatarNote,
        cameraFailed: () => showSimple('failed'),
        rendererFailed: showRendererError,
        xrStatus: setXrStatus,
        xrEnded: () => showSimple('xrEnded'),
      })
      renderView.current.setResident({ id: residentId, name: residentName, vrmChecksum: checksum })
      return true
    } catch {
      showRendererError()
      return false
    }
  }

  const startCamera = async () => {
    const active = request.current
    const element = video.current
    if (active.pending || !element || !ensureView()) return
    if (document.hidden) {
      showSimple('hidden')
      return
    }

    const generation = ++active.generation
    active.pending = true
    setRequesting(true)
    const result = await camera.start()
    if (generation !== active.generation) return
    if (!result.ok) {
      showSimple(result.error)
      return
    }
    if (document.hidden) {
      showSimple('hidden')
      return
    }

    active.pending = false
    active.video = element
    try {
      element.srcObject = result.stream
      renderView.current?.setView('ar')
      setRequesting(false)
      await element.play()
    } catch {
      if (generation === active.generation) showSimple('failed')
    }
  }

  const startXr = async () => {
    const active = request.current
    if (active.pending || !main.current || !ensureView()) return
    detachCamera()
    const { generation } = active
    active.pending = true
    active.xr = true
    setRequesting(true)
    const result = await requestXrSession(main.current)
    if (generation !== active.generation) {
      if (result.ok) void result.session.end().catch(() => {})
      return
    }
    active.pending = false
    active.xr = false
    if (!result.ok) {
      showSimple(XR_REASONS[result.error])
      return
    }
    setRequesting(false)
    try {
      await renderView.current?.enterXr(result.session)
      if (document.hidden && generation === active.generation) showSimple('hidden')
    } catch {
      if (generation === active.generation) showSimple('xrFailed')
    }
  }

  const sharedSpot = companionState?.spot
  const companionOnline = companion.snapshot.status === 'online'
  const sharing = companionOnline && sharedSpot !== undefined
  const placed = useRef(false)
  const [moveError, setMoveError] = useState<{ spot: SpotId; result: Extract<CompanionActionResult, { ok: false }> } | null>(null)

  // The daemon's place wins over the saved one. It is only followed here, never
  // sent back: only the user's choice in moveTo is.
  useLayoutEffect(() => {
    if (!sharedSpot) {
      placed.current = false
      setMoveError(null)
    } else if (companionOnline) {
      // Nothing walks while no view is open.
      if (placed.current && controller.port.snapshot().view !== 'idle') controller.port.dispatch({ v: 1, type: 'goto', spot: sharedSpot })
      else controller.place(sharedSpot)
      placed.current = true
    }
  }, [sharedSpot, companionOnline])

  const command = (value: ResidentCommand) => controller.port.dispatch(value)
  const moveTo = async (spot: SpotId, force = false) => {
    const { session } = companion
    if (!sharing || !session) {
      command({ v: 1, type: 'goto', spot })
      return
    }
    setMoveError(null)
    let result = force ? await session.takeOver() : null
    if (!result || result.ok) result = await session.goTo(spot)
    if (result?.ok) command({ v: 1, type: 'goto', spot })
    else if (result) setMoveError({ spot, result })
  }
  const note = avatarNote ?? (selected && !checksum ? 'missing' : null)
  const close = () => {
    stop()
    onClose()
  }
  const unopened = companionState?.envelope && !companionState.envelope.opened
  const errandState = companionState?.errand?.state
  const inProgress = errandState === 'waiting' || errandState === 'working'
  const entry = (
    <button type="button" class="btn btn-ghost" ref={companionButton} data-testid="cp-open" aria-haspopup="dialog"
      aria-controls={companionDialogId} onClick={() => companionDialog.current?.showModal()}>
      {t('companion.entry')}
      {(unopened || inProgress) && <span class="cp-badge" role="img"
        aria-label={t(unopened ? 'companion.unopened' : 'companion.inProgress')}>
        {unopened ? <Mail size={14} aria-hidden="true" /> : <Clock3 size={14} aria-hidden="true" />}
      </span>}
    </button>
  )

  return (
    <main class="app-shell real-space" ref={main} data-view={requesting ? 'requesting' : snapshot.view}
      data-tracking={snapshot.view === 'ar' ? tracking : snapshot.view === 'xr' ? xrStatus : 'none'}>
      <video class="rs-video" ref={video} data-testid="rs-video" playsInline muted autoPlay aria-hidden="true"
        onError={() => { if (request.current.video) showSimple('failed') }} />
      <canvas class="rs-canvas" ref={canvas} data-testid="rs-canvas" aria-label={t('realSpace.title')} />
      {snapshot.view === 'idle' ? (
        <div class="join-screen">
          <section class="join-card" aria-labelledby="rs-title">
            <h1 class="join-title" id="rs-title">{t('realSpace.title')}</h1>
            {rendererFailed ? <p role="alert">{t('realSpace.webgl')}</p> : (
              <>
                <p>{t(xrSupported ? 'realSpace.xr.intro' : 'realSpace.intro')}</p>
                {xrSupported === false && <p>{t('realSpace.xr.devices')}</p>}
                {characters.length > 1 && (
                  <label class="field">
                    <span class="field-label">{t('realSpace.resident')}</span>
                    <select class="rs-select" value={residentId} onChange={(event) => controller.selectResident(event.currentTarget.value)}>
                      {characters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </select>
                  </label>
                )}
                {requesting && <p role="status" data-testid="rs-status">{t('realSpace.requesting')}</p>}
                {xrSupported && (
                  <button type="button" class="btn btn-primary" data-testid="rs-start-xr" disabled={requesting} onClick={() => void startXr()}>
                    {t('realSpace.xr.start')}
                  </button>
                )}
                <a class="btn btn-ghost" href={`${import.meta.env.BASE_URL}real-space-marker.svg`} target="_blank" rel="noopener noreferrer">
                  {t('realSpace.marker')}
                </a>
                <button type="button" class={xrSupported ? 'btn btn-ghost' : 'btn btn-primary'} data-testid="rs-start-camera" disabled={requesting} onClick={() => void startCamera()}>
                  {t(xrSupported ? 'realSpace.startMarker' : 'realSpace.startCamera')}
                </button>
                <button type="button" class="btn btn-ghost" data-testid="rs-start-simple" onClick={() => {
                  if (ensureView()) showSimple('chosen')
                }}>
                  {t('realSpace.startSimple')}
                </button>
              </>
            )}
            {entry}
            <button type="button" class="btn btn-ghost" data-testid="rs-close" onClick={close}>{t('common.close')}</button>
          </section>
        </div>
      ) : (
        <>
          <div class="rs-status-panel">
            <div role="status" data-testid="rs-status">
              <p>{t(requesting ? 'realSpace.requesting' : snapshot.view === 'ar' ? `realSpace.${tracking}`
                : snapshot.view === 'xr' ? `realSpace.xr.${xrStatus}` : `realSpace.reason.${reason}`)}</p>
              {moveError && <p data-testid="rs-move-error">
                {t(`companion.error.${moveError.result.code}`).replace('{origin}', () => window.location.origin)}
                {moveError.result.holder && ` (${moveError.result.holder})`}
              </p>}
              {note && <p>{t(`realSpace.avatar.${note}`)}</p>}
            </div>
            <div class="rs-status-buttons">
              {snapshot.view === 'simple' && xrSupported && (
                <button type="button" class="btn btn-ghost" data-testid="rs-retry-xr" disabled={requesting} onClick={() => void startXr()}>
                  {t('realSpace.xr.start')}
                </button>
              )}
              {snapshot.view === 'xr' && (xrStatus === 'tracking' || xrStatus === 'lost') && (
                <button type="button" class="btn btn-ghost" data-testid="rs-place-again" onClick={() => renderView.current?.placeAgain()}>
                  {t('realSpace.xr.placeAgain')}
                </button>
              )}
              {snapshot.view === 'simple' && (
                <button type="button" class="btn btn-ghost" data-testid="rs-retry" disabled={requesting} onClick={() => void startCamera()}>
                  {t(xrSupported ? 'realSpace.startMarker' : 'realSpace.retry')}
                </button>
              )}
              {moveError?.result.code === 'control_held' && (
                <button type="button" class="btn btn-ghost" data-testid="rs-move-takeover" disabled={companion.snapshot.busy}
                  onClick={() => void moveTo(moveError.spot, true)}>{t('realSpace.takeOverAndMove')}</button>
              )}
              {entry}
            </div>
          </div>
          <div class="rs-actions">
            <button type="button" class="btn btn-ghost" data-testid="rs-seat" aria-pressed={(snapshot.target ?? snapshot.spot) === 'seat'}
              disabled={sharing && companion.snapshot.busy}
              onClick={() => void moveTo('seat')}>{t('realSpace.seat')}</button>
            <button type="button" class="btn btn-ghost" data-testid="rs-lamp" aria-pressed={(snapshot.target ?? snapshot.spot) === 'lamp'}
              disabled={sharing && companion.snapshot.busy}
              onClick={() => void moveTo('lamp')}>{t('realSpace.lamp')}</button>
            <button type="button" class="btn btn-ghost" data-testid="rs-wait" onClick={() => command({ v: 1, type: 'wait' })}>{t('realSpace.wait')}</button>
            <button type="button" class="btn btn-ghost" data-testid="rs-close" onClick={close}>{t('common.close')}</button>
          </div>
        </>
      )}
      <CompanionPanel id={companionDialogId} dialog={companionDialog} companion={companion}
        onClose={() => companionButton.current?.focus()} />
    </main>
  )
}
