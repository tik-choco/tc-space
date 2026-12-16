// Orchestrates the three layers: World (3D), RoomSession (P2P), profile/storage
// + the local content catalogs (avatars, worlds, objects). This is the single
// integration point — UI components talk only to this hook.
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type {
  BoxAppearance,
  CatalogItem,
  ChatMessage,
  NpcLineOrder,
  NpcMode,
  PlacedObject,
  PlayerProfile,
  Skybox,
  WorldEditPolicy,
  WorldEnvironment,
} from '../shared/types'
import { World } from '../world/World'
import { Arrival, type ArrivalPeer } from '../world/arrival'
import type { EditTool } from '../world/ObjectEditor'
import { detectWorldFormat } from '../world/worldFormat'
import { effectiveFalloffStart } from '../shared/audioFalloff'
import {
  generateBehaviour,
  type GenerateOutcome,
  type GenerateProgress,
  type GenerateRequest,
} from '../script/generate'
import type { ScriptError, ScriptWindow, UiAnchor } from '../script/ir'
import { scriptPreset } from '../script/presets'
import {
  AUDIBLE_RANGE_DEFAULT,
  BOX_TILE_DEFAULT,
  clampAudibleRange,
  clampAudioOffsetAxis,
  clampBoxSize,
  clampBoxTile,
  clampFalloffStart,
  clampNpcApproachRange,
  clampNpcChaseRange,
  clampNpcRadius,
  clampPosition,
  clampRotation,
  clampScale,
  clampVolume,
  VOLUME_DEFAULT,
  type ObjectScriptInput,
} from './uiContract'
import type { ScreenProjection } from './ScriptWindow'
import { detectPlacedAsset, MAX_PLACEABLE_BYTES, MAX_SKYBOX_BYTES, SKYBOX_MIME_TYPES } from '../world/mediaFormat'
import { shrinkImageForPlacement } from '../storage/imageResize'
import { captureMediaThumbnail } from '../world/mediaThumbnail'
import { extractVrmThumbnail } from '../world/vrmLoader'
import { RoomSession } from '../net/RoomSession'
import { OBJECT_NAME_MAX_LEN, ROOM_ID_RE } from '../net/protocol'
import { DiscoverySession, type DiscoveredRoom } from '../net/DiscoverySession'
import { RemoteAudioSink, attachVoiceDebug, type VoiceSnapshot } from './remoteAudio'
import { getVoiceSetting } from '../voice/voiceSettings'
import type { VoiceUi } from '../voice/types'
import { vrsnsDebug } from '../lib/debugHook'
import { loadRoomVisibility, saveRoomVisibility } from './roomVisibility'
import {
  addForeignToCatalog,
  addToCatalog,
  catalogBytes,
  catalogHasThumb,
  hydrateCatalogThumbs,
  listCatalog,
  localUploadBytes,
  placeableAssetOf,
  removeFromCatalog,
  setCatalogThumb,
  worldFormatOf,
  type CatalogKind,
} from '../storage/catalog'
import { migrateLegacyForeignAvatars } from '../storage/foreignMigration'
import { publishVrmBytes, vrmBytesFromCid } from '../storage/vrmSource'
import { ObjectRegistry } from './objectRegistry'
import { loadWorldSave, saveWorldSave } from '../storage/worldSave'
import { sanitizeManifestFilename, serializeWorldManifest, type WorldManifest } from '../storage/worldManifest'
import {
  clampUserName,
  loadLocalProfile,
  normalizeColor,
  saveLastRoomId,
  saveLocalProfile,
} from '../profile/localProfile'
import {
  clearResumeState,
  loadResumeState,
  updateResumeState,
  type ResumeState,
} from '../profile/resumeState'
import {
  listTownCharacters,
  loadTownCharacterPersona,
  subscribeTownCharacters,
  type CharacterIndexEntry,
} from '../interop/townCharacters'
import { MAX_VRM_BYTES, sha256Hex, vrmBytesByChecksum } from '../interop/vrmLibrary'
import { inspectAvatar, inspectAvatarUsage, isPrivateAvatarId, privateAvatarId, resolveAvatarShare } from '../avatar/share'
import { defaultShareDeps } from '../avatar/defaultDeps'
import { SPACE_SOURCE_NAME, startCatalogInbox } from '../interop/spaceInbox'
import { syncLocationToUrl, withoutRoomParam, withRoomParam } from './roomUrl'
import { NpcRuntime, type NpcPlacement, type NpcSpeaker } from '../npc/NpcRuntime'
import { NPC_LIMITS } from '../npc/limits'
import { createNpcVoice } from '../npc/NpcVoice'
import { createLoudnessSource } from '../lib/audioLoudness'
import { runLlmTask } from '../lib/aiClient'
import { publishSpeech, retrieveSpeech } from '../lib/speechSharing'
import { t } from '../i18n'

export type SessionPhase = 'idle' | 'joining' | 'joined' | 'error'
export type MicState = 'off' | 'on' | 'pending' | 'error'
export type RoomVisibility = 'public' | 'private'
/** Why an attempted placeable upload was rejected (the panel localizes it). */
export type ObjectUploadError = 'tooLarge' | 'invalid'
/** Why an attempted skybox upload was rejected (WorldPanel localizes it). Same shape as ObjectUploadError, kept distinct since the two gate unrelated uploads. */
export type SkyboxUploadError = 'tooLarge' | 'invalid'
/**
 * Machine-readable reason a join landed in phase 'error', for the cases we
 * can give the user a real explanation for instead of a raw exception
 * message: 'renderer' when World construction itself threw (no WebGL — see
 * attachCanvas), 'timeout' when a resume join never settled within
 * RESUME_JOIN_TIMEOUT_MS. Anything else (a bad room id, a protocol failure)
 * still only has the plain `error` string — this is additive, not a
 * replacement for it.
 */
export type JoinErrorCode = 'renderer' | 'timeout' | 'invalidRoom'
export type AvatarLoadError = 'invalid' | 'usageBlocked'
export type { EditTool }
export type { WorldEditPolicy }

export type SessionApi = {
  phase: SessionPhase
  error: string | null
  /** Machine-readable reason `phase` is 'error', when it's one we can localize (see JoinErrorCode). Null for a plain error, where `error`'s raw message is all there is. */
  errorCode: JoinErrorCode | null
  selfId: string | null
  roomId: string
  peerCount: number
  messages: ChatMessage[]
  avatarThumbs: Readonly<Record<string, string>>
  micState: MicState
  voice: VoiceUi
  profile: PlayerProfile
  inviteUrl: string
  // discovery (public room gossip lobby)
  discoveredRooms: DiscoveredRoom[]
  roomVisibility: RoomVisibility
  setRoomVisibility: (v: RoomVisibility) => void
  joinDiscoveredRoom: (roomId: string) => void
  // content catalogs + current selections
  avatars: CatalogItem[]
  worlds: CatalogItem[]
  objectModels: CatalogItem[]
  townCharacters: CharacterIndexEntry[]
  currentAvatarCid: string | null
  currentWorld: WorldEnvironment | null
  /** Shared skybox image, independent of currentWorld (see Skybox's doc) — null means no sky is set. */
  currentSkybox: Skybox | null
  placedCount: number
  /** Visible placements grouped by their catalog/content cid. */
  placedCountsByCid: Readonly<Record<string, number>>
  /** How many of the placed objects are ours — the only ones we may edit. */
  ownPlacedCount: number
  /** Room-wide advisory rule for who may edit the world (see setWorldPolicy). */
  worldPolicy: WorldEditPolicy
  /** Placements left behind by peers who have gone: shown, but owned by nobody. */
  orphanCount: number
  /** In-world editing of already-placed objects is active. */
  editMode: boolean
  editTool: EditTool
  /** The placement the editor currently has selected, if any. */
  selectedObject: PlacedObject | null
  avatarBusy: boolean
  worldBusy: boolean
  objectBusy: boolean
  /** Last placeable upload rejection, cleared when the next upload starts. */
  objectError: ObjectUploadError | null
  /**
   * Set when the local player's own avatar failed to load — the world is
   * left showing the primitive fallback instead. Cleared at the start of the
   * next upload/equip attempt, or explicitly via clearAvatarError (e.g. the
   * panel's dismiss button, or picking a different avatar).
   */
  avatarError: AvatarLoadError | null
  // lifecycle
  join: (roomId: string, profile: PlayerProfile, visibility?: RoomVisibility) => Promise<void>
  /**
   * Saved-room join used at startup and for explicit retries: joins
   * the recorded room, then (if not cancelled) restores the room's shared
   * world and the local player's last position. See app.tsx's resume overlay.
   */
  resumeJoin: (state: ResumeState, profile: PlayerProfile) => Promise<void>
  /** Best-effort cancel of an in-flight resumeJoin — leaves cleanly once noticed. */
  cancelResumeJoin: () => void
  switchRoom: (roomId: string, visibility?: RoomVisibility) => Promise<void>
  leave: () => void
  /** User-initiated leave (menu button): leaves and clears the resume record. */
  leaveRoom: () => void
  // chat + voice
  sendChat: (text: string) => void
  toggleMic: () => Promise<void>
  setInputEnabled: (enabled: boolean) => void
  // avatar
  uploadAvatar: (file: File) => Promise<void>
  /** Catalogs a VRM without equipping it — the drag-and-drop "save to inventory only" path (dropImport.ts / DropImportOverlay.tsx). uploadAvatar above always equips, so this is a genuinely separate call, not an option on it. */
  uploadAvatarToCatalog: (file: File) => Promise<void>
  equipAvatar: (cid: string | null) => Promise<void>
  equipTownCharacter: (entry: CharacterIndexEntry) => Promise<void>
  removeAvatar: (cid: string) => void
  /** Dismisses the current avatar load error. */
  clearAvatarError: () => void
  // world
  /** Resolves the new catalog item's cid (or null on failure) so a caller — the drag-and-drop "add to world" path — can chain straight into applyWorld without re-deriving it. */
  uploadWorld: (file: File) => Promise<string | null>
  applyWorld: (cid: string) => Promise<void>
  resetWorld: () => void
  /**
   * Uploads an image and sets it as the room's shared skybox — independent of
   * the world environment (see Skybox's doc), so this works the same whether
   * the default grid or a loaded environment is currently active. Follows
   * applyWorld's pattern (worldPolicy 'locked' gate, worldBusy, broadcast,
   * autosave) but does NOT catalog the upload — see the implementation's own
   * doc for why. Rejects (setting skyboxError instead of throwing) a file
   * that is not image/jpeg|png|webp or exceeds MAX_SKYBOX_BYTES.
   */
  setSkybox: (file: File) => Promise<void>
  /** Clears the room's shared skybox, restoring the default background. Same gating as setSkybox. */
  removeSkybox: () => void
  /** Last skybox upload rejection, cleared when the next attempt starts. */
  skyboxError: SkyboxUploadError | null
  /** Announces who may edit this room's world (advisory, last writer wins). */
  setWorldPolicy: (policy: WorldEditPolicy) => void
  /**
   * Snapshots the room as it currently renders — the shared environment plus
   * every visible placement (ours, peers', and orphans — see the function's
   * own doc for why this differs from worldSave.ts's own()-only autosave) —
   * into the portable manifest format (storage/worldManifest.ts), for
   * WorldPanel's Export button. Returns null before a World exists
   * (defensive; the button is only reachable once joined). The actual
   * Blob/anchor download is WorldPanel's job, not this hook's — see that
   * file for why.
   */
  exportWorldManifest: () => { manifest: WorldManifest; filename: string } | null
  /**
   * Applies an already-parsed, already-user-confirmed manifest (WorldPanel
   * reads the file, runs it through parseWorldManifest, and shows the
   * unavailable-asset count before ever calling this). Gated on worldPolicy
   * exactly like every other world-mutating action. See the implementation's
   * own doc for exactly what "applies" means for the objects and the
   * environment.
   */
  importWorldManifest: (manifest: WorldManifest) => Promise<void>
  // objects
  /** Resolves the new catalog item's cid (or null on failure) — see uploadWorld's doc for why. */
  uploadObject: (file: File) => Promise<string | null>
  /**
   * Places one catalog item in front of the local player and drops into edit
   * mode with it selected. `batchIndex` exists for a multi-file drop (the
   * drag-and-drop overlay calling this once per file): omitted, or 0, is
   * exactly today's single-placement behaviour — same anchor position, same
   * selection. Anything greater fans that placement out sideways from the
   * same anchor, relative to the placer's own facing, so a batch drop doesn't
   * stack every object on top of the first one — see the implementation for
   * the exact offset.
   */
  placeObject: (cid: string, batchIndex?: number) => Promise<void>
  /**
   * Places a default 1m box primitive in front of the local player (task
   * #24). Unlike placeObject there is no catalog item or bytes to resolve —
   * a box carries none (see PlacedObject.box's doc) — so this builds the
   * whole PlacedObject itself and publishes it the same way every other
   * placement is: claim + commitOwnObjects + reconcileObjects, then drops
   * into edit mode with the new box selected.
   */
  placeBox: () => Promise<void>
  /** Places a tc-town character into the world as an NPC (R5) — see CharactersPanel's "Place in world". */
  placeTownCharacter: (entry: CharacterIndexEntry) => Promise<void>
  clearObjects: () => void
  // editing already-placed objects (own placements only)
  setEditMode: (enabled: boolean) => void
  setEditTool: (tool: EditTool) => void
  /** The scale gizmo's lock — true means every drag scales all axes together. */
  scaleLocked: boolean
  setScaleLocked: (locked: boolean) => void
  /** Edits ONE axis of a placement's scale (the unlocked mode). */
  setObjectScaleAxis: (id: string, axis: 'x' | 'y' | 'z', value: number) => void
  deleteSelectedObject: () => void
  // scripting: attach a preset or generated behaviour, render its windows, surface problems
  /** Attaches a built-in preset or a generated graph (src/script/generate.ts) to a placement, or clears its script when null. Gated the same as any other edit. */
  setObjectScript: (id: string, script: ObjectScriptInput) => void
  /** Edits an NPC placement's hearing radius (R5 follow-up), clamped to NPC_LIMITS. Gated the same as any other edit. */
  setNpcRadius: (id: string, radius: number) => void
  /**
   * Edits an NPC placement's TTS voice override, in-world. `voiceName` empty
   * clears the override — that means "use whatever the shared LLM config's
   * TTS default resolves to" (see src/lib/ttsClient.ts), NOT "re-inherit the
   * tc-town character's voice": the tc-town value was copied into the
   * placement once, at placement time, and only re-placing the character
   * re-reads it. Gated the same as any other edit.
   */
  setNpcVoice: (id: string, voiceName: string) => void
  /**
   * Edits an NPC placement's approach-trigger radius (task #23 follow-up),
   * clamped to NPC_LIMITS.min/maxApproachRange. `undefined` clears the field
   * (the approach-walk feature goes off), matching NpcBinding.approachRange's
   * own "absent means off" contract. Gated the same as any other edit.
   */
  setNpcApproachRange: (id: string, range: number | undefined) => void
  /**
   * Edits an NPC's chase-leash radius (per-NPC chaseRange override, clamped
   * to NPC_LIMITS.min/maxChaseRange and never below the placement's own
   * approachRange). `undefined` clears the field ("auto" — the default leash
   * approachRange x CHASE_LEASH_FACTOR). Gated the same as any other edit.
   */
  setNpcChaseRange: (id: string, range: number | undefined) => void
  /**
   * Edits an NPC's mode/lines/lineOrder (R8's fixed-lines dialogue). Gated the
   * same as any other edit; see the implementation's own doc for the
   * normalization applied and why `lines` rides the wire on the placement
   * itself while the persona never does.
   */
  setNpcDialogue: (id: string, dialogue: { mode: NpcMode; lines: string[]; lineOrder: NpcLineOrder }) => void
  /** Edits an 'audio'/'video' placement's own playback volume multiplier, clamped to VOLUME_MIN/MAX (net/protocol.ts). Gated the same as any other edit. */
  setObjectVolume: (id: string, volume: number) => void
  /** Edits an 'audio'/'video' placement's audible range, clamped to AUDIBLE_RANGE_MIN/MAX (net/protocol.ts). Gated the same as any other edit. */
  setObjectAudibleRange: (id: string, range: number) => void
  /**
   * Edits an 'audio'/'video' placement's full-volume radius (PlacedObject.
   * falloffStart), clamped to FALLOFF_START_MIN/MAX (net/protocol.ts). Gated
   * the same as any other edit. See shared/audioFalloff.ts's
   * effectiveFalloffStart for why this is clamped to its own bounds here but
   * NOT against the placement's current audibleRange — that relationship is
   * enforced at read time instead, since the two fields are edited
   * independently.
   */
  setObjectFalloffStart: (id: string, falloffStart: number) => void
  /**
   * Edits an 'audio'/'video' placement's sound-source offset (PlacedObject.
   * audioOffset), each axis clamped to ±AUDIO_OFFSET_LIMIT (net/protocol.ts).
   * Gated the same as any other edit; all three axes travel together, same
   * reasoning as setObjectPosition below.
   */
  setObjectAudioOffset: (id: string, offset: { x: number; y: number; z: number }) => void
  /**
   * Edits any placement's uniform scale by exact number, clamped to
   * SCALE_MIN/SCALE_MAX (net/protocol.ts) — the same bounds
   * parsePlacedObject clamps a peer's scale to on the wire. The numeric
   * counterpart to dragging the Resize gizmo (EditToolbar's size field);
   * unlike setObjectVolume/setObjectAudibleRange this is NOT limited to
   * 'audio'/'video' placements, since every placement has a scale. Gated
   * the same as any other edit.
   */
  setObjectScale: (id: string, scale: number) => void
  /**
   * Edits any placement's world position by exact number, clamped to
   * ±EDIT_POS_LIMIT (uiContract.ts's clampPosition) — the numeric
   * counterpart to dragging the Move gizmo (task #26). Gated the same as any
   * other edit.
   */
  setObjectPosition: (id: string, position: { x: number; y: number; z: number }) => void
  /**
   * Edits any placement's Y rotation by exact number, in RADIANS — the
   * numeric counterpart to dragging the Rotate gizmo (task #26). EditToolbar
   * shows/accepts degrees and converts at its own boundary; this stays in
   * the same unit PlacedObject.rotationY has always used. Gated the same as
   * any other edit.
   */
  setObjectRotation: (id: string, radians: number) => void
  /**
   * Edits a 'box' placement's appearance (task #24): merges `patch` into the
   * placement's current BoxAppearance, clamps sx/sy/sz to BOX_SIZE_MIN/MAX
   * and textureTile to BOX_TILE_MIN/MAX (net/protocol.ts — the same bounds
   * parseBoxAppearance clamps a peer's box to on the wire), and publishes
   * the result. Gated the same as any other edit; a no-op for anything that
   * isn't currently a 'box' placement.
   */
  setObjectBox: (id: string, patch: Partial<BoxAppearance>) => void
  /**
   * Publishes an image's bytes to the shared content store for use as a
   * box's texture, resolving the published cid (or null on failure) —
   * EditToolbar's texture-upload button feeds the result straight into
   * setObjectBox. The same shrink-then-publish chain uploadObject uses
   * (shrinkImageForPlacement, then the store publish), but deliberately
   * WITHOUT a catalog entry: a box's texture is authored inline on the
   * placement (BoxAppearance.textureCid), not a reusable item a person picks
   * from a library later, so there is nothing here worth remembering in the
   * objects catalog the way an uploaded prop or media file is.
   */
  uploadBoxTexture: (file: File) => Promise<string | null>
  /**
   * Runs the natural-language "describe it" generator against the configured
   * model. Exposed straight from src/script/generate.ts (no session state
   * involved) so the UI layer never imports that module itself — see
   * uiContract.ts's onGenerateBehaviour.
   */
  generateBehaviour: (
    request: GenerateRequest,
    onProgress?: (progress: GenerateProgress) => void,
  ) => Promise<GenerateOutcome>
  /** Validation/runaway problems per placement id, polled while joined (see the effect below — this is inherently dynamic, not event-driven). */
  scriptProblems: Map<string, ScriptError[]>
  /** Every script window currently open. Call fresh each frame — never memoize the result. */
  getScriptWindows: () => ScriptWindow[]
  /** Projects a script window's anchor to screen space this frame. */
  projectScriptAnchor: (anchor: UiAnchor) => ScreenProjection | null
  /** Resolves a script's ui/image `cid` to a blob URL via the same content store avatars/media use. */
  resolveScriptImage: (cid: string) => string | null
  /** A button inside one of a script's windows was pressed. */
  onScriptUiEvent: (scriptId: string, event: string) => void
  // profile + camera + mobile
  updateProfile: (patch: { name?: string; color?: string }) => void
  toggleView: () => void
  setMobileMove: (x: number, y: number) => void
  setMobileJump: (pressed: boolean) => void
  setMobileSprint: (pressed: boolean) => void
  /** Crouch toggle (R10) — wired identically to setMobileSprint. */
  setMobileCrouch: (pressed: boolean) => void
  attachCanvas: (canvas: HTMLCanvasElement | null) => void
}

const MAX_MESSAGES = 200
/** Chat name color for script `say` output — the same muted gray used for an
 * as-yet-unprofiled remote player, so a script's line reads as "not a
 * person" without needing its own palette entry. */
const SCRIPT_CHAT_COLOR = '#8a8f9d'
/** How often scriptProblems() is re-polled from the World while joined. It is
 * a dynamic fact (a script can go from healthy to runaway-halted between
 * frames), but the editor's warning icon does not need frame-rate accuracy —
 * this just needs to be fast enough that "I attached a broken behaviour" is
 * visibly flagged, not fast enough to animate. */
const SCRIPT_PROBLEMS_POLL_MS = 500
/**
 * How long a join waits for the peers' MSG_WORLD / MSG_LOCK replay before
 * restoring the room-wide half of its own autosave. Anyone already in the room
 * is the better authority on what the world currently is.
 */
const RESUME_WORLD_WAIT_MS = 2000
/** How often the local player's pose is snapshotted into the resume record while joined. */
const RESUME_POSITION_SAVE_INTERVAL_MS = 5000
/**
 * How long resumeJoin waits for the recorded room's join() to settle before
 * giving up on the UI's behalf. RoomSession.join() has no abort signal, so
 * this cannot cancel the underlying network attempt — it only stops the
 * resume overlay from spinning forever when a peer/relay never answers.
 */
const RESUME_JOIN_TIMEOUT_MS = 25_000
/** How often NpcRuntime.observe() is fed fresh player positions for proximity greetings — a per-second cadence is plenty for "someone just walked up", see the R5 contract's §3. */
const NPC_OBSERVE_INTERVAL_MS = 1000
/** How often a newcomer's placement beside the others is reconsidered, for the few seconds it takes. */
const ARRIVAL_INTERVAL_MS = 250
/** Loudness at or below which an NPC's TTS is treated as silence rather than speech. Well above the analyser's noise floor, well below any voiced sound. */
const NPC_SILENCE_LEVEL = 0.02
/** How long an NPC's voice must stay silent before its utterance is considered over. Longer than the gap between words, so a pause mid-sentence never ends the line early. */
const NPC_SILENCE_HOLD_MS = 1200
let speechSerial = 0
function createSpeechId(): string {
  speechSerial = (speechSerial + 1) >>> 0
  return `${Date.now().toString(36)}-${speechSerial.toString(36)}`
}
/** Default appearance for a freshly authored box (placeBox) — mirrors net/protocol.ts's parsePlacedObject fallback exactly, so a box just placed and a wire-decoded box with no appearance render identically. */
const DEFAULT_BOX_APPEARANCE: BoxAppearance = { sx: 1, sy: 1, sz: 1, color: '#9e9e9e' }
/**
 * Drop distance in front of the player for placeBox. Unlike a thin model, a
 * box has real bulk right at its anchor point, so WorldObjects' own
 * non-media default (1.5m) put its near face inside the avatar: half the
 * box's own depth (0.5m for the 1m default) plus the avatar's own radius
 * plus a small clearance margin land around 2.5m before the box actually
 * sits clear of the player.
 */
const BOX_PLACE_DISTANCE = 2.5
/**
 * Lateral spacing between fanned-out placements in a multi-file drop (see
 * placeObject's batchIndex). Modest on purpose: this only has to pull
 * objects apart enough that a batch reads as separate items instead of a
 * single overlapping stack, not scatter them out of the placer's view.
 */
const BATCH_FAN_SPACING = 1.5

/** Schedules a thumbnail capture one rendered frame out (rAF, or a short timeout where unavailable). */
function scheduleNextFrame(cb: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(cb)
  else setTimeout(cb, 100)
}

function computeInviteUrl(roomId: string): string {
  return withRoomParam(roomId)?.toString() ?? ''
}

async function resolveBytes(cid: string): Promise<Uint8Array | null> {
  try {
    return await catalogBytes(cid)
  } catch (e) {
    console.debug('resolveBytes failed', cid, e)
    return null
  }
}

/**
 * Resolves a tc-town character's VRM to bytes plus a citable mistlib cid — the
 * single source of truth equipTownCharacter and placeTownCharacter both build
 * on, so this resolution exists exactly once (R5 contract §6).
 *
 * `vrmChecksum` is the ONLY field either side actually verifies, so it drives
 * the whole resolution. The shared tc-vrm-viewer library is tried first: it is
 * a same-origin IndexedDB read with no network or mist involved, and
 * interop/vrmLibrary.ts re-verifies the digest itself before returning bytes.
 * A `vrmCid` is only a fallback for a character whose model this browser has
 * never held locally, and bytes fetched that way are hashed and checked
 * against the same checksum before being trusted — a cid names content we did
 * not produce, so "tc-town published it" is not on its own a reason to load it
 * into a VRM parser. Null when neither carrier resolves to anything usable.
 *
 * Local library bytes get a private catalog key. Callers can publish the
 * bytes after checking their usage terms.
 */
async function resolveTownCharacterVrm(
  entry: CharacterIndexEntry,
): Promise<{ cid: string; bytes: Uint8Array } | null> {
  if (!entry.vrmChecksum) return null
  const local = await vrmBytesByChecksum(entry.vrmChecksum)
  if (local) return { cid: privateAvatarId(entry.vrmChecksum), bytes: local }
  if (!entry.vrmCid) return null
  const fetched = await vrmBytesFromCid(entry.vrmCid)
  // Capped the way avatar equip has always bounded an externally-cited asset:
  // an oversized blob must not be pulled into memory unbounded, and checking
  // before hashing keeps a hostile cid from costing us a digest over it.
  if (fetched.byteLength > MAX_VRM_BYTES) {
    throw new Error('tc-town character VRM exceeds the maximum accepted size')
  }
  if ((await sha256Hex(fetched)) !== entry.vrmChecksum) {
    throw new Error('vrm checksum mismatch for tc-town character')
  }
  return { cid: entry.vrmCid, bytes: fetched }
}

/**
 * Our own NPCs, capped at NPC_LIMITS.maxOwnedNpcs — what feeds
 * NpcRuntime.setPlacements() whenever the owned set changes (see
 * commitOwnObjects below). Array order, not Map iteration order, decides
 * which NPCs get dropped if a session somehow exceeds the cap.
 */
function ownNpcPlacements(own: PlacedObject[]): NpcPlacement[] {
  const out: NpcPlacement[] = []
  for (const o of own) {
    if (o.kind !== 'npc' || !o.npc) continue
    out.push({
      objectId: o.id,
      characterId: o.npc.characterId,
      name: o.name,
      radius: o.npc.radius,
      x: o.x,
      y: o.y,
      z: o.z,
      // Carried straight through from the binding (R8) — mode/lines/lineOrder
      // are absent on every placement that predates fixed-line NPCs, and
      // NpcRuntime treats an absent mode as 'ai', matching NpcBinding's own
      // "absent means the default" contract.
      mode: o.npc.mode,
      lines: o.npc.lines,
      lineOrder: o.npc.lineOrder,
    })
    if (out.length >= NPC_LIMITS.maxOwnedNpcs) break
  }
  return out
}

/**
 * Patches thumbs from a (possibly stale-by-now) hydration result into the
 * *current* list, matched by cid — never replaces the list wholesale. That
 * way a hydration that resolves after the list has since changed (item
 * added/removed/reordered by a later upload) only fills in thumbs for items
 * that are still present, instead of clobbering the newer list with a stale
 * snapshot. Returns the same array reference when nothing changed, so it's
 * safe to call unconditionally from a setState updater.
 */
function mergeCatalogThumbs(prev: CatalogItem[], hydrated: CatalogItem[]): CatalogItem[] {
  const hydratedByCid = new Map(hydrated.map((i) => [i.cid, i]))
  let changed = false
  const next = prev.map((item) => {
    if (item.thumb) return item
    const match = hydratedByCid.get(item.cid)
    if (!match?.thumb) return item
    changed = true
    return { ...item, thumb: match.thumb }
  })
  return changed ? next : prev
}

/**
 * True when two script-problem snapshots carry the same diagnostics: same
 * object ids, each with the same errors (code/message/node) in the same
 * order. ScriptRuntime.problems() builds a brand-new Map on every call even
 * when nothing changed, so the poll below needs this to avoid pushing a
 * fresh (but equivalent) Map into state every SCRIPT_PROBLEMS_POLL_MS —
 * which would re-render the unmemoized problem-overlay tree forever, on a
 * healthy room, for nothing.
 */
function sameScriptProblems(a: Map<string, ScriptError[]>, b: Map<string, ScriptError[]>): boolean {
  if (a.size !== b.size) return false
  for (const [id, errorsA] of a) {
    const errorsB = b.get(id)
    if (!errorsB || errorsA.length !== errorsB.length) return false
    for (let i = 0; i < errorsA.length; i++) {
      const x = errorsA[i]
      const y = errorsB[i]
      if (x.code !== y.code || x.message !== y.message || x.node !== y.node) return false
    }
  }
  return true
}

const EMPTY_VOICE: VoiceSnapshot = { blocked: false, selfSpeaking: false, voices: {} }

export function useSession(): SessionApi {
  const worldRef = useRef<World | null>(null)
  const sessionRef = useRef<RoomSession | null>(null)
  const audioRef = useRef<RemoteAudioSink | null>(null)
  // Who is in the room, for the voice panel (the sink only knows who has a track).
  const voicePeersRef = useRef(new Map<string, { name: string; color: string }>())
  const [voiceView, setVoiceView] = useState<VoiceSnapshot>(EMPTY_VOICE)
  /** What the last toggleMic asked for, and which call is newest (see toggleMic). */
  const micWantRef = useRef(false)
  const micSeqRef = useRef(0)
  const profileRef = useRef<PlayerProfile>(loadLocalProfile())
  /** Who is responsible for which placement; its union drives the scene. */
  const objects = useRef(new ObjectRegistry())

  const [phase, setPhase] = useState<SessionPhase>('idle')
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<JoinErrorCode | null>(null)
  const [roomId, setRoomId] = useState('')
  const [peerCount, setPeerCount] = useState(0)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [micState, setMicState] = useState<MicState>('off')
  const [profile, setProfileState] = useState<PlayerProfile>(profileRef.current)

  const [avatars, setAvatars] = useState<CatalogItem[]>(() => listCatalog('avatar'))
  const [remoteAvatarThumbs, setRemoteAvatarThumbs] = useState<Readonly<Record<string, string>>>({})
  const [worlds, setWorlds] = useState<CatalogItem[]>(() => listCatalog('world'))
  const [objectModels, setObjectModels] = useState<CatalogItem[]>(() => listCatalog('object'))
  const [townCharacters, setTownCharacters] = useState<CharacterIndexEntry[]>(() => listTownCharacters())
  const [currentAvatarCid, setCurrentAvatarCid] = useState<string | null>(
    profileRef.current.avatarCid ?? null,
  )
  const [currentWorld, setCurrentWorld] = useState<WorldEnvironment | null>(null)
  const [currentSkybox, setCurrentSkybox] = useState<Skybox | null>(null)
  const [placedCount, setPlacedCount] = useState(0)
  const [placedCountsByCid, setPlacedCountsByCid] = useState<Readonly<Record<string, number>>>({})
  const [ownPlacedCount, setOwnPlacedCount] = useState(0)
  const [worldPolicy, setWorldPolicyState] = useState<WorldEditPolicy>('owner')
  const [orphanCount, setOrphanCount] = useState(0)
  const [editMode, setEditModeState] = useState(false)
  const [editTool, setEditToolState] = useState<EditTool>('move')
  // Uniform by default — per-axis scaling is opt-in per editing session (see
  // setScaleLocked's doc; the ObjectEditor gizmo starts locked to match).
  const [scaleLocked, setScaleLockedState] = useState(true)
  const [selectedObject, setSelectedObject] = useState<PlacedObject | null>(null)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [worldBusy, setWorldBusy] = useState(false)
  const [objectBusy, setObjectBusy] = useState(false)
  const [objectError, setObjectError] = useState<ObjectUploadError | null>(null)
  const [avatarError, setAvatarError] = useState<AvatarLoadError | null>(null)
  const [skyboxError, setSkyboxError] = useState<SkyboxUploadError | null>(null)
  const [scriptProblems, setScriptProblems] = useState<Map<string, ScriptError[]>>(new Map())

  // cid -> blob URL cache for script ui/image nodes, through the same
  // content-store path avatars and placed media already resolve bytes from.
  // resolveScriptImage must be synchronous (ScriptWindowLayer calls it at
  // render time), so a cache miss kicks off the async fetch in the
  // background and returns null for this frame; the image appears once the
  // fetch resolves and bumps scriptImageTick to force a re-render.
  const scriptImageCache = useRef(new Map<string, string>())
  const scriptImagePending = useRef(new Set<string>())
  const [, setScriptImageTick] = useState(0)

  // Guards catalog-thumb hydration (below) against setting state after unmount.
  const mountedRef = useRef(true)
  const avatarThumbBackfills = useRef(new Set<string>())
  const remoteAvatarThumbRequests = useRef(new Set<string>())
  const objectThumbBackfills = useRef(new Set<string>())
  useEffect(() => () => { mountedRef.current = false }, [])

  /**
   * Kicks off async thumbCid -> data-URL hydration for a just-loaded catalog
   * list and patches the result into state once it resolves — the raw list
   * (thumbCid items showing as blank) is set immediately by the caller so the
   * UI never stalls on the content-store fetch. Uses mergeCatalogThumbs so a
   * hydration that resolves after the list changed again only fills in thumbs
   * for cids still present, and mountedRef so it never sets state post-unmount.
   */
  const hydrateThumbs = useCallback(
    (kind: CatalogKind, items: CatalogItem[], setter: (updater: (prev: CatalogItem[]) => CatalogItem[]) => void) => {
      void hydrateCatalogThumbs(kind, items).then((hydrated) => {
        if (!mountedRef.current) return
        setter((prev) => mergeCatalogThumbs(prev, hydrated))
      })
    },
    [],
  )

  /**
   * Avatar uploads historically never received catalog thumbnails. Extract
   * the creator-provided image embedded in both new and legacy VRMs and
   * persist it so the avatar picker has visual cards without photographing
   * the 3D model ourselves. A VRM with no embedded image stays a letter tile.
   */
  const backfillAvatarThumbs = useCallback((items: CatalogItem[]) => {
    void (async () => {
      for (const item of items) {
        if (item.thumb || catalogHasThumb('avatar', item.cid) || avatarThumbBackfills.current.has(item.cid)) continue
        avatarThumbBackfills.current.add(item.cid)
        try {
          const bytes = await catalogBytes(item.cid)
          const thumb = await extractVrmThumbnail(bytes)
          if (!thumb) continue
          await setCatalogThumb('avatar', item.cid, thumb)
          if (mountedRef.current) {
            setAvatars((prev) => mergeCatalogThumbs(prev, [{ ...item, thumb }]))
          }
        } catch {
          // Best-effort: an unavailable/corrupt avatar stays a letter tile.
        } finally {
          avatarThumbBackfills.current.delete(item.cid)
        }
      }
    })()
  }, [])

  /** Extracts an in-memory embedded thumbnail for a remote avatar that is not in our catalog. */
  const captureRemoteAvatarThumb = useCallback((cid: string) => {
    if (catalogHasThumb('avatar', cid) || remoteAvatarThumbRequests.current.has(cid)) return
    remoteAvatarThumbRequests.current.add(cid)
    void (async () => {
      try {
        const bytes = await catalogBytes(cid)
        const thumb = await extractVrmThumbnail(bytes)
        if (thumb && mountedRef.current) {
          setRemoteAvatarThumbs((prev) => (prev[cid] ? prev : { ...prev, [cid]: thumb }))
        }
      } catch {
        // Chat keeps its colored initial when the remote model is unavailable.
      } finally {
        remoteAvatarThumbRequests.current.delete(cid)
      }
    })()
  }, [])

  /**
   * Older object entries predate model thumbnails. Fill those in lazily from
   * their catalog bytes, one at a time, and persist them through the same
   * thumbCid path used by new uploads. Existing thumbnails and audio entries
   * are deliberately skipped.
   */
  const backfillObjectThumbs = useCallback((items: CatalogItem[]) => {
    void (async () => {
      for (const item of items) {
        if (item.thumb || catalogHasThumb('object', item.cid) || objectThumbBackfills.current.has(item.cid)) continue
        const asset = placeableAssetOf(item.cid)
        if (asset.kind === 'audio') continue
        objectThumbBackfills.current.add(item.cid)
        try {
          const bytes = await catalogBytes(item.cid)
          const thumb = await captureMediaThumbnail(bytes, asset.kind, asset.mime)
          if (!thumb) continue
          await setCatalogThumb('object', item.cid, thumb)
          if (mountedRef.current) {
            setObjectModels((prev) => mergeCatalogThumbs(prev, [{ ...item, thumb }]))
          }
        } catch {
          // Best-effort: an unavailable/corrupt legacy item stays a letter tile.
        } finally {
          objectThumbBackfills.current.delete(item.cid)
        }
      }
    })()
  }, [])

  // Hydrate the initial catalog lists once on mount (they're loaded raw above
  // via useState's lazy initializer, before any thumbCid is resolved).
  useEffect(() => {
    const avatars = listCatalog('avatar')
    hydrateThumbs('avatar', avatars, setAvatars)
    backfillAvatarThumbs(avatars)
    hydrateThumbs('world', listCatalog('world'), setWorlds)
    const objects = listCatalog('object')
    hydrateThumbs('object', objects, setObjectModels)
    backfillObjectThumbs(objects)
  }, [backfillAvatarThumbs, backfillObjectThumbs, hydrateThumbs])

  // One-time background pass to relabel pre-R6 town-character equips that
  // were filed as plain uploads (see foreignMigration.ts). Fire-and-forget:
  // it never throws/rejects and must never gate or delay mount. Only worth
  // re-rendering for if it actually promoted something, since a promoted
  // entry needs to re-render to show its provenance label.
  useEffect(() => {
    void migrateLegacyForeignAvatars().then((promoted) => {
      if (promoted > 0 && mountedRef.current) {
        const list = listCatalog('avatar')
        setAvatars(list)
        hydrateThumbs('avatar', list, setAvatars)
        backfillAvatarThumbs(list)
      }
    })
  }, [backfillAvatarThumbs, hydrateThumbs])

  // --- discovery (public room gossip lobby) -----------------------------------
  const discoverySessionRef = useRef<DiscoverySession | null>(null)
  const [discoveredRooms, setDiscoveredRooms] = useState<DiscoveredRoom[]>([])
  const [roomVisibility, setRoomVisibilityState] = useState<RoomVisibility>('private')
  // Latest-value mirrors so the async DiscoverySession.start().then() below can
  // sync setOwnRoom() correctly even if the session already joined a public
  // room before discovery finished connecting (avoids a stale-closure race).
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const roomIdRef = useRef(roomId)
  roomIdRef.current = roomId
  const peerCountRef = useRef(peerCount)
  peerCountRef.current = peerCount
  const roomVisibilityRef = useRef(roomVisibility)
  roomVisibilityRef.current = roomVisibility
  /** Set by cancelResumeJoin(); checked at each await point inside resumeJoin. */
  const resumeCancelledRef = useRef(false)
  /**
   * Bumped at the top of every join() call, before any await. A join's own
   * continuation (after RoomSession.join() settles) compares its captured
   * number against this ref before touching sessionRef/phase — if a newer
   * join has since been claimed (e.g. cancelResumeJoin() let the user start
   * a fresh manual join while the old one was still connecting), the older
   * one is stale and must not stomp what the newer one has already set up.
   * See join()'s and resumeJoin's own comments for exactly where this is
   * read.
   */
  const joinSeqRef = useRef(0)

  // --- world state mirrors (written imperatively, not at render) ---------------
  // The autosave and the delayed restore both run inside async callbacks, where
  // a value captured at render time is already stale — these refs are updated in
  // the same statement as their useState counterpart so both always agree.
  const currentWorldRef = useRef<WorldEnvironment | null>(null)
  const currentSkyboxRef = useRef<Skybox | null>(null)
  const worldPolicyRef = useRef<WorldEditPolicy>('owner')
  /** Room actually joined right now; unlike roomId this is set before the re-render. */
  const activeRoomIdRef = useRef('')
  /** A peer told us this room's policy, so our saved one must not override it. */
  const peerPolicySeenRef = useRef(false)
  /** Latest gizmo-commit handler, so the World's callback never goes stale. */
  const objectEditedRef = useRef<(state: PlacedObject) => void>(() => {})
  /** Same, for "edit this one" asked from the world (right-click / long press). */
  const editRequestRef = useRef<(id: string) => void>(() => {})
  /**
   * Avatar cid we have already fetched for each peer. A profile message
   * repeats (see onPeerProfile), and re-fetching an unchanged avatar means
   * re-downloading tens of megabytes and re-parsing it for nothing.
   */
  const remoteAvatarCids = useRef(new Map<string, { cid: string }>())
  const avatarShareSeq = useRef(0)

  const persistProfile = useCallback((next: PlayerProfile) => {
    profileRef.current = next
    setProfileState(next)
    saveLocalProfile(next)
    worldRef.current?.setLocalProfile(next)
    sessionRef.current?.updateProfile(next)
  }, [])

  const equipAvatarBytes = useCallback(
    async (bytes: Uint8Array | null, cid: string | null, restore = false, seq = ++avatarShareSeq.current) => {
      const world = worldRef.current
      if (!world) return
      const isCurrent = () => worldRef.current === world && seq === avatarShareSeq.current
      const report = bytes ? await inspectAvatar(bytes, defaultShareDeps) : null
      if (!isCurrent()) return
      if (report && report.usage.selfUse !== 'allow') {
        setAvatarError('usageBlocked')
        if (restore) {
          void world.setLocalAvatar(null)
          setCurrentAvatarCid(null)
          const { name, color } = profileRef.current
          persistProfile({ name, color })
        }
        return
      }
      const avatarShare = cid && bytes && report
        ? await resolveAvatarShare(cid, bytes, report, defaultShareDeps.publish)
        : undefined
      if (!isCurrent()) return
      const result = await world.setLocalAvatar(bytes)
      if (!isCurrent() || result === 'superseded') return
      const { name, color } = profileRef.current
      if (result === 'invalid') {
        setAvatarError('invalid')
        setCurrentAvatarCid(null)
        persistProfile({ name, color })
        return
      }
      setAvatarError(null)
      setCurrentAvatarCid(cid)
      persistProfile(cid ? { name, color, avatarCid: cid, avatarShare } : { name, color })
    },
    [persistProfile],
  )

  const restoreAvatar = useCallback(async (cid: string) => {
    const seq = ++avatarShareSeq.current
    try {
      const bytes = await catalogBytes(cid)
      if (seq === avatarShareSeq.current && profileRef.current.avatarCid === cid) {
        await equipAvatarBytes(bytes, cid, true, seq)
      }
    } catch (error) {
      console.debug('local avatar restore failed', cid, error)
    }
  }, [equipAvatarBytes])
  /** Current selection, so the delete action doesn't need it as a dependency. */
  const selectedObjectRef = useRef<PlacedObject | null>(null)
  selectedObjectRef.current = selectedObject

  // --- NPCs (R5): owner-authoritative characters placed into the world ------
  /**
   * Position of every known remote player, kept in step by
   * session.onRemoteState. NpcRuntime.observe() needs every player's position
   * ~1Hz and heard() needs the speaker's, neither of which the render-mirrored
   * `messages`/`selectedObject` state exposes at call time — same "read an
   * imperative ref inside an async/interval callback" reasoning as the world
   * mirrors above.
   */
  const remotePositions = useRef(new Map<string, Omit<ArrivalPeer, 'id'>>())
  /** The newcomer's placement still under way, null once settled (see world/arrival.ts). */
  const arrivalRef = useRef<Arrival | null>(null)
  /**
   * objectId -> Date.now() of its most recent NPC reply, recorded by the
   * `say` dep below. NpcRuntime keeps this internally but exposes no public
   * accessor for it, so window.__vrsnsDebug.npcs() (the e2e harness's only
   * way to observe "did it actually reply") is fed from here instead.
   */
  const npcLastReplyAt = useRef(new Map<string, number>())
  /** Latest announced line per NPC; rejects audio that finishes after a newer line. */
  const latestNpcUtterance = useRef(new Map<string, string>())
  /**
   * One NpcRuntime for the whole hook lifetime (constructed once, like
   * `objects` above) — say/face/chat below read refs at call time rather than
   * close over anything from this render, so they stay correct across
   * leave/join without re-registering. Only the peer that PUBLISHES an npc
   * placement ever drives it (see commitOwnObjects's setPlacements call
   * below) — every other peer just renders the VRM and hears whatever `say`
   * effect eventually arrives.
   */
  const npcRuntimeRef = useRef(
    new NpcRuntime({
      loadPersona: loadTownCharacterPersona,
      chat: (messages) => runLlmTask('npc', messages),
      say: (objectId, text, preempt) => {
        npcLastReplyAt.current.set(objectId, Date.now())
        const utteranceId = createSpeechId()
        latestNpcUtterance.current.set(objectId, utteranceId)
        // The exact channel a script's `say` effect takes: World.applyRemoteScriptEffect's
        // 'say' case just forwards to the onScriptSay listener wired in
        // attachCanvas below, which is what renders the `[Name]` chat line —
        // calling it directly here is "apply locally" without a second
        // rendering path. sendScriptEffects broadcasts the same effect so
        // peers see the identical line via their own onScriptSay.
        // `preempt` (true = user spoke, may cut the current line off; false
        // = a greet, must not) rides the effect so every peer's voice layer
        // applies the same rule against its own audio state.
        worldRef.current?.applyRemoteScriptEffect({ t: 'say', objectId, text, preempt, utteranceId })
        sessionRef.current?.sendScriptEffects([{ t: 'say', objectId, text, preempt, utteranceId }])
      },
      face: (objectId, yaw) => worldRef.current?.faceObject(objectId, yaw),
      // Leave-triggered stop (see NpcRuntime.cancelAbandonedUtterance): the
      // player being talked to walked out of hearing range, so the line
      // trails off — voice stopped here (NpcVoice), bubble/mouth stopped in
      // World. Both no-op safely when nothing is actually playing.
      stopSpeech: (objectId) => {
        npcVoiceRef.current.stop(objectId)
        worldRef.current?.stopNpcSpeech(objectId)
      },
      now: () => Date.now(),
    }),
  )

  /**
   * TTS analysis/playback state for NPC lines. Only the placement owner calls
   * synthesize; it publishes the completed clip once, and every other peer
   * installs those shared bytes into this same lipsync path.
   *
   * `analyze` runs on the AudioContext three's AudioListener already owns, so
   * lipsync analysis shares a clock with the audible playback instead of
   * drifting against it. Reading worldRef at call time (not closing over a
   * world) keeps this valid across leave/join.
   */
  const npcVoiceRef = useRef(
    createNpcVoice((clip) => {
      const world = worldRef.current
      if (!world) return { read: () => 0, dispose: () => {} }
      return createLoudnessSource(world.audioContext(), clip.bytes, clip.mime)
    }),
  )
  /**
   * NPCs whose utterance is currently playing, driving the rAF pump below.
   * The pump only runs while this is non-empty: lipsync needs a per-FRAME
   * loudness reading (the envelope follower in world/npcPresence.ts is
   * frame-rate based), but an idle room must not pay for a permanent extra
   * rAF loop on top of World's own.
   */
  const npcSpeakingIds = useRef(new Map<string, number>())
  const npcLevelPump = useRef<number | null>(null)

  /**
   * Feeds each speaking NPC's live loudness into its lipsync every frame, and
   * stops itself once nobody is speaking.
   *
   * Ending an utterance is inferred from sustained silence rather than from a
   * "playback finished" event, because neither side actually offers one we can
   * trust: NpcVoice keeps `seq` advancing for as long as its source exists
   * (it has no idea when the audio ran out), and the audible route is a
   * separate HTMLAudioElement inside WorldObjects. NPC_SILENCE_HOLD_MS is
   * comfortably longer than the gaps between words, so a pause mid-sentence
   * never reads as the end of the line. Once it does fire, finishPlayback()
   * disposes the analysis graph and freezes `seq`, which is exactly the
   * signal the world layer's own staleness timer needs to close the mouth.
   * It must not call stop(): a preempting line may already be synthesizing
   * while this pump is observing the previous line's disposed source.
   */
  const pumpNpcLevels = useCallback(() => {
    npcLevelPump.current = null
    const world = worldRef.current
    if (!world || npcSpeakingIds.current.size === 0) return
    const now = Date.now()
    for (const [objectId, lastAudibleAt] of [...npcSpeakingIds.current]) {
      const reading = npcVoiceRef.current.read(objectId)
      world.setNpcSpeakingLevel(objectId, reading)
      if (reading.level > NPC_SILENCE_LEVEL) {
        npcSpeakingIds.current.set(objectId, now)
      } else if (now - lastAudibleAt > NPC_SILENCE_HOLD_MS) {
        npcVoiceRef.current.finishPlayback(objectId)
        npcSpeakingIds.current.delete(objectId)
      }
    }
    if (npcSpeakingIds.current.size > 0) {
      npcLevelPump.current = requestAnimationFrame(pumpNpcLevels)
    }
  }, [])

  const startNpcLevelPump = useCallback(
    (objectId: string) => {
      // Seeded with `now` so a clip that never produces any audible level at
      // all (a decode failure, a still-suspended AudioContext) still times out
      // and releases the pump instead of spinning forever at level 0.
      npcSpeakingIds.current.set(objectId, Date.now())
      if (npcLevelPump.current === null) {
        npcLevelPump.current = requestAnimationFrame(pumpNpcLevels)
      }
    },
    [pumpNpcLevels],
  )

  /**
   * Speaks one NPC line aloud. Called from the `say` listener below, which
   * fires on every peer for both local and remote effects. The bubble is
   * raised only after synthesis succeeds, at the same point playback starts,
   * so a dropped or superseded line cannot replace the text still being read.
   * A non-NPC placement (an ordinary scripted
   * prop saying something) is ignored: those have no voice identity.
   *
   * `preempt` is the say effect's flag (see ScriptEffect.preempt): a chat
   * reply may cut the current line off — NpcVoice synthesizes the new clip
   * and WorldObjects.playNpcSpeech stops the old audio element — while a
   * greet that would overlap is dropped by NpcVoice instead (speak resolves
   * null and nothing plays). Absent means preempt, the legacy behaviour.
   */
  const speakNpcLine = useCallback((objectId: string, text: string, utteranceId: string, preempt?: boolean) => {
    const world = worldRef.current
    if (!world) return
    const placement = world.listPlacedObjects().find((o) => o.id === objectId)
    if (!placement?.npc) return
    const pose = world.getLocalPose()
    // No pose yet means the world has not started; treat that as "can't tell
    // how far away we are" and let NpcVoice's own distance gate see 0 rather
    // than silently skipping the line.
    const distance = pose ? Math.hypot(placement.x - pose.x, placement.y - pose.y, placement.z - pose.z) : 0
    const request = {
      text,
      voiceModel: placement.npc.voiceModel,
      voiceName: placement.npc.voiceName,
    }
    void npcVoiceRef.current
      .speak(objectId, request, distance, preempt)
      .then((clip) => {
        if (!clip) return
        worldRef.current?.playNpcSpeech(objectId, text, clip.bytes, clip.mime)
        startNpcLevelPump(objectId)
        const session = sessionRef.current
        if (!session || !objects.current.ownsLocally(objectId)) return
        void publishSpeech(clip.bytes).then((cid) => {
          if (!cid || latestNpcUtterance.current.get(objectId) !== utteranceId) return
          sessionRef.current?.sendNpcSpeech({ objectId, text, utteranceId, cid, mime: clip.mime })
        })
      })
      .catch((e) => {
        console.debug('npc speech failed', objectId, e)
      })
  }, [startNpcLevelPump])

  const setWorldEnv = useCallback((env: WorldEnvironment | null) => {
    currentWorldRef.current = env
    setCurrentWorld(env)
  }, [])

  /** Same ref+state mirror as setWorldEnv above, for the independent skybox. */
  const setSkyboxState = useCallback((sky: Skybox | null) => {
    currentSkyboxRef.current = sky
    setCurrentSkybox(sky)
  }, [])

  /**
   * Writes the room's world snapshot to the local autosave. Called after every
   * change that alters it, so leaving (or crashing, or closing the tab) never
   * loses more than the change in flight. `patch` carries values that have just
   * been set but whose state has not re-rendered yet.
   */
  const persistWorld = useCallback(
    (patch?: {
      env?: WorldEnvironment | null
      skybox?: Skybox | null
      objects?: PlacedObject[]
      policy?: WorldEditPolicy
    }) => {
      const roomId = activeRoomIdRef.current
      if (!roomId) return
      // Only what we publish is ours to save: orphaned placements have no
      // owner to restore them, and a peer's are that peer's to bring back.
      saveWorldSave(roomId, {
        env: patch?.env !== undefined ? patch.env : currentWorldRef.current,
        skybox: patch?.skybox !== undefined ? patch.skybox : currentSkyboxRef.current,
        objects: patch?.objects ?? objects.current.own(),
        policy: patch?.policy ?? worldPolicyRef.current,
      })
    },
    [],
  )

  /** Refreshes what the in-world editor will let the player select. */
  const refreshEditable = useCallback(() => {
    worldRef.current?.setEditableObjects(objects.current.editableIds(worldPolicyRef.current))
  }, [])

  /**
   * Turns in-world editing on or off. Only placements the local player may
   * edit are made selectable, so an edit can never touch what a peer owns —
   * their objects stay exactly where their owner put them.
   *
   * Defined here, well above the rest of the editing section below, because
   * placing an object drops straight into editing it (see placeObject).
   */
  const setEditMode = useCallback(
    (enabled: boolean) => {
      const world = worldRef.current
      if (!world) return
      if (enabled && worldPolicyRef.current === 'locked') return
      refreshEditable()
      world.setEditMode(enabled)
      setEditModeState(enabled)
      if (!enabled) setSelectedObject(null)
    },
    [refreshEditable],
  )

  /**
   * "Edit this one", asked from the world itself: a right-click or long press
   * on something we may edit (World.onObjectEditRequested). Enters the mode
   * with that object already selected, so the gizmo is on the thing that was
   * pointed at rather than on nothing.
   */
  const requestEditObject = useCallback(
    (id: string) => {
      setEditMode(true)
      worldRef.current?.selectObject(id)
    },
    [setEditMode],
  )
  editRequestRef.current = requestEditObject

  /**
   * Publishes our owned set: peers, autosave, the editor's pick list, and —
   * via World.setOwnedObjects — ScriptRuntime's ownership. That last one
   * matters even when the objects list itself hasn't changed: an id joining
   * or leaving our own set is exactly the kind of change that must attach or
   * detach its script (see World.setOwnedObjects's doc comment), so this is
   * the single place that keeps ScriptRuntime's idea of "ours" in step with
   * ObjectRegistry's.
   */
  const commitOwnObjects = useCallback(
    (own: PlacedObject[]) => {
      objects.current.setOwn(own)
      sessionRef.current?.setObjects(own)
      worldRef.current?.setOwnedObjects(own.map((o) => o.id))
      npcRuntimeRef.current.setPlacements(ownNpcPlacements(own))
      setOwnPlacedCount(own.length)
      refreshEditable()
      persistWorld({ objects: own })
    },
    [persistWorld, refreshEditable],
  )

  // tc-town's character roster lives on the shared bus, independent of the
  // room session — subscribe once for the lifetime of the app, not per-join.
  useEffect(() => subscribeTownCharacters(setTownCharacters), [])

  /**
   * The reverse of interop/tcSpace.ts: files the user put in tc-storage's
   * "TC Space" folder arrive here and land in the object catalog. Same
   * app-lifetime scope as the town roster above — the bus is independent of
   * which room (if any) is joined.
   *
   * startCatalogInbox does the whole import itself; the only thing it can't
   * know about is this hook's copy of the catalog, so addForeignToCatalog is
   * wrapped to refresh that copy after each successful write. Wrapping the
   * injected dependency is the only hook available (spaceInbox.ts exposes no
   * "on imported" callback), and it is the right one anyway: the refresh then
   * fires exactly when a write actually succeeded, never on a skipped or
   * rejected item.
   */
  useEffect(
    () =>
      startCatalogInbox({
        addForeign: async (...args) => {
          const item = await addForeignToCatalog(...args)
          if (!mountedRef.current) return item
          const list = listCatalog('object')
          setObjectModels(list)
          hydrateThumbs('object', list, setObjectModels)
          return item
        },
      }),
    [hydrateThumbs],
  )

  // Discovery lobby: joined once for the app's lifetime, independent of which
  // (if any) user room is currently joined. Failure is non-fatal — the app
  // works normally without room discovery, just without the public-room list.
  useEffect(() => {
    let disposed = false
    DiscoverySession.start()
      .then((ds) => {
        if (disposed) {
          void ds.stop()
          return
        }
        discoverySessionRef.current = ds
        ds.onRoomsChange = (rooms) => setDiscoveredRooms(rooms)
        setDiscoveredRooms(ds.rooms())
        // We may already be joined to a public room by the time discovery
        // finishes connecting — sync immediately instead of waiting for the
        // next phase/roomId/peerCount/visibility change below.
        if (phaseRef.current === 'joined' && roomVisibilityRef.current === 'public' && roomIdRef.current) {
          ds.setOwnRoom({ roomId: roomIdRef.current, peerCount: peerCountRef.current + 1 })
        }
      })
      .catch((e) => {
        console.warn('discovery session failed to start', e)
      })
    return () => {
      disposed = true
      const ds = discoverySessionRef.current
      discoverySessionRef.current = null
      if (ds) void ds.stop()
    }
  }, [])

  // The single gate that decides whether the current room's roomId is ever
  // handed to DiscoverySession: only when joined AND the user opted this room
  // into 'public'. Every other state (idle, joining, error, private) forces
  // setOwnRoom(null) — including on leave() and on a visibility flip back to
  // private, since those just change phase/roomVisibility and land here too.
  useEffect(() => {
    const ds = discoverySessionRef.current
    if (!ds) return
    if (phase === 'joined' && roomVisibility === 'public' && roomId) {
      ds.setOwnRoom({ roomId, peerCount: peerCount + 1 })
    } else {
      ds.setOwnRoom(null)
    }
  }, [phase, roomId, peerCount, roomVisibility])

  const pushMessage = useCallback((m: ChatMessage) => {
    setMessages((prev) => [...prev.slice(-(MAX_MESSAGES - 1)), m])
  }, [])

  const refreshPlacedCounts = useCallback(() => {
    const union = objects.current.union()
    setPlacedCount(union.length)
    setPlacedCountsByCid(objects.current.countsByCid())
  }, [])

  /**
   * Reconcile the scene to everything currently in the registry. Returns the
   * underlying world.syncObjects promise (undefined when there is no world)
   * so a caller that needs the scene to actually reflect the update — e.g.
   * placeBox selecting what it just placed — can await it; every other call
   * site fires this the same way it always did, letting the promise resolve
   * in the background.
   */
  const reconcileObjects = useCallback(() => {
    const world = worldRef.current
    if (!world) return
    const union = objects.current.union()
    const synced = world.syncObjects(union, resolveBytes).then(refreshPlacedCounts)
    setPlacedCount(union.length)
    setPlacedCountsByCid(objects.current.countsByCid())
    setOrphanCount(objects.current.orphanCount())
    return synced
  }, [refreshPlacedCounts])

  /**
   * A gizmo drag finished. The edited placement joins our published set — for
   * one of ours that is just an update, and under the 'everyone' policy it is
   * also how we take over a peer's object: publishing an id is the claim, and
   * its previous publisher yields when it sees our set (see ObjectRegistry).
   * `placedBy` rides along untouched, so credit stays with whoever placed it.
   */
  const handleObjectEdited = useCallback(
    (state: PlacedObject) => {
      commitOwnObjects(objects.current.claim(state))
      setSelectedObject(state)
    },
    [commitOwnObjects],
  )
  objectEditedRef.current = handleObjectEdited

  const attachCanvas = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas || worldRef.current) return
    // This is a Preact ref callback, not a component render — an uncaught
    // throw here takes down Preact's commit rather than surfacing through any
    // normal error boundary. `new World`'s first statement constructs a
    // WebGLRenderer, which throws when WebGL is unavailable or blocked (a
    // headless environment, a crashed GPU process, a browser flag) — a real
    // device state, not a bug. worldRef.current is only assigned at the very
    // end of this function, so any throw during construction or wiring must
    // be caught here: otherwise it leaves worldRef.current permanently null
    // with no signal at all, which is exactly the condition join() below
    // used to treat as "not mounted yet" — forever, since nothing would ever
    // retry attachCanvas. Surface it as a terminal error instead.
    try {
      const world = new World(canvas)
      world.setLocalProfile(profileRef.current)
      world.start()
      world.onLocalState((s) => {
        if (vrsnsDebug) vrsnsDebug.local = s
        sessionRef.current?.sendState(s)
      })
      world.onLocalPose((p) => sessionRef.current?.sendPose(p))
      world.onObjectSelected(setSelectedObject)
      world.onObjectEditRequested((id) => editRequestRef.current(id))
      world.onObjectEdited((state) => objectEditedRef.current(state))
      world.setSoundResolver(resolveBytes)
      // A script's chat/say output is attributed to the object, not a player —
      // fromId is namespaced under a prefix no peer id can produce, and the
      // name is bracketed so it reads as "not a person" at a glance even
      // without inspecting color or fromId.
      world.onScriptSay((objectId, text, preempt, receivedUtteranceId) => {
        const objectName = world.listPlacedObjects().find((o) => o.id === objectId)?.name ?? ''
        pushMessage({
          fromId: `script:${objectId}`,
          name: objectName ? `[${objectName}]` : '[object]',
          color: SCRIPT_CHAT_COLOR,
          text,
          at: Date.now(),
        })
        // Same trigger raises the bubble (inside World) and the voice, for both
        // our own NPCs and other peers' — so what is written and what is heard
        // can never disagree about which line was said.
        const utteranceId = receivedUtteranceId ?? createSpeechId()
        latestNpcUtterance.current.set(objectId, utteranceId)
        // Missing ids identify legacy peers; retain their old local-synthesis
        // behaviour because they cannot send MSG_NPC_SPEECH.
        if (objects.current.ownsLocally(objectId) || !receivedUtteranceId) {
          speakNpcLine(objectId, text, utteranceId, preempt)
        }
      })
      // Closes the owner-authoritative loop's local half: World already applied
      // these effects to itself (say/sound/window/emit) before calling this —
      // all that's left is broadcasting the same arrays so peers see the same
      // thing. Reads sessionRef.current at call time (not captured) so this
      // keeps working across leave/join without re-registering per session.
      world.onScriptOutput((result) => {
        const session = sessionRef.current
        if (!session) return
        if (result.effects.length > 0) {
          session.sendScriptEffects(
            result.effects.map((effect) =>
              effect.t === 'say' && !effect.utteranceId
                ? { ...effect, utteranceId: latestNpcUtterance.current.get(effect.objectId) ?? createSpeechId() }
                : effect,
            ),
          )
        }
        if (result.inputs.length > 0) session.sendScriptInputs(result.inputs)
      })
      // MSG_OBJ_STATE's sender half: a script that MOVES an object we own (the
      // 'rotate'/'bob' presets) has no other way to reach peers — World has
      // already filtered this to owned objects that actually changed since the
      // last send (see World.emitObjectStates), so this is a plain forward,
      // same "read sessionRef.current at call time" reasoning as onScriptOutput.
      world.onObjectStates((states) => {
        sessionRef.current?.sendObjectStates(states)
      })
      // The R7 "walk up and greet" arrival edge (see World.onNpcArrived's
      // doc): WorldObjects reports only a world POSITION, since World has no
      // notion of peer identity — resolved here against the exact same
      // local/remote position sources the observe() loop below builds
      // NpcSpeaker from, matched by nearest horizontal distance (an eye-
      // position sample and this frame's arrival position are not
      // necessarily bit-identical).
      world.onNpcArrived((objectId, pos) => {
        const session = sessionRef.current
        if (!session) return
        let speaker: NpcSpeaker | null = null
        let bestDist = Infinity
        const pose = world.getLocalPose()
        if (pose) {
          bestDist = Math.hypot(pos.x - pose.x, pos.z - pose.z)
          speaker = { id: session.selfId, name: profileRef.current.name, x: pose.x, y: pose.y, z: pose.z }
        }
        for (const [peerId, rpos] of remotePositions.current) {
          const d = Math.hypot(pos.x - rpos.x, pos.z - rpos.z)
          if (d < bestDist) {
            bestDist = d
            speaker = { id: peerId, name: world.remoteDisplayName(peerId) ?? peerId, x: rpos.x, y: rpos.y, z: rpos.z }
          }
        }
        if (speaker) npcRuntimeRef.current.arrived(objectId, speaker)
      })
      worldRef.current = world
      if (vrsnsDebug) {
        vrsnsDebug.objects = () => world.listPlacedObjects()
        vrsnsDebug.owned = () => objects.current.own()
        vrsnsDebug.editable = () => objects.current.editableIds(worldPolicyRef.current)
        vrsnsDebug.npcs = () =>
          objects.current
            .own()
            .filter((o) => o.kind === 'npc' && o.npc)
            .map((o) => ({ ...o, lastReplyAt: npcLastReplyAt.current.get(o.id) ?? null }))
        // Which placement's audible-range sphere is on screen, and how big it
        // is. Read straight off the world rather than off the UI's selection
        // state on purpose: the point of an e2e assertion here is catching a
        // divergence between the two (a selection the visual never followed,
        // or a range edit the visual never picked up).
        vrsnsDebug.audioRangeFocus = () => world.getAudioRangeFocus()
      }
      // Restore a previously equipped avatar so the local player isn't a primitive.
      if (profileRef.current.avatarCid) void restoreAvatar(profileRef.current.avatarCid)
    } catch (e) {
      console.error('World construction failed — this device cannot render 3D content', e)
      setErrorCode('renderer')
      setPhase('error')
    }
  }, [restoreAvatar])

  const wireSession = useCallback(
    (session: RoomSession, audio: RemoteAudioSink, world: World) => {
      session.onPeerJoined = (id) => {
        world.upsertRemotePlayer(id, { name: '...', color: '#8a8f9d' })
        if (!voicePeersRef.current.has(id)) voicePeersRef.current.set(id, { name: '...', color: '#8a8f9d' })
        setVoiceView(audio.snapshot())
        setPeerCount(session.peerCount)
        if (vrsnsDebug && !vrsnsDebug.peers.includes(id)) vrsnsDebug.peers.push(id)
      }
      session.onPeerLeft = (id) => {
        // Grabbed before removeRemotePlayer disposes the view — it's the
        // only place their display name is still known, and scriptPlayerLeft
        // needs it keyed the same way event/onTriggerEnter/Exit are (see
        // World.tickScripts). Their exits will never arrive now, so without
        // this a script keeps believing they're still standing in its
        // trigger (e.g. a door that opened for them never closes).
        const displayName = world.remoteDisplayName(id)
        world.removeRemotePlayer(id)
        voicePeersRef.current.delete(id)
        audio.remove(id)
        setVoiceView(audio.snapshot())
        setPeerCount(session.peerCount)
        if (displayName) world.scriptPlayerLeft(displayName)
        // The world a group built should not empty out as people drift away:
        // a departed peer's placements stay on show as orphans (nobody's to
        // edit, publish or save) instead of being deleted. This doesn't fight
        // scriptPlayerLeft above: one synthesizes the departed player's
        // trigger exits, the other stops anyone from publishing/adopting
        // their objects going forward — orphaned scripts simply stop being
        // attached (they're never in anyone's ownedIds again), which falls
        // out of ownership-driven sync() with no extra code.
        if (objects.current.orphan(id)) reconcileObjects()
        // Their next join must load the avatar again — the view holding it was
        // just disposed, so a remembered cid would leave them as a primitive.
        remoteAvatarCids.current.delete(id)
        // Stale position would otherwise let observe() keep "seeing" a player
        // who already left, which could fire a greeting nobody is there to hear.
        remotePositions.current.delete(id)
        if (vrsnsDebug) vrsnsDebug.peers = vrsnsDebug.peers.filter((p) => p !== id)
      }
      session.onPeerProfile = (id, p) => {
        world.upsertRemotePlayer(id, p)
        voicePeersRef.current.set(id, { name: p.name, color: p.color })
        setVoiceView(audio.snapshot())
        const previous = remoteAvatarCids.current.get(id)
        if (previous?.cid === p.avatarCid) return
        if (previous) world.clearRemoteAvatar(id)
        if (!p.avatarCid) {
          remoteAvatarCids.current.delete(id)
          return
        }
        const request = { cid: p.avatarCid }
        remoteAvatarCids.current.set(id, request)
        const isCurrent = () => remoteAvatarCids.current.get(id) === request
        void loadRemoteAvatar(world, id, request.cid, isCurrent).then((ok) => {
          if (!isCurrent()) return
          if (ok) captureRemoteAvatarThumb(request.cid)
          else remoteAvatarCids.current.delete(id)
        })
      }
      session.onRemoteState = (id, s) => {
        world.updateRemoteState(id, s)
        // Feeds NpcRuntime's heard()/observe() below — the render-mirrored
        // world state has no per-peer position accessor, so this is the one
        // place a fresh position for `id` is ever seen.
        remotePositions.current.set(id, { x: s.x, y: s.y, z: s.z, ry: s.ry })
        if (vrsnsDebug) vrsnsDebug.states[id] = s
      }
      session.onMicEnded = () => {
        micWantRef.current = false
        audio.setLocalMic(null)
        setMicState('error')
      }
      session.onRemotePose = (id, pose) => world.updateRemotePose(id, pose)
      session.onChat = (m) => {
        pushMessage(m)
        world.showChatBubble(m.fromId, m.text)
        if (vrsnsDebug) vrsnsDebug.chats.push({ fromId: m.fromId, text: m.text })
        // NPCs must hear real player chat only — never their own or another
        // NPC's `say` line. That never arrives on this channel today (a
        // script's say is a local pushMessage, not a chat broadcast — see
        // world.onScriptSay above), but the guard is the R5 contract's
        // explicit brake against ever wiring that up by accident, since NPCs
        // answering NPCs is an unthrottled reliable-broadcast loop.
        if (m.fromId.startsWith('script:')) return
        const pos = remotePositions.current.get(m.fromId)
        if (pos) npcRuntimeRef.current.heard({ id: m.fromId, name: m.name, x: pos.x, y: pos.y, z: pos.z }, m.text)
      }
      session.onRemoteAudio = (id, media) => audio.set(id, media)
      session.voice = { speaking: () => audio.speaking, hears: (id) => audio.hears(id) }
      session.onWorldChange = (_fromId, env, skybox) => {
        void applyEnvironment(env)
        void applySkybox(skybox)
      }
      session.onObjectsChange = (fromId, published) => {
        // A peer publishing an id claims it; if it took one of ours, republish
        // our corrected set so newcomers and the autosave agree with reality.
        if (objects.current.applyRemote(fromId, published)) {
          commitOwnObjects(objects.current.own())
        }
        reconcileObjects()
        refreshEditable()
      }
      session.onWorldPolicyChange = (_fromId, policy) => {
        peerPolicySeenRef.current = true
        applyPolicy(policy)
      }
      // A peer's script produced effects (their object, their authority —
      // see ScriptRuntime's header: effects flow owner -> room). World routes
      // each by kind: window/closeWindow get applied to our host, say/sound
      // play the same as if we'd produced them, emit reaches our own scripts.
      session.onScriptEffects = (_fromId, effects) => {
        for (const effect of effects) world.applyRemoteScriptEffect(effect)
      }
      session.onNpcSpeech = (fromId, speech) => {
        // Only the current publisher may provide audio for its NPC. The
        // utterance id also prevents a slow CID fetch from replaying a line
        // after a newer say effect has superseded it.
        if (!objects.current.isOwnedBy(speech.objectId, fromId)) return
        if (latestNpcUtterance.current.get(speech.objectId) !== speech.utteranceId) return
        const placement = world.listPlacedObjects().find((o) => o.id === speech.objectId)
        if (!placement?.npc) return
        const pose = world.getLocalPose()
        const distance = pose
          ? Math.hypot(placement.x - pose.x, placement.y - pose.y, placement.z - pose.z)
          : 0
        if (distance > NPC_LIMITS.ttsMaxDistance) return
        const isCurrent = () =>
          sessionRef.current === session &&
          objects.current.isOwnedBy(speech.objectId, fromId) &&
          latestNpcUtterance.current.get(speech.objectId) === speech.utteranceId
        void retrieveSpeech(speech.cid, { isCurrent }).then((bytes) => {
          // Recheck after the asynchronous fetch as well: a retry may span an
          // owner disconnect/rejoin or a newer line from the same NPC.
          if (!bytes || !isCurrent()) return
          const clip = { bytes, mime: speech.mime }
          if (!npcVoiceRef.current.useSharedClip(speech.objectId, clip, distance)) return
          worldRef.current?.playNpcSpeech(speech.objectId, speech.text, bytes, speech.mime)
          startNpcLevelPump(speech.objectId)
        })
      }
      // A peer reported a crossing/click/ui-press against one of OUR objects
      // (inputs flow actor -> owner). Untrusted by construction — World /
      // ScriptRuntime already discard anything not naming a script we
      // actually run, so there's no second check here.
      session.onScriptInputs = (_fromId, inputs) => {
        for (const input of inputs) world.applyRemoteScriptInput(input)
      }
      // A peer's owned object moved (script-driven transform stream — see
      // RoomSession.onObjectStates's doc). Transform-only and never tracked
      // as room state; World.applyRemoteObjectStates (via
      // WorldObjects.applyRemoteState) is the guardrail that keeps this from
      // ever creating an object or touching anything but its transform, so
      // this can apply the batch straight through with no extra check here —
      // same trust posture as onScriptInputs above.
      session.onObjectStates = (_fromId, states) => {
        world.applyRemoteObjectStates(states)
      }
    },
    // applyEnvironment/applySkybox/applyPolicy are declared just below and
    // only ever called from these handlers — listing them here would read
    // them in their temporal dead zone. All three are stable, so the closure
    // stays correct.
    [captureRemoteAvatarThumb, pushMessage, reconcileObjects, commitOwnObjects, refreshEditable],
  )

  /**
   * Adopts an edit policy locally (from a peer, from our own change, or from
   * the autosave). A locked world also ends edit mode — it is not one anybody
   * should still be dragging objects around in — while the other two only
   * change what may be picked.
   */
  const applyPolicy = useCallback(
    (policy: WorldEditPolicy) => {
      worldPolicyRef.current = policy
      setWorldPolicyState(policy)
      persistWorld({ policy })
      refreshEditable()
      if (policy !== 'locked') return
      worldRef.current?.setEditMode(false)
      setEditModeState(false)
      setSelectedObject(null)
    },
    [persistWorld, refreshEditable],
  )

  /** Apply (or clear) the shared world environment locally, and remember it. */
  const applyEnvironment = useCallback(async (env: WorldEnvironment | null) => {
    const world = worldRef.current
    if (!world) return
    if (!env) {
      world.clearEnvironment()
      setWorldEnv(null)
      persistWorld({ env: null })
      return
    }
    try {
      const bytes = await catalogBytes(env.cid)
      await world.loadEnvironment(bytes, env)
      setWorldEnv(env)
      persistWorld({ env })
    } catch (e) {
      console.debug('environment load failed', env.cid, e)
    }
  }, [persistWorld, setWorldEnv])

  /**
   * Apply (or clear) the shared skybox locally, and remember it — the
   * skybox counterpart to applyEnvironment above, with the same "peer told
   * us, or the autosave restore is catching us up" scope (no broadcast; see
   * setSkybox/removeSkybox below for the user-initiated, broadcasting path).
   * A skybox is never catalogued (see setSkybox's own doc), so bytes are
   * fetched straight by cid rather than through catalogBytes.
   *
   * Resolves whether it actually applied (false on a missing World or a
   * failed fetch/decode) so restoreSavedWorld/importWorldManifest know
   * whether to broadcast, without re-reading currentSkyboxRef.current
   * afterward — TypeScript's narrowing of that ref across an intervening
   * await/guard is not reliable enough to lean on here.
   */
  const applySkybox = useCallback(async (sky: Skybox | null): Promise<boolean> => {
    const world = worldRef.current
    if (!world) return false
    if (!sky) {
      world.clearSkybox()
      setSkyboxState(null)
      persistWorld({ skybox: null })
      return true
    }
    try {
      const bytes = await vrmBytesFromCid(sky.cid)
      await world.loadSkybox(bytes)
      setSkyboxState(sky)
      persistWorld({ skybox: sky })
      return true
    } catch (e) {
      console.debug('skybox load failed', sky.cid, e)
      return false
    }
  }, [persistWorld, setSkyboxState])

  const join = useCallback(
    async (nextRoomId: string, nextProfile: PlayerProfile, visibility?: RoomVisibility) => {
      // Claimed before any guard or await, so every call — including one that
      // returns immediately below — hands out a unique, monotonically
      // increasing generation. See joinSeqRef's own comment for what this
      // protects against.
      const mySeq = ++joinSeqRef.current
      const world = worldRef.current
      // Already joined: phase is already terminal, so a re-entrant call (e.g.
      // resumeJoin firing after a manual join already succeeded) has nothing
      // to signal. Deliberately silent, not an error.
      if (sessionRef.current) return
      if (!world) {
        // attachCanvas never produced a world (WebGL unavailable — see its own
        // try/catch) — there is nothing to join into. The old code fell
        // through silently here, leaving phase wherever it already was
        // ('idle' on a fresh load) with no terminal signal at all, which is
        // what let the resume overlay spin forever. Give it one.
        setErrorCode('renderer')
        setPhase('error')
        return
      }
      // No explicit choice (e.g. a plain switchRoom()) restores whatever this
      // room was last set to — private for a never-seen room.
      const resolvedVisibility = visibility ?? loadRoomVisibility(nextRoomId)
      setPhase('joining')
      setError(null)
      setErrorCode(null)
      setRoomId(nextRoomId)
      activeRoomIdRef.current = nextRoomId
      peerPolicySeenRef.current = false
      setRoomVisibilityState(resolvedVisibility)
      saveRoomVisibility(nextRoomId, resolvedVisibility)
      // Recalculate usage for every join before advertising a model.
      const joiningProfile = { ...nextProfile }
      delete joiningProfile.avatarShare
      const avatarSeq = ++avatarShareSeq.current
      profileRef.current = joiningProfile
      setProfileState(joiningProfile)
      setCurrentAvatarCid(joiningProfile.avatarCid ?? null)
      world.setLocalProfile(joiningProfile)
      try {
        const session = await RoomSession.join(nextRoomId, joiningProfile)
        if (mySeq !== joinSeqRef.current) {
          // A newer join has been claimed while this one was connecting —
          // most commonly cancelResumeJoin() letting the user start a fresh
          // manual join before this one settled. That newer join now owns
          // sessionRef/phase; publishing this session onto it would stomp its
          // state and orphan its own connection instead. Close what we just
          // opened and touch nothing else.
          session.leave()
          return
        }
        const audio = new RemoteAudioSink({
          audio: () => {
            try {
              const listener = world.voiceListener
              return { context: listener.context, input: listener.getInput() }
            } catch {
              return null
            }
          },
          position: (id) => world.remoteVoicePosition(id),
        })
        audioRef.current = audio
        audio.subscribe(() => setVoiceView(audio.snapshot()))
        attachVoiceDebug(audio)
        wireSession(session, audio, world)
        sessionRef.current = session
        arrivalRef.current = new Arrival(session.selfId, performance.now())
        setPeerCount(session.peerCount)
        setPhase('joined')
        // Keep the resume record fresh on every successful join (manual or
        // auto-resume) — backward-compatible with the plain last-room-id
        // above, but richer (also drives world/position restore next launch).
        updateResumeState({ roomId: nextRoomId, visibility: resolvedVisibility })
        if (vrsnsDebug) {
          vrsnsDebug.selfId = session.selfId
          vrsnsDebug.phase = 'joined'
          vrsnsDebug.stats = () => session.nodeStats()
          vrsnsDebug.peerScopes = () => session.neighborScopes()
        }
        if (profileRef.current !== joiningProfile) session.updateProfile(profileRef.current)
        if (joiningProfile.avatarCid && avatarSeq === avatarShareSeq.current) {
          void restoreAvatar(joiningProfile.avatarCid)
        }
        // Bring back whatever this room looked like when we last left it.
        // Fire-and-forget: the room is fully usable while it runs, and the
        // room-wide half of it deliberately waits for the peers' replay.
        void restoreSavedWorld(nextRoomId, session)
      } catch (e) {
        if (mySeq !== joinSeqRef.current) return // superseded — the newer join owns phase/error now
        setError(e instanceof Error ? e.message : String(e))
        if (!ROOM_ID_RE.test(nextRoomId)) setErrorCode('invalidRoom')
        setPhase('error')
        activeRoomIdRef.current = ''
        if (vrsnsDebug) vrsnsDebug.phase = 'error'
      }
    },
    // restoreSavedWorld is declared below and only called here, inside an async
    // body — see the note on wireSession's deps.
    [restoreAvatar, wireSession],
  )

  const leave = useCallback(() => {
    // Snapshot the last pose before tearing the room down — covers the
    // "reload/close while joined" case (also called from beforeunload/
    // pagehide) as well as an explicit leave, in both cases before the
    // in-memory world state is cleared below.
    if (phaseRef.current === 'joined') {
      const pose = worldRef.current?.getLocalPose()
      if (pose) updateResumeState({ position: pose })
    }
    sessionRef.current?.leave()
    sessionRef.current = null
    audioRef.current?.dispose()
    audioRef.current = null
    voicePeersRef.current.clear()
    setVoiceView(EMPTY_VOICE)
    // A mic request still pending belongs to the session just closed.
    micWantRef.current = false
    micSeqRef.current++
    // Reset shared world state so the next room starts clean. The room's world
    // has been autosaved on every change, so nothing is lost by dropping it.
    activeRoomIdRef.current = ''
    peerPolicySeenRef.current = false
    // Every remote view is torn down below, so the avatars they were holding
    // have to be loaded again if we meet the same peers in the next room.
    remoteAvatarCids.current.clear()
    remotePositions.current.clear()
    arrivalRef.current = null
    // Room left: drop every NPC's history/cooldown state so the next room's
    // NPCs (even one reusing the same characterId) start with a clean slate.
    npcRuntimeRef.current.reset()
    // Aborts any in-flight synthesis and releases every analysis graph; the
    // rAF pump stops on its own next frame once the map is empty.
    npcVoiceRef.current.reset()
    npcSpeakingIds.current.clear()
    npcLastReplyAt.current.clear()
    latestNpcUtterance.current.clear()
    objects.current.clear()
    worldRef.current?.setEditMode(false)
    worldRef.current?.setEditableObjects([])
    worldRef.current?.clearObjects()
    worldRef.current?.clearEnvironment()
    worldRef.current?.clearSkybox()
    setWorldEnv(null)
    setSkyboxState(null)
    worldPolicyRef.current = 'owner'
    setWorldPolicyState('owner')
    setEditModeState(false)
    setSelectedObject(null)
    setPlacedCount(0)
    setPlacedCountsByCid({})
    setOwnPlacedCount(0)
    setOrphanCount(0)
    setMicState('off')
    setPeerCount(0)
    setMessages([])
    setPhase('idle')
    setErrorCode(null)
    // Keep the debug mirror honest. It used to be written only on 'joined'
    // and 'error', so after any leave it still read 'joined' — a stale signal
    // that has now sent two separate e2e efforts chasing phantom state-machine
    // bugs (see scripts/e2e-vault.mjs's header). Anything that resets phase
    // has to reset this too.
    if (vrsnsDebug) vrsnsDebug.phase = 'idle'
    // Reset to the safe default; the phase flip to 'idle' above already makes
    // the setOwnRoom(null) effect fire regardless, but this keeps state tidy
    // for whatever room is joined next.
    setRoomVisibilityState('private')
  }, [setWorldEnv])

  const switchRoom = useCallback(
    async (nextRoomId: string, visibility?: RoomVisibility) => {
      const profile = profileRef.current
      leave()
      saveLastRoomId(nextRoomId)
      await join(nextRoomId, profile, visibility)
    },
    [join, leave],
  )

  /**
   * User-initiated leave (the menu's Leave button). A deliberate exit means
   * the next launch should show the join screen, not auto-resume — unlike a
   * reload/tab-close while joined, which must leave the resume record intact.
   */
  const leaveRoom = useCallback(() => {
    leave()
    clearResumeState()
  }, [leave])

  /** Current room's public/private setting — flips announcing on/off. */
  const setRoomVisibility = useCallback(
    (v: RoomVisibility) => {
      setRoomVisibilityState(v)
      if (roomId) saveRoomVisibility(roomId, v)
    },
    [roomId],
  )

  /** Click-to-join from the discovery list: always marks the room public. */
  const joinDiscoveredRoom = useCallback(
    (nextRoomId: string) => {
      saveRoomVisibility(nextRoomId, 'public')
      if (sessionRef.current) void switchRoom(nextRoomId, 'public')
      else void join(nextRoomId, profileRef.current, 'public')
    },
    [switchRoom, join],
  )

  const sendChat = useCallback(
    (text: string) => {
      const session = sessionRef.current
      const trimmed = text.trim()
      if (!session || !trimmed) return
      const echo = session.sendChat(trimmed)
      if (echo) {
        pushMessage(echo)
        worldRef.current?.showChatBubble(echo.fromId, echo.text)
        // The local player's own line must reach nearby NPCs exactly like a
        // remote player's does (R5 contract §6) — session.onChat above never
        // fires for it (RoomSession drops the relayed echo of our own
        // message), so this is the only place it can be fed to heard().
        const pose = worldRef.current?.getLocalPose()
        if (pose) {
          npcRuntimeRef.current.heard(
            { id: echo.fromId, name: profileRef.current.name, x: pose.x, y: pose.y, z: pose.z },
            echo.text,
          )
        }
      }
    },
    [pushMessage],
  )

  // The wanted state lives in a ref, not in the micState closure: a second
  // press (V key) while the permission prompt is open used to read a stale
  // 'pending' and ask for "on" again instead of flipping back. Flipping back
  // gives the open request up (see setMicEnabled), so a third press retries.
  const toggleMic = useCallback(async () => {
    const session = sessionRef.current
    if (!session) return
    const seq = ++micSeqRef.current
    const next = !micWantRef.current
    micWantRef.current = next
    setMicState('pending')
    try {
      await session.setMicEnabled(next)
    } catch (err) {
      console.debug('[voice] mic toggle failed', err)
    }
    // Left (or switched) rooms while the prompt was open: this result is for a dead session.
    if (sessionRef.current !== session) return
    const failed = session.micState === 'error'
    audioRef.current?.setLocalMic(session.micMediaStream)
    if (seq !== micSeqRef.current) return // a newer press owns the state
    if (failed) micWantRef.current = false // so the next press retries "on"
    setMicState(failed ? 'error' : next ? 'on' : 'off')
  }, [])

  const setInputEnabled = useCallback((enabled: boolean) => {
    worldRef.current?.setInputEnabled(enabled)
  }, [])

  // --- profile ---------------------------------------------------------------

  const updateProfile = useCallback(
    (patch: { name?: string; color?: string }) => {
      const next: PlayerProfile = { ...profileRef.current }
      if (patch.name !== undefined) next.name = clampUserName(patch.name)
      if (patch.color !== undefined) next.color = normalizeColor(patch.color)
      persistProfile(next)
    },
    [persistProfile],
  )

  // --- avatars ---------------------------------------------------------------

  const uploadAvatar = useCallback(
    async (file: File) => {
      setAvatarBusy(true)
      setAvatarError(null)
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        // localUploadBytes brands these as having come from a file the user
        // picked on THIS device — the only thing that makes them theirs to
        // publish under this node's cid (see catalog.ts's module header).
        const item = await addToCatalog('avatar', file.name, localUploadBytes(bytes))
        const list = listCatalog('avatar')
        setAvatars(list)
        hydrateThumbs('avatar', list, setAvatars)
        backfillAvatarThumbs(list)
        await equipAvatarBytes(bytes, item.cid)
      } catch (e) {
        console.debug('avatar upload failed', e)
        setAvatarError('invalid')
      } finally {
        setAvatarBusy(false)
      }
    },
    [backfillAvatarThumbs, equipAvatarBytes, hydrateThumbs],
  )

  /**
   * Catalogs a VRM WITHOUT equipping it — the sibling uploadAvatar above
   * cannot serve this: it equips unconditionally in the same call, so there
   * is no way to stop at "just save it" from outside. That gap is what left
   * the drag-and-drop "save to inventory only" choice (DropImportOverlay)
   * unimplementable for an avatar drop until this existed. Otherwise an
   * exact copy of uploadAvatar's catalog-write half.
   */
  const uploadAvatarToCatalog = useCallback(
    async (file: File) => {
      setAvatarBusy(true)
      setAvatarError(null)
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        await addToCatalog('avatar', file.name, localUploadBytes(bytes))
        const list = listCatalog('avatar')
        setAvatars(list)
        hydrateThumbs('avatar', list, setAvatars)
        backfillAvatarThumbs(list)
      } catch (e) {
        console.debug('avatar catalog save failed', e)
        setAvatarError('invalid')
      } finally {
        setAvatarBusy(false)
      }
    },
    [backfillAvatarThumbs, hydrateThumbs],
  )

  const equipAvatar = useCallback(
    async (cid: string | null) => {
      // Busy for the whole call, including the "equip default" (cid === null)
      // path — otherwise it races with an in-flight upload/equip/town-character
      // equip that clears it out from under a concurrent click.
      setAvatarBusy(true)
      setAvatarError(null)
      try {
        if (cid === null) {
          await equipAvatarBytes(null, null)
          return
        }
        const bytes = await catalogBytes(cid)
        await equipAvatarBytes(bytes, cid)
      } catch (e) {
        console.debug('avatar equip failed', cid, e)
        setAvatarError('invalid')
      } finally {
        setAvatarBusy(false)
      }
    },
    [equipAvatarBytes],
  )

  /**
   * Files the checksum-verified character in the local catalog with its
   * provenance. The equip path checks its usage terms before sharing it.
   */
  const equipTownCharacter = useCallback(
    async (entry: CharacterIndexEntry) => {
      setAvatarBusy(true)
      setAvatarError(null)
      try {
        const resolved = await resolveTownCharacterVrm(entry)
        if (!resolved) throw new Error('tc-town character has no equippable VRM avatar')
        const bytes = resolved.bytes
        const item = await addForeignToCatalog(
          'avatar',
          entry.name || entry.vrmFileName || 'Character',
          resolved.cid,
          bytes,
          { characterId: entry.id, name: entry.name, vrmChecksum: entry.vrmChecksum },
        )
        const list = listCatalog('avatar')
        setAvatars(list)
        hydrateThumbs('avatar', list, setAvatars)
        backfillAvatarThumbs(list)
        await equipAvatarBytes(bytes, item.cid)
      } catch (e) {
        console.debug('town character equip failed', entry.id, e)
      } finally {
        setAvatarBusy(false)
      }
    },
    [backfillAvatarThumbs, equipAvatarBytes, hydrateThumbs],
  )

  const removeAvatar = useCallback(
    (cid: string) => {
      const list = removeFromCatalog('avatar', cid)
      setAvatars(list)
      hydrateThumbs('avatar', list, setAvatars)
      if (profileRef.current.avatarCid === cid) void equipAvatarBytes(null, null)
    },
    [equipAvatarBytes, hydrateThumbs],
  )

  /** Dismisses the current avatar load error (e.g. the user picked a different avatar). */
  const clearAvatarError = useCallback(() => setAvatarError(null), [])

  // --- worlds ----------------------------------------------------------------

  /**
   * Resolves the uploaded item's cid (or null on failure) rather than void —
   * widened so the drag-and-drop "add to world" path (GameOverlay) can chain
   * straight into applyWorld(cid) without a second lookup. The panels'
   * existing upload buttons (WorldPanel via CatalogPanel) still just discard
   * the result, which TS's void-context call sites already allow.
   */
  const uploadWorld = useCallback(async (file: File): Promise<string | null> => {
    setWorldBusy(true)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const format = detectWorldFormat(file.name, bytes)
      const item = await addToCatalog('world', file.name, localUploadBytes(bytes), { format })
      const list = listCatalog('world')
      setWorlds(list)
      hydrateThumbs('world', list, setWorlds)
      return item.cid
    } catch (e) {
      console.debug('world upload failed', e)
      return null
    } finally {
      setWorldBusy(false)
    }
  }, [hydrateThumbs])

  const applyWorld = useCallback(async (cid: string) => {
    const world = worldRef.current
    if (!world || worldPolicyRef.current === 'locked') return
    setWorldBusy(true)
    try {
      const item = listCatalog('world').find((w) => w.cid === cid)
      const env: WorldEnvironment = {
        cid,
        name: item?.name ?? 'World',
        format: worldFormatOf(cid) ?? 'glb',
      }
      const bytes = await catalogBytes(cid)
      await world.loadEnvironment(bytes, env)
      setWorldEnv(env)
      sessionRef.current?.setWorld(env)
      updateResumeState({ worldCid: cid })
      persistWorld({ env })
      // Auto-capture a thumbnail for a world that doesn't have one yet. Wrapped
      // independently (own try/catch, fire-and-forget) so a capture/publish
      // failure can never affect world application above, which already
      // succeeded by this point.
      if (!catalogHasThumb('world', cid)) {
        scheduleNextFrame(() => {
          try {
            const shot = world.captureThumbnail()
            if (!shot) return
            void setCatalogThumb('world', cid, shot)
              .then(() => {
                const list = listCatalog('world')
                setWorlds(list)
                hydrateThumbs('world', list, setWorlds)
              })
              .catch((e) => console.debug('world thumb publish failed', cid, e))
          } catch (e) {
            console.debug('world thumb capture failed', cid, e)
          }
        })
      }
    } catch (e) {
      console.debug('world apply failed', cid, e)
    } finally {
      setWorldBusy(false)
    }
  }, [hydrateThumbs, persistWorld, setWorldEnv])

  const resetWorld = useCallback(() => {
    if (worldPolicyRef.current === 'locked') return
    worldRef.current?.clearEnvironment()
    setWorldEnv(null)
    sessionRef.current?.setWorld(null)
    updateResumeState({ worldCid: null })
    persistWorld({ env: null })
  }, [persistWorld, setWorldEnv])

  /**
   * Uploads an image and sets it as the room's shared skybox — orthogonal to
   * applyWorld/resetWorld above (a sky and an environment are independent;
   * see Skybox's doc), so this follows the same shape (worldPolicy 'locked'
   * gate, worldBusy, local apply, session broadcast, autosave) but is its own
   * function rather than a parameter on applyWorld, since it also uploads
   * bytes instead of pointing at an already-catalogued cid.
   *
   * Deliberately does NOT go through addToCatalog: a sky is neither
   * placeable nor equippable, so cataloguing it would just clutter the World
   * browser with an entry nothing ever lists it from — bytes are published
   * straight via publishVrmBytes (same shared store every other upload
   * lands in) and the resulting {cid, name} lives only in the room's world
   * state (currentSkybox / WorldSave.skybox / WorldManifest.skybox).
   *
   * Deliberately does NOT run shrinkImageForPlacement (see uploadObject):
   * its 2048px edge cap is tuned for a placed panel/prop, and would visibly
   * degrade an equirectangular panorama meant to wrap the whole horizon.
   * MAX_SKYBOX_BYTES exists precisely because nothing here shrinks the
   * upload before publishing it.
   */
  const setSkybox = useCallback(async (file: File) => {
    const world = worldRef.current
    if (!world || worldPolicyRef.current === 'locked') return
    setSkyboxError(null)
    if (file.size > MAX_SKYBOX_BYTES) {
      setSkyboxError('tooLarge')
      return
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.byteLength > MAX_SKYBOX_BYTES) {
        setSkyboxError('tooLarge')
        return
      }
      const asset = detectPlacedAsset(file.name, bytes, file.type)
      if (asset.kind !== 'image' || !asset.mime || !SKYBOX_MIME_TYPES.has(asset.mime)) {
        setSkyboxError('invalid')
        return
      }
      setWorldBusy(true)
      try {
        const cid = await publishVrmBytes(file.name, bytes)
        const sky: Skybox = { cid, name: file.name.trim().slice(0, OBJECT_NAME_MAX_LEN) || 'Sky' }
        await world.loadSkybox(bytes)
        setSkyboxState(sky)
        sessionRef.current?.setSkybox(sky)
        persistWorld({ skybox: sky })
      } finally {
        setWorldBusy(false)
      }
    } catch (e) {
      console.debug('skybox upload failed', e)
      setSkyboxError('invalid')
    }
  }, [persistWorld, setSkyboxState])

  /** Clears the room's shared skybox, restoring the default background. Same gating as setSkybox/resetWorld. */
  const removeSkybox = useCallback(() => {
    if (worldPolicyRef.current === 'locked') return
    worldRef.current?.clearSkybox()
    setSkyboxState(null)
    sessionRef.current?.setSkybox(null)
    persistWorld({ skybox: null })
  }, [persistWorld, setSkyboxState])

  /**
   * Snapshots the room as it currently renders into the portable manifest
   * format (storage/worldManifest.ts) for WorldPanel's Export button.
   *
   * Deliberately uses `world.listPlacedObjects()` — everything currently on
   * screen (ours, peers', and orphans) — rather than the own()-only slice
   * worldSave.ts's autosave restricts itself to. worldSave's own()-only rule
   * exists to avoid duplicate ownership the NEXT time the SAME room is
   * rejoined (see that module's header): restoring a peer's placement as
   * ours would fork it the moment its actual owner came back. A manifest
   * export has no such rejoin — it is a one-off hand-off of what this room
   * currently looks like, to a file the user brings back later or gives to
   * someone else, and importWorldManifest below already re-publishes every
   * object under fresh ids regardless of who placed it here, so there is no
   * ownership to fork. Capturing only our own contribution would silently
   * drop everyone else's part of the room from what's supposed to be a
   * snapshot of it.
   *
   * Returns null before a World exists (attachCanvas not yet run) — the
   * Export button is only reachable once joined, so this is defensive, not a
   * real UI path.
   */
  const exportWorldManifest = useCallback((): { manifest: WorldManifest; filename: string } | null => {
    const world = worldRef.current
    if (!world) return null
    const manifest = serializeWorldManifest({
      env: currentWorldRef.current,
      skybox: currentSkyboxRef.current,
      objects: world.listPlacedObjects(),
      policy: worldPolicyRef.current,
    })
    const filename = sanitizeManifestFilename(currentWorldRef.current?.name || activeRoomIdRef.current)
    return { manifest, filename }
  }, [])

  /**
   * Applies an already-parsed, already-user-confirmed manifest (WorldPanel
   * parses the picked file through parseWorldManifest and shows the
   * unavailable-asset count before ever calling this — see that function's
   * own doc for why ids are already fresh and never need reconciling here).
   * Gated on worldPolicy exactly like every other world-mutating action
   * (placeObject, applyWorld, clearObjects).
   *
   * Objects: the manifest REPLACES our published set rather than adding to
   * it — importing a world file is "make the room look like this file", not
   * "merge this file into whatever is already here". Importing the same file
   * twice therefore leaves one copy of each placement, not two stacked in
   * the same spot, and a file exported from a tidied-up room actually tidies
   * the room it is imported into. Every imported placement becomes OUR
   * published one, the same way claiming a peer's object under the
   * 'everyone' policy does (ObjectRegistry.claim), and it all flows through
   * the same commitOwnObjects/reconcileObjects path every other object-set
   * change does, so it is broadcast, autosaved and synced into the live
   * scene with no second code path.
   *
   * What replacement can and cannot reach is exactly what commitOwnObjects
   * governs: OUR published set. A peer's placements are theirs to publish
   * and survive the import untouched (as do orphans — see ObjectRegistry's
   * header), which is the same boundary clearObjects already has. An empty
   * `objects` array is honoured as the emptying it describes, so an env-only
   * or deliberately-cleared export imports as a cleared room; WorldPanel's
   * confirm step states the object count and that existing placements are
   * replaced, so this is never the silent half of a click.
   *
   * Environment: applied through applyEnvironment — the same local-apply
   * logic a peer's MSG_WORLD, or the room's own autosave restore, already
   * uses (fetch by cid, load, remember, persist), which is exactly "applies
   * if it is available": a cid this device cannot resolve fails silently
   * inside applyEnvironment and simply leaves the room's environment as it
   * was, the same tolerance a missing object cid already gets (see
   * ObjectRegistry's header on orphans). What applyEnvironment deliberately
   * does NOT do is broadcast — right for a peer-told or restore-time
   * application, where re-announcing would be redundant or wrong — but a
   * deliberate import is a fresh local decision exactly like applyWorld, so
   * the room does need telling; that half is added here instead.
   *
   * Does NOT adopt the manifest's `policy` — importing a world/object set is
   * "bring this into my room", not "also let the exported room's edit policy
   * override mine".
   *
   * Skybox: same shape as environment above, through applySkybox (the
   * peer-told/restore-time local-apply function) plus an explicit broadcast
   * here — see the environment paragraph for why applySkybox itself doesn't
   * broadcast.
   */
  const importWorldManifest = useCallback(
    async (manifest: WorldManifest) => {
      if (!worldRef.current || worldPolicyRef.current === 'locked') return
      setWorldBusy(true)
      try {
        // Unconditional, including the empty case: gating on
        // `objects.length > 0` would quietly turn "import a cleared room"
        // into "keep what you had", which is the merge behaviour this
        // replaced.
        commitOwnObjects(manifest.objects)
        reconcileObjects()
        if (manifest.env) {
          const env = manifest.env
          await applyEnvironment(env)
          if (currentWorldRef.current?.cid === env.cid) {
            sessionRef.current?.setWorld(env)
            updateResumeState({ worldCid: env.cid })
          }
        }
        if (manifest.skybox) {
          const sky = manifest.skybox
          const applied = await applySkybox(sky)
          if (applied) {
            sessionRef.current?.setSkybox(sky)
          }
        }
      } finally {
        setWorldBusy(false)
      }
    },
    [applyEnvironment, applySkybox, commitOwnObjects, reconcileObjects],
  )

  /**
   * Announces an edit policy for the whole room and adopts it locally.
   * Advisory by nature: a P2P room has no authority, so this is an intent
   * every client honours in its own UI (see RoomSession.setWorldPolicy).
   * Anyone in the room may change it.
   */
  const setWorldPolicy = useCallback(
    (policy: WorldEditPolicy) => {
      sessionRef.current?.setWorldPolicy(policy)
      applyPolicy(policy)
    },
    [applyPolicy],
  )

  /**
   * Restores this room's autosaved world after joining it.
   *
   * Our own placements come back immediately — they are ours to republish, and
   * their ids are ours alone, so nothing can conflict. The environment, the
   * skybox, and the lock are room-wide, so they wait out the newcomer-replay
   * window first and are only applied if nobody already in the room has said
   * otherwise: whoever is there now knows better than our snapshot from last
   * time.
   */
  const restoreSavedWorld = useCallback(
    async (targetRoomId: string, session: RoomSession) => {
      const save = loadWorldSave(targetRoomId)
      // Back-compat: before the per-room autosave, the only thing remembered
      // about a world was the resume record's worldCid for the last room.
      const resume = loadResumeState()
      const legacyCid =
        !save?.env && resume?.roomId === targetRoomId ? resume.worldCid ?? null : null
      const envCid = save?.env?.cid ?? legacyCid
      const skybox = save?.skybox ?? null
      const saved = save?.objects ?? []
      const policy = save?.policy ?? 'owner'
      if (saved.length === 0 && !envCid && !skybox && policy === 'owner') return

      if (saved.length > 0) {
        commitOwnObjects(saved)
        reconcileObjects()
      }
      if (!envCid && !skybox && policy === 'owner') return

      await new Promise<void>((resolve) => setTimeout(resolve, RESUME_WORLD_WAIT_MS))
      // Still the same room, same session? Otherwise this restore is stale.
      if (sessionRef.current !== session || activeRoomIdRef.current !== targetRoomId) return

      if (!currentWorldRef.current && envCid && listCatalog('world').some((i) => i.cid === envCid)) {
        await applyWorld(envCid)
        if (sessionRef.current !== session || activeRoomIdRef.current !== targetRoomId) return
      }
      // A skybox is never catalogued (see setSkybox's own doc), so there is no
      // local-availability gate to check the way applyWorld's listCatalog
      // check above does — applySkybox's own try/catch already tolerates an
      // unresolvable cid by simply leaving no skybox applied. applySkybox
      // itself only applies+persists locally (it's also the peer-told path),
      // so the broadcast that makes this the room's now-current skybox is
      // added here explicitly, same as applyWorld does for the environment.
      if (!currentSkyboxRef.current && skybox) {
        const applied = await applySkybox(skybox)
        if (sessionRef.current !== session || activeRoomIdRef.current !== targetRoomId) return
        if (applied) session.setSkybox(skybox)
      }
      if (policy !== 'owner' && !peerPolicySeenRef.current) setWorldPolicy(policy)
    },
    [applySkybox, applyWorld, commitOwnObjects, reconcileObjects, setWorldPolicy],
  )

  /**
   * Saved-room resume (see app.tsx's resume UI): joins the
   * recorded room and — unless cancelled in the meantime — restores the
   * recorded local pose. The room's world itself is no longer this function's
   * business: every join now restores the room's autosave (see join ->
   * restoreSavedWorld), which covers saved-room joins too.
   */
  const resumeJoin = useCallback(
    async (state: ResumeState, profile: PlayerProfile) => {
      resumeCancelledRef.current = false
      const joinPromise = join(state.roomId, profile, state.visibility)
      // join() claims its generation synchronously, before its own first
      // await — so by the time the call above has returned a (still-pending)
      // promise, joinSeqRef already reflects it. Safe to read here.
      const mySeq = joinSeqRef.current
      let timedOut = false
      await Promise.race([
        joinPromise,
        new Promise<void>((resolve) => {
          setTimeout(() => {
            timedOut = true
            resolve()
          }, RESUME_JOIN_TIMEOUT_MS)
        }),
      ])
      if (timedOut) {
        // RoomSession.join() has no abort signal, so the network attempt
        // itself is still running in the background — this only stops the UI
        // from waiting on it forever. Only touch phase if it's still ours to
        // touch: phaseRef.current === 'joining' means nothing has settled it
        // yet (not a real success, not a real error, not cancelResumeJoin's
        // own reset to 'idle'), and the generation check means no newer join
        // has since taken over. If the abandoned join eventually does
        // succeed, its own success path (see join()) still runs and takes the
        // app to 'joined' normally — we just stop promising the user that's
        // imminent.
        if (joinSeqRef.current === mySeq && phaseRef.current === 'joining') {
          setErrorCode('timeout')
          setPhase('error')
        }
        return
      }
      if (resumeCancelledRef.current) {
        // Only tear down if we're still the current generation. If a newer
        // join has since been claimed (the user cancelled and started a
        // fresh manual join before this one finally settled), that join now
        // owns sessionRef/phase — leave() here would tear down ITS session,
        // not this stale one's. (If this join actually succeeded, join()'s
        // own generation check already closed its now-orphaned session and
        // returned without touching shared state, so there's nothing left
        // for us to clean up in that case either.)
        if (joinSeqRef.current === mySeq) leave()
        return
      }
      if (!sessionRef.current) return // join failed — normal error surface handles it
      if (state.position) {
        // Back where they were, not a newcomer.
        arrivalRef.current = null
        worldRef.current?.setLocalPose(state.position)
      }
    },
    [join, leave],
  )

  /**
   * Best-effort cancel of an in-flight resumeJoin. Restores an operable UI
   * immediately — phase goes back to 'idle' right here, synchronously, so
   * JoinScreen's submit button is enabled the instant Cancel is clicked
   * rather than staying disabled until the underlying join happens to settle
   * (it cannot be hard-aborted — see RESUME_JOIN_TIMEOUT_MS's comment). The
   * flag alone lets resumeJoin notice, once it does settle, that it should
   * tear itself down (guarded by the generation counter so it can never
   * clobber a newer join the user started in the meantime — see resumeJoin).
   */
  const cancelResumeJoin = useCallback(() => {
    resumeCancelledRef.current = true
    // Retire the in-flight join's generation as well. Without this, a join
    // that succeeds a moment after the click still passes its own generation
    // check and reasserts phase 'joined' — visibly dropping the user into the
    // room they just cancelled out of, before resumeJoin's deferred leave()
    // pulls them back out again. Bumping here makes that join see itself as
    // stale, so it closes the session it opened and touches nothing else.
    joinSeqRef.current += 1
    setPhase('idle')
    setError(null)
    setErrorCode(null)
    if (vrsnsDebug) vrsnsDebug.phase = 'idle'
  }, [])

  // --- objects ---------------------------------------------------------------

  /**
   * Saves a placeable asset — a glTF/GLB prop or a piece of media (image,
   * video, audio). What it is decides how it renders once placed, so the
   * detected kind and MIME are stored alongside the bytes: the content store
   * keeps raw bytes only, and media needs its type back to decode. Images and
   * videos also get a real thumbnail for the catalog card instead of the
   * letter-badge fallback.
   *
   * Resolves the saved item's cid (or null on failure) rather than void —
   * see uploadWorld's identical doc for why (the drag-and-drop "add to
   * world" path needs it to chain into placeObject(cid)).
   */
  const uploadObject = useCallback(async (file: File): Promise<string | null> => {
    setObjectBusy(true)
    setObjectError(null)
    try {
      if (file.size > MAX_PLACEABLE_BYTES) {
        setObjectError('tooLarge')
        return null
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.byteLength > MAX_PLACEABLE_BYTES) {
        setObjectError('tooLarge')
        return null
      }
      const asset = detectPlacedAsset(file.name, bytes, file.type)
      // Publish-time shrink, BEFORE anything derives from these bytes: what
      // goes into the content store is what every peer in the room has to
      // pull over the data channel, and a 24 MB placement measurably pins
      // that channel over its buffer for as long as the transfer runs (see
      // scripts/e2e-netload.mjs). Returns null whenever shrinking is not a
      // clear win, so `published` is simply "the bytes to publish".
      const shrunk = await shrinkImageForPlacement(bytes, asset.kind, asset.mime)
      const published = shrunk?.bytes ?? bytes
      const publishedMime = shrunk?.mime ?? asset.mime
      if (shrunk) {
        console.debug(
          `object image shrunk: ${(bytes.byteLength / 1024 / 1024).toFixed(2)} MB -> ` +
            `${(published.byteLength / 1024 / 1024).toFixed(2)} MB`,
        )
      }
      // Best-effort: a thumbnail that fails to render never blocks the upload.
      // Taken from the PUBLISHED bytes so it can never describe something the
      // room will not actually receive.
      const thumb = (await captureMediaThumbnail(published, asset.kind, publishedMime)) ?? undefined
      const item = await addToCatalog('object', file.name, localUploadBytes(published), {
        asset: asset.kind,
        mime: publishedMime,
        thumb,
      })
      const list = listCatalog('object')
      // Keep the freshly generated data URL while thumbCid hydration resolves.
      setObjectModels(mergeCatalogThumbs(list, [item]))
      hydrateThumbs('object', list, setObjectModels)
      return item.cid
    } catch (e) {
      console.debug('object upload failed', e)
      setObjectError('invalid')
      return null
    } finally {
      setObjectBusy(false)
    }
  }, [hydrateThumbs])

  const placeObject = useCallback(
    async (cid: string, batchIndex?: number) => {
      const world = worldRef.current
      if (!world || worldPolicyRef.current === 'locked') return
      setObjectBusy(true)
      try {
        const item = listCatalog('object').find((o) => o.cid === cid)
        const asset = placeableAssetOf(cid)
        const bytes = await catalogBytes(cid)
        // A tc-storage inbox item's catalog cid names CIPHERTEXT (see
        // interop/spaceInbox.ts's header) — broadcasting that cid with the
        // placement would hand every peer in the room bytes they cannot
        // decrypt. The plaintext is published to the shared content store
        // HERE, at placement time — never at import time, per the contract
        // doc's "配置時の平文公開" line — and the fresh content-addressed cid
        // (repeat publishes of identical bytes return the same cid) rides
        // the placement instead. All three source fields are checked because
        // a tc-town character also sets source.name (its own name) but always
        // alongside characterId + vrmChecksum, which the inbox never sets.
        const source = item?.source
        const isSpaceInboxItem = source?.name === SPACE_SOURCE_NAME && source.characterId == null && source.vrmChecksum == null
        const placedCid = isSpaceInboxItem ? await publishVrmBytes(item?.name ?? 'Object', bytes) : cid
        const state = await world.placeObject(bytes, {
          cid: placedCid,
          name: item?.name ?? 'Object',
          kind: asset.kind,
          mime: asset.mime,
          // Credit travels with the object from here on, even once somebody
          // else takes over publishing or editing it.
          placedBy: profileRef.current.name,
        })
        // World.placeObject always drops at the SAME anchor (the placer's
        // feet, distance decided by WorldObjects) — it has no idea this call
        // is one of several from a batch drop. batchIndex 0 (or omitted, the
        // single-file/Place-button path every catalog panel uses) must be
        // byte-identical to before: no offset, no extra reconcile round-trip.
        // Anything greater fans the placement out sideways from that same
        // anchor before publishing it, so a five-file drop reads as a row
        // instead of a stack.
        if (batchIndex) {
          // Same heading World.placeObject itself just used to build the
          // anchor (World.getLocalPose().ry mirrors characterController.
          // heading — see placeBox above for the identical read), so the fan
          // is relative to the placer's OWN facing rather than world X/Z:
          // a batch always spreads out in front of whoever dropped it, no
          // matter which way they're standing. (cos h, -sin h) is whichever
          // side is perpendicular to facing (sin h, cos h) — which physical
          // side that lands on doesn't matter, only that it's deterministic.
          const heading = world.getLocalPose()?.ry ?? 0
          const rightX = Math.cos(heading)
          const rightZ = -Math.sin(heading)
          // Alternate sides, stepping out one more slot every second index:
          // 1 -> right, 2 -> left (same distance as 1), 3 -> further right, ...
          const side = batchIndex % 2 === 1 ? 1 : -1
          const slot = Math.ceil(batchIndex / 2)
          const offset = side * slot * BATCH_FAN_SPACING
          const fanned: PlacedObject = {
            ...state,
            x: clampPosition(state.x + rightX * offset, state.x),
            z: clampPosition(state.z + rightZ * offset, state.z),
          }
          commitOwnObjects(objects.current.claim(fanned))
          // Same "await before select" reasoning as placeBox: the mesh
          // World.placeObject built is still sitting at the un-fanned anchor
          // until a reconcile applies `fanned`'s position, so this avoids
          // handing the gizmo a mesh that visibly jumps a frame later.
          await reconcileObjects()
        } else {
          commitOwnObjects([...objects.current.own(), state])
        }
        refreshPlacedCounts()
        // A new object lands at the placer's feet and almost always has to be
        // moved, so placing IS the start of editing it: drop into the mode
        // with it selected instead of making the player come back and find it.
        // commitOwnObjects above has already made it selectable. For a batch,
        // each call selects its own object in turn — the last call in the
        // sequence naturally leaves the final one selected.
        setEditMode(true)
        worldRef.current?.selectObject(state.id)
      } catch (e) {
        console.debug('object place failed', cid, e)
      } finally {
        setObjectBusy(false)
      }
    },
    [commitOwnObjects, reconcileObjects, refreshPlacedCounts, setEditMode],
  )

  /**
   * Places a default 1m box in front of the local player (task #24) — box-
   * primitive authoring's entry point. Unlike placeObject/placeTownCharacter
   * this never touches World.placeObject: a box carries no model/media bytes
   * at all (see PlacedObject.box's doc — an empty cid is legal for this kind
   * alone), so there is nothing for WorldObjects to load. The PlacedObject is
   * built here directly and folded in through the exact same claim +
   * commitOwnObjects + reconcileObjects path every other placement publish
   * uses, so it is broadcast, autosaved and synced into the live scene with
   * no second code path. Drops straight into edit mode with the new box
   * selected — same "placing is the start of editing it" reasoning as
   * placeObject.
   */
  const placeBox = useCallback(async () => {
    const world = worldRef.current
    if (!world || worldPolicyRef.current === 'locked') return
    const pose = world.getLocalPose()
    const x = pose ? pose.x + Math.sin(pose.ry) * BOX_PLACE_DISTANCE : 0
    const z = pose ? pose.z + Math.cos(pose.ry) * BOX_PLACE_DISTANCE : 0
    const state: PlacedObject = {
      id: crypto.randomUUID(),
      cid: '',
      name: t('objects.boxName'),
      kind: 'box',
      x,
      y: 0,
      z,
      rotationY: pose?.ry ?? 0,
      scale: 1,
      placedBy: profileRef.current.name,
      box: { ...DEFAULT_BOX_APPEARANCE },
    }
    commitOwnObjects([...objects.current.own(), state])
    // Unlike placeObject (which awaits World.placeObject and so already has
    // a mesh to select by the time it calls selectObject), a box has no
    // World.placeObject call at all — reconcileObjects() is the only thing
    // that ever registers its mesh, and that registration happens inside
    // the ASYNC world.syncObjects it fires. Awaiting reconcileObjects() here
    // (see its own doc) guarantees the mesh exists before selectObject runs;
    // without it, ObjectEditor.select() looks the id up too early, finds
    // nothing, and silently clears the selection instead.
    await reconcileObjects()
    setEditMode(true)
    worldRef.current?.selectObject(state.id)
  }, [commitOwnObjects, reconcileObjects, setEditMode])

  /**
   * Places a tc-town character into the world as an NPC (R5 contract §6):
   * resolves its VRM the same way equipTownCharacter does
   * (resolveTownCharacterVrm), then drops it in front of the local player
   * through World.placeObject exactly like any other placement — same anchor/
   * scale math, no parallel positioning logic.
   *
   * placeObject()'s PlacementSource carries no `npc` field (it is not a thing
   * an arbitrary catalog placement has), so the npc binding is added to the
   * PlacedObject it returns and folded in via commitOwnObjects + an explicit
   * reconcileObjects(): WorldObjects already tracked the object from the
   * placeObject() call above with no npc field, and syncRemote's
   * stateDiffers/applyTransform (which does compare npc — see WorldObjects.ts)
   * is what actually merges it into the tracked copy, the same "attach
   * metadata to something already placed" path setObjectScript uses for
   * scripts. From here on this is an ordinary placement: same 'self' owner
   * set, same MSG_OBJECTS broadcast, same persistWorld autosave.
   */
  const placeTownCharacter = useCallback(
    async (entry: CharacterIndexEntry) => {
      const world = worldRef.current
      if (!world || worldPolicyRef.current === 'locked') return
      setObjectBusy(true)
      try {
        const resolved = await resolveTownCharacterVrm(entry)
        if (!resolved) throw new Error('tc-town character has no placeable VRM avatar')
        const usage = await inspectAvatarUsage(resolved.bytes, defaultShareDeps, entry.vrmChecksum)
        if (usage.distribution !== 'distributable' || usage.conditions.credit === 'required') return
        const cid = isPrivateAvatarId(resolved.cid)
          ? await publishVrmBytes(entry.name || entry.vrmFileName || 'Character', resolved.bytes)
          : resolved.cid
        const state = await world.placeObject(resolved.bytes, {
          cid,
          name: entry.name,
          kind: 'npc',
          placedBy: profileRef.current.name,
        })
        // voiceModel/voiceName ride the wire (unlike the persona, which stays
        // owner-local) because every peer synthesizes this NPC's speech itself
        // — without them each tab would voice the same character differently.
        const npcState: PlacedObject = {
          ...state,
          npc: {
            characterId: entry.id,
            radius: NPC_LIMITS.defaultRadius,
            ...(entry.voiceModel ? { voiceModel: entry.voiceModel } : {}),
            ...(entry.voiceName ? { voiceName: entry.voiceName } : {}),
          },
        }
        commitOwnObjects([...objects.current.own(), npcState])
        // Same await-before-select reasoning as placeBox above: syncRemote is
        // what merges the npc binding into the tracked copy, and selecting
        // before it settles can race the editor's id lookup.
        await reconcileObjects()
        setEditMode(true)
        worldRef.current?.selectObject(npcState.id)
      } catch (e) {
        console.debug('town character place failed', entry.id, e)
      } finally {
        setObjectBusy(false)
      }
    },
    [commitOwnObjects, reconcileObjects, setEditMode],
  )

  const clearObjects = useCallback(() => {
    if (worldPolicyRef.current === 'locked') return
    commitOwnObjects([])
    reconcileObjects()
  }, [commitOwnObjects, reconcileObjects])

  // --- editing already-placed objects ----------------------------------------
  // (setEditMode / requestEditObject live further up — placeObject needs them.)

  const setEditTool = useCallback((tool: EditTool) => {
    setEditToolState(tool)
    worldRef.current?.setEditTool(tool)
  }, [])

  /**
   * Flips the scale gizmo between uniform (locked, the default) and free
   * per-axis scaling. Relocking also snaps the CURRENT selection back to
   * uniform if it is per-axis: a placement the user just scaled freely on one
   * axis must visibly return to "all axes together" the moment the lock goes
   * on, or the gizmo would be locked while the object demonstrably isn't
   * (see World.normalizeScale — the same dominant-axis collapse
   * commitTransform's locked mode applies to any drag).
   */
  const setScaleLocked = useCallback(
    (locked: boolean) => {
      setScaleLockedState(locked)
      worldRef.current?.setScaleLocked(locked)
      if (!locked) return
      const selected = selectedObjectRef.current
      if (!selected?.scaleXYZ) return
      const normalized = worldRef.current?.normalizeScale(selected.id)
      if (!normalized) return
      commitOwnObjects(objects.current.claim(normalized))
      reconcileObjects()
      setSelectedObject(normalized)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /** Deletes just the selected placement (the rest of the world is untouched). */
  const deleteSelectedObject = useCallback(() => {
    const selected = selectedObjectRef.current
    if (!selected || worldPolicyRef.current === 'locked') return
    worldRef.current?.selectObject(null)
    setSelectedObject(null)
    // Deleting a peer's placement means claiming it first, so the removal is
    // published by us instead of being undone by its previous publisher.
    if (!objects.current.ownsLocally(selected.id)) objects.current.claim(selected)
    commitOwnObjects(objects.current.release(selected.id))
    reconcileObjects()
  }, [commitOwnObjects, reconcileObjects])

  // --- scripting: attach a preset behaviour, render its windows, surface problems ---

  /**
   * Attaches a built-in preset OR an arbitrary generated graph (the R3
   * "describe it" path — see src/script/generate.ts and ui/BehaviourDialog)
   * to a placement, or clears its script/trigger when `script` is null.
   * Gated exactly like any other edit — editableIds() already encodes "own
   * placements only" under 'owner' and "anything currently published" under
   * 'everyone' — and flows through claim()/commitOwnObjects(), the same
   * single path every other object edit uses (presets and generated graphs
   * alike), so the attach is published, autosaved (worldSave.ts) and
   * broadcast without a second storage path. reconcileObjects() re-syncs the
   * World from the updated union so its ScriptRuntime picks the change up
   * this frame, the same way placing or clearing objects already does.
   *
   * A generated graph carries its own `name` (see ScriptGraph.name) rather
   * than a preset id, so presetIdOf() naturally reports it as 'custom' in the
   * picker — nothing extra needed here to avoid mislabelling it as a preset.
   */
  /**
   * Thin adapter onto src/script/generate.ts: the module takes a whole
   * GenerateDeps object (its test seam for injecting a fake LLM), while the UI
   * only ever needs the progress callback. Narrowing it here keeps that test
   * seam out of the props contract, where it would read like something the UI
   * is allowed to substitute.
   */
  const runGenerateBehaviour = useCallback(
    (request: GenerateRequest, onProgress?: (progress: GenerateProgress) => void) =>
      generateBehaviour(request, onProgress ? { onProgress } : {}),
    [],
  )

  const setObjectScript = useCallback(
    (id: string, script: ObjectScriptInput) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current) return
      const next: PlacedObject = { ...current }
      if (script === null) {
        delete next.script
        delete next.trigger
      } else if (typeof script === 'string') {
        const preset = scriptPreset(script)
        if (preset) {
          next.script = preset.graph
          next.trigger = preset.trigger
        } else {
          delete next.script
          delete next.trigger
        }
      } else {
        next.script = script.graph
        if (script.trigger) next.trigger = script.trigger
        else delete next.trigger
      }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an NPC's hearing radius from EditToolbar. Same shape as
   * setObjectScript above: gate on worldPolicy + editableIds, read the live
   * placement off worldRef (not the render-time `objects` state, which can be
   * stale), clamp, claim + commitOwnObjects (which republishes MSG_OBJECTS,
   * refreshes NpcRuntime.setPlacements, and autosaves), then reconcile.
   */
  const setNpcRadius = useCallback(
    (id: string, radius: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current?.npc) return
      const clamped = clampNpcRadius(radius, current.npc.radius)
      if (clamped === current.npc.radius) return
      const next: PlacedObject = { ...current, npc: { ...current.npc, radius: clamped } }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an NPC's TTS voice override from EditToolbar. Same shape as
   * setNpcRadius above — gate on worldPolicy + editableIds, read the live
   * placement off worldRef (not the render-time `objects` state, which can be
   * stale), claim + commitOwnObjects, then reconcile. Unlike radius there is
   * no numeric range to clamp to; the wire decoder (src/net/protocol.ts)
   * already trims/caps whatever lands in voiceName. An empty string clears
   * the override (deletes the field) rather than storing '' — voiceName's
   * contract is "absent means the shared default" (src/shared/types.ts), and
   * ttsClient.ts's own `trim() || …` fallback only sees that if the key is
   * actually gone.
   */
  const setNpcVoice = useCallback(
    (id: string, voiceName: string) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current?.npc) return
      const trimmed = voiceName.trim()
      if (trimmed === (current.npc.voiceName ?? '')) return
      const npc = { ...current.npc }
      if (trimmed) npc.voiceName = trimmed
      else delete npc.voiceName
      const next: PlacedObject = { ...current, npc }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an NPC's approach-trigger radius from EditToolbar (task #23
   * follow-up). Same shape as setNpcRadius above, but `range` of `undefined`
   * DELETES the field rather than clamping it — NpcBinding.approachRange's
   * own contract is "absent means the feature is off", the opposite
   * fallback from `radius`, which always has a sensible default (see the
   * field's own doc in shared/types.ts).
   */
  const setNpcApproachRange = useCallback(
    (id: string, range: number | undefined) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current?.npc) return
      if (range === undefined) {
        if (current.npc.approachRange === undefined) return
        const npc = { ...current.npc }
        delete npc.approachRange
        const next: PlacedObject = { ...current, npc }
        commitOwnObjects(objects.current.claim(next))
        reconcileObjects()
        if (selectedObjectRef.current?.id === id) setSelectedObject(next)
        return
      }
      const fallback = current.npc.approachRange ?? NPC_LIMITS.minApproachRange
      const clamped = clampNpcApproachRange(range, fallback)
      if (clamped === current.npc.approachRange) return
      const next: PlacedObject = { ...current, npc: { ...current.npc, approachRange: clamped } }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an NPC's chase-leash radius from EditToolbar (per-NPC chaseRange
   * override). Same shape as setNpcApproachRange above, with `undefined`
   * DELETING the field — NpcBinding.chaseRange's contract is "absent means
   * the default leash (approachRange x CHASE_LEASH_FACTOR)", the opposite of
   * the feature-off semantics approachRange's absence carries. Clamped to
   * NPC_LIMITS bounds and never below the placement's own approachRange —
   * a chase range under the trigger would make an engaged NPC abandon the
   * moment the player crosses back past the trigger line.
   */
  const setNpcChaseRange = useCallback(
    (id: string, range: number | undefined) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current?.npc) return
      if (range === undefined) {
        if (current.npc.chaseRange === undefined) return
        const npc = { ...current.npc }
        delete npc.chaseRange
        const next: PlacedObject = { ...current, npc }
        commitOwnObjects(objects.current.claim(next))
        reconcileObjects()
        if (selectedObjectRef.current?.id === id) setSelectedObject(next)
        return
      }
      const fallback = current.npc.chaseRange ?? NPC_LIMITS.minChaseRange
      const clamped = clampNpcChaseRange(range, current.npc.approachRange ?? NPC_LIMITS.minChaseRange, fallback)
      if (clamped === current.npc.chaseRange) return
      const next: PlacedObject = { ...current, npc: { ...current.npc, chaseRange: clamped } }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an NPC's mode/lines/lineOrder from the dialogue authoring UI (R8).
   * Same shape as setNpcRadius above: gate on worldPolicy + editableIds, read
   * the live placement off worldRef (not the render-time `objects` state,
   * which can be stale), claim + commitOwnObjects, then reconcile.
   *
   * `lines` is stored ON THE PLACEMENT — and so travels the wire, unlike the
   * persona, which deliberately never does (see NpcBinding's own doc) —
   * because there is no shared roster to resolve authored lines from the way
   * a persona resolves from tc-town's character store: they exist nowhere
   * except right here, authored against this one placement. That also means
   * a peer who later adopts this placement (publishing an id IS the claim —
   * see ObjectRegistry) inherits working dialogue instead of a mute NPC.
   *
   * Normalization mirrors what the wire decoder (src/net/protocol.ts) applies
   * to a peer's own edit, so the local path and the wire path always agree on
   * what a given input settles to: each line is trimmed, empties are dropped,
   * each survivor is capped to NPC_LIMITS.maxLineChars, and the array is
   * capped to NPC_LIMITS.maxLines.
   *
   * Fields that carry no information are stored ABSENT rather than at their
   * default value — the same "absent means the default" contract voiceName/
   * approachRange already use — so an untouched placement stays byte-identical
   * to what an older peer already publishes and MSG_OBJECTS stays small:
   * `mode: 'ai'` is dropped (absent already means 'ai'), an empty line array
   * is dropped (absent already means silent in 'lines' mode), and
   * `lineOrder: 'sequence'` is dropped (absent already means 'sequence').
   */
  const setNpcDialogue = useCallback(
    (id: string, dialogue: { mode: NpcMode; lines: string[]; lineOrder: NpcLineOrder }) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current?.npc) return
      const lines = dialogue.lines
        .map((line) => line.trim().slice(0, NPC_LIMITS.maxLineChars))
        .filter((line) => line.length > 0)
        .slice(0, NPC_LIMITS.maxLines)
      const npc = { ...current.npc }
      if (dialogue.mode === 'ai') delete npc.mode
      else npc.mode = dialogue.mode
      if (lines.length === 0) delete npc.lines
      else npc.lines = lines
      if (dialogue.lineOrder === 'sequence') delete npc.lineOrder
      else npc.lineOrder = dialogue.lineOrder
      if (
        npc.mode === current.npc.mode &&
        npc.lineOrder === current.npc.lineOrder &&
        (npc.lines ?? []).length === (current.npc.lines ?? []).length &&
        (npc.lines ?? []).every((line, i) => line === (current.npc?.lines ?? [])[i])
      ) {
        return
      }
      const next: PlacedObject = { ...current, npc }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an 'audio'/'video' placement's own volume multiplier from
   * EditToolbar. Same shape as setNpcRadius above: gate on worldPolicy +
   * editableIds, read the live placement off worldRef (not the render-time
   * `objects` state, which can be stale), clamp, claim + commitOwnObjects,
   * then reconcile. reconcileObjects()'s world.syncObjects call is also what
   * retunes the placement's already-playing PositionalAudio in place — see
   * WorldObjects.syncRemote/retuneAudio — not this function directly; that
   * one path also covers a peer's own volume edit arriving over MSG_OBJECTS,
   * so there is nothing extra to wire here for that case.
   */
  const setObjectVolume = useCallback(
    (id: string, volume: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current || (current.kind !== 'audio' && current.kind !== 'video')) return
      const fallback = current.volume ?? VOLUME_DEFAULT
      const clamped = clampVolume(volume, fallback)
      if (clamped === fallback) return
      const next: PlacedObject = { ...current, volume: clamped }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an 'audio'/'video' placement's audible range from EditToolbar.
   * Same shape (and same live-retune path via reconcileObjects) as
   * setObjectVolume above.
   */
  const setObjectAudibleRange = useCallback(
    (id: string, range: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current || (current.kind !== 'audio' && current.kind !== 'video')) return
      const fallback = current.audibleRange ?? AUDIBLE_RANGE_DEFAULT
      const clamped = clampAudibleRange(range, fallback)
      if (clamped === fallback) return
      const next: PlacedObject = { ...current, audibleRange: clamped }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an 'audio'/'video' placement's full-volume radius from
   * EditToolbar. Same shape (and same live-retune path via reconcileObjects)
   * as setObjectVolume/setObjectAudibleRange above, but `fallback` is
   * effectiveFalloffStart(range, current.falloffStart) rather than a bare
   * *_DEFAULT constant — an unset falloffStart's default depends on the
   * placement's OWN audibleRange (AUDIO_FULL_FRACTION of it), so there is no
   * fixed number to fall back to the way VOLUME_DEFAULT/AUDIBLE_RANGE_DEFAULT
   * give the other two setters (see clampFalloffStart's doc in uiContract.ts
   * for the full reasoning). clampFalloffStart itself only enforces
   * FALLOFF_START_MIN/MAX — the range-relative ceiling is effectiveFalloffStart's
   * job, applied wherever falloffStart is actually read, not baked into what
   * gets stored here.
   */
  const setObjectFalloffStart = useCallback(
    (id: string, falloffStart: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current || (current.kind !== 'audio' && current.kind !== 'video')) return
      const range = current.audibleRange ?? AUDIBLE_RANGE_DEFAULT
      const fallback = effectiveFalloffStart(range, current.falloffStart)
      const clamped = clampFalloffStart(falloffStart, fallback)
      if (clamped === fallback) return
      const next: PlacedObject = { ...current, falloffStart: clamped }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits an 'audio'/'video' placement's sound-source offset from
   * EditToolbar's X/Y/Z fields. Same shape as setObjectPosition below (all
   * three axes always supplied together, each clamped independently), but
   * gated on kind like setObjectVolume/setObjectAudibleRange above, and
   * clamped to ±AUDIO_OFFSET_LIMIT (clampAudioOffsetAxis) rather than
   * ±EDIT_POS_LIMIT — this is metres from the placement's own origin, not a
   * world coordinate. `fallback` is the placement's current offset, or
   * {0,0,0} (sound emitted from the placement's own origin) for a placement
   * that never set one — PlacedObject.audioOffset's own "absent means" default.
   */
  const setObjectAudioOffset = useCallback(
    (id: string, offset: { x: number; y: number; z: number }) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current || (current.kind !== 'audio' && current.kind !== 'video')) return
      const fallback = current.audioOffset ?? { x: 0, y: 0, z: 0 }
      const x = clampAudioOffsetAxis(offset.x, fallback.x)
      const y = clampAudioOffsetAxis(offset.y, fallback.y)
      const z = clampAudioOffsetAxis(offset.z, fallback.z)
      if (x === fallback.x && y === fallback.y && z === fallback.z) return
      const next: PlacedObject = { ...current, audioOffset: { x, y, z } }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits any placement's uniform scale from EditToolbar's numeric field —
   * the exact-value counterpart to dragging the Resize gizmo (a drag can't
   * land on an exact number or make two objects match). Same shape as
   * setObjectVolume/setObjectAudibleRange above (gate on worldPolicy +
   * editableIds, read the live placement off worldRef, clamp, claim +
   * commitOwnObjects, then reconcile), but with no `kind` guard: scale is a
   * required field on every PlacedObject, not an optional one like
   * volume/audibleRange, so `fallback` for clampScale is simply the
   * placement's current scale rather than a *_DEFAULT constant.
   */
  const setObjectScale = useCallback(
    (id: string, scale: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current) return
      const clamped = clampScale(scale, current.scale)
      if (clamped === current.scale) return
      const next: PlacedObject = { ...current, scale: clamped }
      // The uniform field IS the locked mode — writing it redefines the
      // placement as uniform, dropping any per-axis scale it had (see
      // PlacedObject.scaleXYZ's doc for the same rule on the wire).
      delete next.scaleXYZ
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits ONE axis of a placement's scale (EditToolbar's X/Y/Z fields, shown
   * in the scale lock's unlocked mode) — the per-axis counterpart to
   * setObjectScale above, same shape (gate on worldPolicy + editableIds, read
   * the live placement, clamp, claim + commitOwnObjects, then reconcile).
   * Writing any axis turns the placement per-axis (PlacedObject.scaleXYZ);
   * the other two axes come from the current effective scale — scaleXYZ if
   * the placement already has one, else its uniform `scale` on all three —
   * and `scale` itself is left at the last uniform value (an older peer's
   * view of this placement).
   */
  const setObjectScaleAxis = useCallback(
    (id: string, axis: 'x' | 'y' | 'z', value: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current) return
      const base = current.scaleXYZ ?? { x: current.scale, y: current.scale, z: current.scale }
      const clamped = clampScale(value, base[axis])
      if (clamped === base[axis]) return
      const next: PlacedObject = { ...current, scaleXYZ: { ...base, [axis]: clamped } }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits any placement's world position from EditToolbar's X/Y/Z numeric
   * fields (task #26) — the exact-value counterpart to dragging the Move
   * gizmo. Same shape as setObjectScale above, clamped to ±EDIT_POS_LIMIT
   * (uiContract.ts's clampPosition) per axis. All three axes are always
   * supplied together — EditToolbar reads the other two off the live
   * selection before calling this, so editing one axis never has to guess
   * at the others.
   */
  const setObjectPosition = useCallback(
    (id: string, position: { x: number; y: number; z: number }) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current) return
      const x = clampPosition(position.x, current.x)
      const y = clampPosition(position.y, current.y)
      const z = clampPosition(position.z, current.z)
      if (x === current.x && y === current.y && z === current.z) return
      const next: PlacedObject = { ...current, x, y, z }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits any placement's Y rotation from EditToolbar's degree field (task
   * #26) — the exact-value counterpart to dragging the Rotate gizmo. Same
   * shape as setObjectScale above; `radians` normalizes to (-π, π] via
   * clampRotation rather than clamping to a min/max, since a rotation wraps.
   * EditToolbar itself works in degrees and converts at its own boundary, so
   * this stays in the same radians unit PlacedObject.rotationY has always
   * used.
   */
  const setObjectRotation = useCallback(
    (id: string, radians: number) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current) return
      const rotationY = clampRotation(radians, current.rotationY)
      if (rotationY === current.rotationY) return
      const next: PlacedObject = { ...current, rotationY }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Edits a 'box' placement's appearance from EditToolbar's box-authoring
   * section (task #24). Same shape as setObjectScale above (gate on
   * worldPolicy + editableIds, read the live placement off worldRef, claim +
   * commitOwnObjects, then reconcile — reconcileObjects()'s world.syncObjects
   * call is also what rebuilds the box's mesh/texture in place, same
   * "reconcile does the live retune" reasoning setObjectVolume's doc gives),
   * but merges `patch` into the CURRENT box appearance rather than replacing
   * it outright, since EditToolbar's fields (width/height/depth/color/
   * texture/tile) each publish just the one field that changed. sx/sy/sz
   * clamp to BOX_SIZE_MIN/MAX and textureTile to BOX_TILE_MIN/MAX
   * (net/protocol.ts) — the same bounds parseBoxAppearance clamps a peer's
   * box to on the wire. `textureCid` is dropped (not merely emptied) when
   * `patch` supplies a falsy value, which is exactly how EditToolbar's
   * "remove texture" affordance clears it.
   */
  const setObjectBox = useCallback(
    (id: string, patch: Partial<BoxAppearance>) => {
      if (worldPolicyRef.current === 'locked') return
      if (!objects.current.editableIds(worldPolicyRef.current).includes(id)) return
      const current = worldRef.current?.listPlacedObjects().find((o) => o.id === id)
      if (!current || current.kind !== 'box' || !current.box) return
      const merged = { ...current.box, ...patch }
      const box: BoxAppearance = {
        sx: clampBoxSize(merged.sx, current.box.sx),
        sy: clampBoxSize(merged.sy, current.box.sy),
        sz: clampBoxSize(merged.sz, current.box.sz),
        color: merged.color,
      }
      if (merged.textureCid) box.textureCid = merged.textureCid
      if (merged.textureTile !== undefined) {
        box.textureTile = clampBoxTile(merged.textureTile, current.box.textureTile ?? BOX_TILE_DEFAULT)
      }
      const next: PlacedObject = { ...current, box }
      commitOwnObjects(objects.current.claim(next))
      reconcileObjects()
      if (selectedObjectRef.current?.id === id) setSelectedObject(next)
    },
    [commitOwnObjects, reconcileObjects],
  )

  /**
   * Publishes an image's bytes to the shared content store for a box's
   * texture (EditToolbar's box-authoring section), WITHOUT filing a catalog
   * entry — see this function's own doc on SessionApi for why a box texture
   * is authored inline rather than a reusable catalog item. Reuses exactly
   * the shrink-then-publish steps uploadObject already runs (the size guard,
   * shrinkImageForPlacement, then the store publish) so a box texture is
   * bounded and bandwidth-conscious the same way any other placed image is;
   * the only difference is skipping addToCatalog's localStorage/thumbnail
   * bookkeeping. Resolves null on any failure — the caller (EditToolbar)
   * only ever forwards a cid it can trust into setObjectBox.
   */
  const uploadBoxTexture = useCallback(async (file: File): Promise<string | null> => {
    try {
      if (file.size > MAX_PLACEABLE_BYTES) return null
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.byteLength > MAX_PLACEABLE_BYTES) return null
      const shrunk = await shrinkImageForPlacement(bytes, 'image', file.type)
      const published = shrunk?.bytes ?? bytes
      return await publishVrmBytes(file.name, published)
    } catch (e) {
      console.debug('box texture upload failed', e)
      return null
    }
  }, [])

  /** Every script window currently open. Called fresh every frame by ScriptWindowsHost — never memoize the result. */
  const getScriptWindows = useCallback((): ScriptWindow[] => worldRef.current?.scriptWindows() ?? [], [])

  /** Projects a script window's anchor to screen space this frame. */
  const projectScriptAnchor = useCallback(
    (anchor: UiAnchor): ScreenProjection | null => worldRef.current?.projectAnchor(anchor) ?? null,
    [],
  )

  const onScriptUiEvent = useCallback((scriptId: string, event: string) => {
    worldRef.current?.fireScriptUiEvent(scriptId, event)
  }, [])

  /**
   * Resolves a script's ui/image `cid` to a blob URL, synchronously — see the
   * cache declared above. ScriptWindowLayer calls this at render time, so a
   * miss kicks off the fetch and returns null for this frame; the image
   * appears once the fetch resolves and bumps the tick to force a re-render.
   * The cache is bounded by how many distinct cids a script author actually
   * shows, and is revoked wholesale on unmount (see the disposal effect
   * below) rather than per-entry, since a script may reuse the same cid
   * across several windows or show it again after hiding it.
   */
  const resolveScriptImage = useCallback((cid: string): string | null => {
    const cached = scriptImageCache.current.get(cid)
    if (cached) return cached
    if (!scriptImagePending.current.has(cid)) {
      scriptImagePending.current.add(cid)
      void catalogBytes(cid)
        .then((bytes) => {
          const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
          const url = URL.createObjectURL(new Blob([buffer]))
          scriptImageCache.current.set(cid, url)
          setScriptImageTick((n) => n + 1)
        })
        .catch((e) => console.debug('script image resolve failed', cid, e))
        .finally(() => scriptImagePending.current.delete(cid))
    }
    return null
  }, [])

  // Problems (validation failures, runaway halts) are a dynamic fact of the
  // running VM, not something any single event produces — so they're polled
  // rather than pushed, same rationale as SCRIPT_PROBLEMS_POLL_MS's comment.
  useEffect(() => {
    if (phase !== 'joined') {
      setScriptProblems(new Map())
      return
    }
    const id = setInterval(() => {
      const next = worldRef.current?.scriptProblems() ?? new Map()
      // Functional form on purpose: comparing against the previous snapshot
      // (sameScriptProblems) means this closure never needs scriptProblems
      // itself, so it stays out of this effect's dependency list.
      setScriptProblems((prev) => (sameScriptProblems(prev, next) ? prev : next))
    }, SCRIPT_PROBLEMS_POLL_MS)
    return () => clearInterval(id)
  }, [phase])

  // Feeds NpcRuntime.observe() ~1Hz with every known player position (local +
  // remote), for proximity greetings. NpcRuntime itself owns the outside-
  // >inside edge detection and per-(npc,player) cooldown — this effect only
  // supplies fresh positions on a cadence, same "dynamic fact, not an event"
  // reasoning as the scriptProblems poll above.
  useEffect(() => {
    if (phase !== 'joined') return
    const id = setInterval(() => {
      const world = worldRef.current
      const session = sessionRef.current
      if (!world || !session) return
      const speakers: NpcSpeaker[] = []
      const pose = world.getLocalPose()
      if (pose) speakers.push({ id: session.selfId, name: profileRef.current.name, x: pose.x, y: pose.y, z: pose.z })
      for (const [peerId, pos] of remotePositions.current) {
        speakers.push({ id: peerId, name: world.remoteDisplayName(peerId) ?? peerId, x: pos.x, y: pos.y, z: pos.z })
      }
      npcRuntimeRef.current.observe(speakers)
      // R7: refresh which owned NPCs the approach-movement state machine
      // must not walk home while (see NpcRuntime.isHeld / World.setHeldNpcs)
      // on this same cadence — a fraction of a second of staleness is
      // harmless, and this loop already has npcRuntimeRef in hand.
      world.setHeldNpcs(new Set(npcRuntimeRef.current.heldObjectIds()))
    }, NPC_OBSERVE_INTERVAL_MS)
    return () => clearInterval(id)
  }, [phase])

  // --- camera + mobile -------------------------------------------------------

  const toggleView = useCallback(() => worldRef.current?.toggleView(), [])
  const setMobileMove = useCallback((x: number, y: number) => worldRef.current?.setMobileMove(x, y), [])
  const setMobileJump = useCallback((p: boolean) => worldRef.current?.setMobileJump(p), [])
  const setMobileSprint = useCallback((p: boolean) => worldRef.current?.setMobileSprint(p), [])
  const setMobileCrouch = useCallback((p: boolean) => worldRef.current?.setMobileCrouch(p), [])

  useEffect(() => {
    return () => {
      sessionRef.current?.leave()
      audioRef.current?.dispose()
      worldRef.current?.dispose()
      worldRef.current = null
      npcRuntimeRef.current.reset()
      for (const url of scriptImageCache.current.values()) URL.revokeObjectURL(url)
      scriptImageCache.current.clear()
    }
  }, [])

  // --- arrival: stand beside the people already here --------------------------

  useEffect(() => {
    if (phase !== 'joined') return
    const id = setInterval(() => {
      const arrival = arrivalRef.current
      const world = worldRef.current
      if (!arrival || !world) return
      const peers = [...remotePositions.current].map(([peerId, pos]) => ({ id: peerId, ...pos }))
      if (world.updateArrival(arrival, performance.now(), peers)) arrivalRef.current = null
    }, ARRIVAL_INTERVAL_MS)
    return () => clearInterval(id)
  }, [phase])

  // --- resume: keep the last position fresh while joined ----------------------

  // Periodic autosave while joined (~5s cadence) — cheap best-effort snapshot,
  // skipped when the world hasn't produced a pose yet (e.g. right at mount).
  useEffect(() => {
    if (phase !== 'joined') return
    const id = setInterval(() => {
      const pose = worldRef.current?.getLocalPose()
      if (pose) updateResumeState({ position: pose })
    }, RESUME_POSITION_SAVE_INTERVAL_MS)
    return () => clearInterval(id)
  }, [phase])

  // Also snapshot right before the tab actually goes away — the periodic
  // interval alone could miss the last few seconds. Registered once; reads
  // phaseRef at fire time since these fire outside React's render cycle.
  useEffect(() => {
    const saveOnExit = () => {
      if (phaseRef.current !== 'joined') return
      const pose = worldRef.current?.getLocalPose()
      if (pose) updateResumeState({ position: pose })
    }
    window.addEventListener('beforeunload', saveOnExit)
    window.addEventListener('pagehide', saveOnExit)
    return () => {
      window.removeEventListener('beforeunload', saveOnExit)
      window.removeEventListener('pagehide', saveOnExit)
    }
  }, [])

  // Keep the address bar's `?room=` in sync with whatever room is actually
  // joined. Driven off phase/roomId alone (not called from join/leave/
  // switchRoom directly) so every path that lands there — deep-link join,
  // auto-resume, manual join, discovery click, switchRoom's leave-then-join —
  // is covered by this one effect instead of needing its own URL-sync call.
  // replaceState (not pushState) so joining/leaving a room never grows
  // browser history.
  useEffect(() => {
    if (phase === 'joined' && roomId) {
      const url = withRoomParam(roomId)
      if (url) syncLocationToUrl(url)
    } else if (phase === 'idle') {
      const url = withoutRoomParam()
      if (url) syncLocationToUrl(url)
    }
  }, [phase, roomId])

  const inviteUrl = useMemo(() => computeInviteUrl(roomId), [roomId])
  const avatarThumbs = useMemo<Readonly<Record<string, string>>>(() => {
    const thumbs: Record<string, string> = { ...remoteAvatarThumbs }
    for (const avatar of avatars) {
      if (avatar.thumb) thumbs[avatar.cid] = avatar.thumb
    }
    return thumbs
  }, [avatars, remoteAvatarThumbs])

  return {
    phase,
    error,
    errorCode,
    selfId: sessionRef.current?.selfId ?? null,
    roomId,
    peerCount,
    messages,
    avatarThumbs,
    micState,
    voice: {
      rows: [...voicePeersRef.current].map(([id, p]) => {
        const setting = getVoiceSetting(id)
        const live = voiceView.voices[id]
        return { id, name: p.name, color: p.color, speaking: !!live?.speaking, volume: setting.volume, muted: setting.muted, hasVoice: !!live }
      }),
      selfSpeaking: voiceView.selfSpeaking,
      blocked: voiceView.blocked,
      setVolume: (id, volume) => audioRef.current?.setVolume(id, volume),
      setMuted: (id, muted) => audioRef.current?.setMuted(id, muted),
      muteAll: (muted) => {
        for (const id of voicePeersRef.current.keys()) audioRef.current?.setMuted(id, muted)
      },
      resume: () => audioRef.current?.resume(),
    },
    profile,
    inviteUrl,
    discoveredRooms,
    roomVisibility,
    setRoomVisibility,
    joinDiscoveredRoom,
    avatars,
    worlds,
    objectModels,
    townCharacters,
    currentAvatarCid,
    currentWorld,
    currentSkybox,
    placedCount,
    placedCountsByCid,
    ownPlacedCount,
    worldPolicy,
    orphanCount,
    editMode,
    editTool,
    selectedObject,
    avatarBusy,
    worldBusy,
    objectBusy,
    objectError,
    avatarError,
    join,
    resumeJoin,
    cancelResumeJoin,
    switchRoom,
    leave,
    leaveRoom,
    sendChat,
    toggleMic,
    setInputEnabled,
    uploadAvatar,
    uploadAvatarToCatalog,
    equipAvatar,
    equipTownCharacter,
    removeAvatar,
    clearAvatarError,
    uploadWorld,
    applyWorld,
    resetWorld,
    setSkybox,
    removeSkybox,
    skyboxError,
    setWorldPolicy,
    exportWorldManifest,
    importWorldManifest,
    uploadObject,
    placeObject,
    placeBox,
    placeTownCharacter,
    clearObjects,
    setEditMode,
    setEditTool,
    scaleLocked,
    setScaleLocked,
    setObjectScaleAxis,
    deleteSelectedObject,
    setObjectScript,
    setNpcRadius,
    setNpcVoice,
    setNpcApproachRange,
    setNpcChaseRange,
    setNpcDialogue,
    setObjectVolume,
    setObjectAudibleRange,
    setObjectFalloffStart,
    setObjectAudioOffset,
    setObjectScale,
    setObjectPosition,
    setObjectRotation,
    setObjectBox,
    uploadBoxTexture,
    generateBehaviour: runGenerateBehaviour,
    scriptProblems,
    getScriptWindows,
    projectScriptAnchor,
    resolveScriptImage,
    onScriptUiEvent,
    updateProfile,
    toggleView,
    setMobileMove,
    setMobileJump,
    setMobileSprint,
    setMobileCrouch,
    attachCanvas,
  }
}

/** Returns false when the avatar could not be loaded, so the caller can allow a retry. */
async function loadRemoteAvatar(world: World, id: string, cid: string, isCurrent: () => boolean): Promise<boolean> {
  try {
    // Deliberately no vault write here — NOT because a peer's avatar stays
    // memory-only (it doesn't: catalogBytes -> vrmBytesFromCid -> storage_get
    // hits mistlib's resolve_or_fetch, which verifies, track_blocks and
    // store_blocks the fetched chunks into OPFS as plaintext and serves them
    // onward from there; see mistlib-core/src/storage/engine.rs). R6's vault
    // exists to encrypt persistence tc-vrsns2 itself performs, and there is
    // no delete API for what mistlib already cached, so a vault copy here
    // would only be a second resting place on top of one we cannot remove —
    // not a replacement for it.
    const bytes = await catalogBytes(cid)
    if (!isCurrent()) return false
    await world.setRemoteAvatar(id, cid, bytes)
    return true
  } catch (e) {
    console.debug('remote avatar load failed', id, e)
    return false
  }
}
