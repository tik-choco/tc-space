import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { PlayerProfile } from './shared/types'
import { useSession } from './ui/useSession'
import { JoinScreen } from './ui/JoinScreen'
import { ControlsPreview } from './ui/ControlsPreview'
import { GameOverlay } from './ui/GameOverlay'
import { isValidRoomId } from './ui/roomId'
import { loadLastRoomId, saveLastRoomId, saveLocalProfile } from './profile/localProfile'
import { loadResumeState } from './profile/resumeState'
import { useTranslation } from './i18n'

type Props = {
  onOpenRealSpace?: () => void
  autoResume?: boolean
}

export function App({ onOpenRealSpace, autoResume = true }: Props = {}) {
  const session = useSession()
  const [friendRoomId, setFriendRoomId] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const { t } = useTranslation()

  const urlRoomId = useMemo(() => new URLSearchParams(location.search).get('room'), [])
  const invalidInvite = urlRoomId !== null && !isValidRoomId(urlRoomId)
  const storedResume = useMemo(() => loadResumeState(), [])

  // Successful joins sync the room to the URL, so reloading the same room
  // should still resume. A different room or malformed invite skips resume.
  const resumeRecord = !invalidInvite && (urlRoomId === null || urlRoomId === storedResume?.roomId)
    ? storedResume
    : null

  const initialRoomId = useMemo(
    () => invalidInvite ? '' : urlRoomId ?? resumeRecord?.roomId ?? loadLastRoomId(),
    [invalidInvite, urlRoomId, resumeRecord],
  )

  const [resumeUi, setResumeUi] = useState<'active' | 'failed' | 'retrying' | 'inactive'>(
    autoResume && resumeRecord ? 'active' : 'inactive',
  )
  const autoResumeStarted = useRef(false)
  const retryPending = useRef(false)

  // Kick off the auto-resume join exactly once per app load.
  useEffect(() => {
    if (!autoResume || !resumeRecord || autoResumeStarted.current) return
    autoResumeStarted.current = true
    void session.resumeJoin(resumeRecord, session.profile)
    // Mount-only: use the resume record and profile from the initial render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (resumeUi !== 'active' && resumeUi !== 'retrying') return
    if (session.phase === 'idle' || session.phase === 'joining') return
    setResumeUi(session.phase === 'error' ? 'failed' : 'inactive')
  }, [resumeUi, session.phase])

  const retryResume = async () => {
    if (!resumeRecord || retryPending.current) return
    retryPending.current = true
    setResumeUi('retrying')
    try {
      await session.resumeJoin(resumeRecord, session.profile)
    } finally {
      retryPending.current = false
    }
  }

  const cancelResume = useCallback(() => {
    // Flip the UI to JoinScreen immediately; session.cancelResumeJoin() lets
    // the in-flight join/restore notice and tear itself down in the
    // background (best-effort — the underlying network join can't be
    // hard-aborted mid-flight).
    setResumeUi('inactive')
    session.cancelResumeJoin()
  }, [session])

  const handleJoin = useCallback(
    (roomId: string, input: { name: string; color: string }, visibility: 'public' | 'private', startWithFriend?: boolean) => {
      const { avatarCid } = session.profile
      const profile: PlayerProfile = {
        ...input,
        ...(avatarCid ? { avatarCid } : {}),
      }
      saveLocalProfile(profile)
      saveLastRoomId(roomId)
      setResumeUi('inactive')
      setFriendRoomId((previous) => startWithFriend || previous === roomId ? roomId : null)
      void session.join(roomId, profile, visibility)
    },
    [session],
  )

  const joined = session.phase === 'joined'
  const showResume = resumeUi === 'active' && !joined

  return (
    <main class="app-shell">
      <canvas class="world-canvas" ref={session.attachCanvas} />
      {showResume && resumeRecord && (
        <div class="resume-screen">
          <div class="resume-card">
            <span class="resume-spinner" aria-hidden="true" />
            <p class="resume-message">{t('resume.message', { roomId: resumeRecord.roomId })}</p>
            <button type="button" class="btn btn-ghost" onClick={cancelResume}>
              {t('resume.chooseAnotherRoom')}
            </button>
          </div>
        </div>
      )}
      {!joined && !showResume && (
        <JoinScreen
          busy={session.phase === 'joining' || resumeUi === 'retrying'}
          error={session.error ?? (invalidInvite ? t('join.invalidInvite') : null)}
          errorCode={session.errorCode}
          joinFailed={session.phase === 'error'}
          initialProfile={session.profile}
          initialRoomId={initialRoomId}
          inviteRoomId={invalidInvite ? null : urlRoomId}
          discoveredRooms={session.discoveredRooms}
          onJoin={handleJoin}
          hidden={preview}
          onPreview={() => {
            session.setInputEnabled(false)
            setPreview(true)
          }}
          onOpenRealSpace={onOpenRealSpace}
          onRetryResume={resumeUi === 'failed' || resumeUi === 'retrying' ? retryResume : undefined}
        />
      )}
      {preview && (
        <ControlsPreview rendererUnavailable={session.errorCode === 'renderer'} onExit={() => {
          setPreview(false)
          session.setInputEnabled(true)
        }} />
      )}
      {joined && (
        <GameOverlay
          profile={session.profile}
          selfId={session.selfId}
          roomId={session.roomId}
          peerCount={session.peerCount}
          messages={session.messages}
          avatarThumbs={session.avatarThumbs}
          onSendChat={session.sendChat}
          micState={session.micState}
          voice={session.voice}
          onToggleMic={() => void session.toggleMic()}
          onChatFocusChange={(focused) => session.setInputEnabled(!focused)}
          avatars={session.avatars}
          currentAvatarCid={session.currentAvatarCid}
          avatarBusy={session.avatarBusy}
          onUploadAvatar={(file) => void session.uploadAvatar(file)}
          onUploadAvatarToCatalog={(file) => void session.uploadAvatarToCatalog(file)}
          onEquipAvatar={(cid) => void session.equipAvatar(cid)}
          onRemoveAvatar={session.removeAvatar}
          avatarError={session.avatarError}
          onDismissAvatarError={session.clearAvatarError}
          townCharacters={session.townCharacters}
          onEquipTownCharacter={(entry) => void session.equipTownCharacter(entry)}
          onPlaceTownCharacter={(entry) => void session.placeTownCharacter(entry)}
          worlds={session.worlds}
          currentWorld={session.currentWorld}
          worldBusy={session.worldBusy}
          onUploadWorld={session.uploadWorld}
          onApplyWorld={(cid) => void session.applyWorld(cid)}
          onResetWorld={session.resetWorld}
          currentSkybox={session.currentSkybox}
          onSetSkybox={session.setSkybox}
          onRemoveSkybox={session.removeSkybox}
          skyboxError={session.skyboxError}
          worldPolicy={session.worldPolicy}
          onSetWorldPolicy={session.setWorldPolicy}
          onExportWorldManifest={session.exportWorldManifest}
          onImportWorldManifest={session.importWorldManifest}
          objectModels={session.objectModels}
          placedCount={session.placedCount}
          placedCountsByCid={session.placedCountsByCid}
          ownPlacedCount={session.ownPlacedCount}
          orphanCount={session.orphanCount}
          objectBusy={session.objectBusy}
          objectError={session.objectError}
          onUploadObject={session.uploadObject}
          onPlaceObject={session.placeObject}
          onPlaceBox={session.placeBox}
          onClearObjects={session.clearObjects}
          editMode={session.editMode}
          editTool={session.editTool}
          selectedObject={session.selectedObject}
          onSetEditMode={session.setEditMode}
          onSetEditTool={session.setEditTool}
          scaleLocked={session.scaleLocked}
          onSetScaleLocked={session.setScaleLocked}
          onSetObjectScaleAxis={session.setObjectScaleAxis}
          onDeleteSelectedObject={session.deleteSelectedObject}
          onSetObjectScript={session.setObjectScript}
          onSetNpcRadius={session.setNpcRadius}
          onSetNpcVoice={session.setNpcVoice}
          onSetNpcApproachRange={session.setNpcApproachRange}
          onSetNpcChaseRange={session.setNpcChaseRange}
          onSetNpcDialogue={session.setNpcDialogue}
          onSetObjectVolume={session.setObjectVolume}
          onSetObjectAudibleRange={session.setObjectAudibleRange}
          onSetObjectFalloffStart={session.setObjectFalloffStart}
          onSetObjectAudioOffset={session.setObjectAudioOffset}
          onSetObjectScale={session.setObjectScale}
          onSetObjectPosition={session.setObjectPosition}
          onSetObjectRotation={session.setObjectRotation}
          onSetObjectBox={session.setObjectBox}
          onUploadBoxTexture={session.uploadBoxTexture}
          onGenerateBehaviour={session.generateBehaviour}
          scriptProblems={session.scriptProblems}
          getScriptWindows={session.getScriptWindows}
          projectScriptAnchor={session.projectScriptAnchor}
          resolveScriptImage={session.resolveScriptImage}
          onScriptUiEvent={session.onScriptUiEvent}
          onUpdateProfile={session.updateProfile}
          inviteUrl={session.inviteUrl}
          showFriendInvite={friendRoomId === session.roomId}
          onSwitchRoom={(nextRoom) => void session.switchRoom(nextRoom)}
          onLeave={() => {
            setFriendRoomId(null)
            session.leaveRoom()
          }}
          discoveredRooms={session.discoveredRooms}
          roomVisibility={session.roomVisibility}
          onSetRoomVisibility={session.setRoomVisibility}
          onJoinDiscoveredRoom={session.joinDiscoveredRoom}
          onToggleView={session.toggleView}
          onMobileMove={session.setMobileMove}
          onMobileJump={session.setMobileJump}
          onMobileSprint={session.setMobileSprint}
          onMobileCrouch={session.setMobileCrouch}
        />
      )}
    </main>
  )
}
