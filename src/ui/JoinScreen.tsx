import { useEffect, useRef, useState } from 'preact/hooks'
import { Shuffle, LogIn } from 'lucide-preact'
import type { PlayerProfile } from '../shared/types'
import { useTranslation, type TranslationKey } from '../i18n'
import { isValidRoomId, randomRoomId } from './roomId'
import { roomIdFromInvite } from './roomUrl'
import { LanguageSelect } from './LanguageSelect'
import { AccentColor } from './AccentColor'
import type { DiscoveredRoom, RoomVisibility } from './uiContract'
import type { JoinErrorCode } from './useSession'

type Props = {
  busy: boolean
  error: string | null
  /** A classified join failure (dead renderer, resume timeout, ...). Takes
   * precedence over the raw `error` string below when set — see ERROR_KEYS. */
  errorCode: JoinErrorCode | null
  joinFailed?: boolean
  initialProfile: PlayerProfile
  initialRoomId: string
  inviteRoomId?: string | null
  discoveredRooms: DiscoveredRoom[]
  onJoin: (roomId: string, profile: { name: string; color: string }, visibility: RoomVisibility, startWithFriend?: boolean) => void
  onRetryResume?: () => void
  hidden?: boolean
  onPreview?: () => void
  onOpenRealSpace?: () => void
}

// Same pattern as ObjectsPanel's ERROR_KEYS: a classified failure always maps
// to a localized message, so the UI never has to guess how to phrase one.
const ERROR_KEYS: Record<JoinErrorCode, TranslationKey> = {
  renderer: 'join.errorRenderer',
  timeout: 'join.errorTimeout',
  invalidRoom: 'join.roomInvalid',
}

const MANUAL_ERROR_KEYS: Record<JoinErrorCode, TranslationKey> = {
  invalidRoom: 'join.roomInvalid',
  timeout: 'join.manualTimeout',
  renderer: 'join.manualRenderer',
}

export function JoinScreen({ busy, error, errorCode, joinFailed, initialProfile, initialRoomId, inviteRoomId, discoveredRooms, onJoin, onRetryResume, hidden, onPreview, onOpenRealSpace }: Props) {
  const { t } = useTranslation()
  const [roomInput, setRoomInput] = useState(initialRoomId)
  const [name, setName] = useState(initialProfile.name)
  const [color, setColor] = useState(initialProfile.color)
  const [visibility, setVisibility] = useState<RoomVisibility>('private')
  const [manualJoinStarted, setManualJoinStarted] = useState(false)
  const previewButton = useRef<HTMLButtonElement>(null)
  const wasHidden = useRef(hidden)

  useEffect(() => {
    if (wasHidden.current && !hidden) previewButton.current?.focus()
    wasHidden.current = hidden
  }, [hidden])

  const looksLikeLink = /[:/?#]/.test(roomInput)
  const pastedRoomId = looksLikeLink ? roomIdFromInvite(roomInput) : null
  const roomId = pastedRoomId ?? roomInput
  const roomOk = isValidRoomId(roomId)
  const nameOk = name.trim().length > 0 && name.trim().length <= 40
  const canJoin = roomOk && nameOk && !busy

  const join = (id: string, roomVisibility: RoomVisibility, startWithFriend?: boolean) => {
    if (!nameOk || busy) return
    setManualJoinStarted(true)
    onJoin(id, { name: name.trim(), color }, roomVisibility, startWithFriend)
  }

  const submit = (e: Event) => {
    e.preventDefault()
    if (canJoin) join(roomId, visibility)
  }

  const startRoom = () => {
    if (!nameOk || busy) return
    const id = randomRoomId()
    setRoomInput(id)
    join(id, visibility, true)
  }

  // Discovered rooms are already announced as public.
  const joinDiscovered = (id: string) => join(id, 'public')

  const manualFailure = manualJoinStarted && joinFailed
  const errorKeys = manualFailure ? MANUAL_ERROR_KEYS : ERROR_KEYS
  const errorKey = errorCode && Object.hasOwn(errorKeys, errorCode) ? errorKeys[errorCode] : null
  const errorMessage = errorKey ? t(errorKey) : manualFailure ? t('join.manualRetry') : error

  return (
    <div class="join-screen" hidden={hidden}>
      <form class="join-card" onSubmit={submit}>
        <header class="join-brand">
          <div class="join-logo" aria-hidden="true" />
          <h1 class="join-title">{t('app.title')}</h1>
          <p class="join-tagline">{t('app.tagline')}</p>
          <p class="join-tagline">{t('join.activityDescription')}</p>
        </header>

        <button type="button" class="btn btn-primary" disabled={!nameOk || busy} onClick={startRoom}>
          {t('join.startWithFriend')}
        </button>

        {onPreview && (
          <button type="button" class="btn btn-ghost" disabled={busy} ref={previewButton} onClick={onPreview}>
            {t('preview.open')}
          </button>
        )}
        {onOpenRealSpace && (
          <button type="button" class="btn btn-ghost" disabled={busy} onClick={onOpenRealSpace}>
            {t('realSpace.open')}
          </button>
        )}

        <div class="field">
          <label class="field-label" for="join-room">{t('join.roomLabel')}</label>
          <div class="field-row">
            <input
              id="join-room"
              class="input"
              value={roomInput}
              onInput={(e) => setRoomInput((e.target as HTMLInputElement).value)}
              placeholder={t('join.roomPlaceholder')}
              autocomplete="off"
              spellcheck={false}
              aria-describedby={pastedRoomId ? 'join-room-choice' : 'join-room-choice join-room-format'}
              aria-invalid={roomId.length > 0 && !roomOk}
            />
            <button
              type="button"
              class="btn btn-ghost btn-icon-text"
              onClick={() => setRoomInput(randomRoomId())}
              title={t('join.random')}
            >
              <Shuffle size={16} aria-hidden="true" />
              <span>{t('join.random')}</span>
            </button>
          </div>
          <span id="join-room-choice" class="field-hint" style={{ overflowWrap: 'anywhere' }}>
            {pastedRoomId || roomId === inviteRoomId ? t('join.inviteDestination', { roomId }) : t('join.roomChoice')}
          </span>
          {roomId.length > 0 && !roomOk ? (
            <span id="join-room-format" class="field-error">{t(looksLikeLink ? 'join.pastedInviteInvalid' : 'join.roomInvalid')}</span>
          ) : !pastedRoomId && (
            <span id="join-room-format" class="field-hint">{t('join.roomHint')}</span>
          )}
        </div>

        <label class="field">
          <span class="field-label">{t('join.nameLabel')}</span>
          <input
            class="input"
            value={name}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
            placeholder={t('join.namePlaceholder')}
            maxLength={40}
          />
          {name.length > 0 && !nameOk && <span class="field-error">{t('join.nameRequired')}</span>}
        </label>

        <div class="field">
          <span class="field-label">{t('join.colorLabel')}</span>
          <AccentColor value={color} onChange={setColor} label={t('join.colorLabel')} />
        </div>

        <div class="field">
          <span class="field-label">{t('join.languageLabel')}</span>
          <LanguageSelect />
        </div>

        <fieldset class="field join-visibility">
          <legend class="field-label">{t('join.visibility')}</legend>
          <label class="join-visibility-option">
            <input type="radio" name="visibility" value="private" checked={visibility === 'private'} onChange={() => setVisibility('private')} />
            <span>{t('join.inviteOrRoomId')}</span>
          </label>
          <label class="join-visibility-option">
            <input type="radio" name="visibility" value="public" checked={visibility === 'public'} onChange={() => setVisibility('public')} />
            <span>{t('join.listedInPublicRooms')}</span>
          </label>
        </fieldset>

        {errorMessage && (
          <p class="field-error join-error" role="alert">{errorMessage}</p>
        )}

        {onRetryResume && (
          <button type="button" class="btn btn-ghost" disabled={busy} onClick={onRetryResume}>
            {t('resume.retry')}
          </button>
        )}

        <button type="submit" class="btn btn-primary join-submit" disabled={!canJoin}>
          <LogIn size={18} aria-hidden="true" />
          {busy ? t('join.connecting') : t('join.join')}
        </button>

        {discoveredRooms.length > 0 && (
          <div class="room-field">
            <span class="field-label">{t('discover.title')}</span>
            <div class="town-char-list" role="list">
              {discoveredRooms.slice(0, 64).map((room) => (
                <div
                  class="town-char-row"
                  role="listitem"
                  key={room.roomId}
                  tabIndex={0}
                  onClick={() => joinDiscovered(room.roomId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      joinDiscovered(room.roomId)
                    }
                  }}
                >
                  <div class="town-char-info">
                    <span class="town-char-name">{room.roomId}</span>
                    <span class="town-char-summary">{t('discover.peers', { count: room.peerCount })}</span>
                  </div>
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={!nameOk || busy}
                    onClick={(e) => {
                      e.stopPropagation()
                      joinDiscovered(room.roomId)
                    }}
                  >
                    {t('discover.join')}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </form>
    </div>
  )
}
