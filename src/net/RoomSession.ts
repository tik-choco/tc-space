// P2P room session: presence, state sync, chat, profiles, and mic voice over
// the page's single shared MistNode (src/lib/mistNode.ts).
//
// mistlib exposes exactly one onEvent slot for the whole node, shared with
// DiscoverySession's always-on discovery-lobby room — so events are received
// via mistNode.ts's subscribeRoomEvents(), which fans the one slot out by
// roomId. Per the @tik-choco/mistlib-web wrapper, onRemoteTrack()/onMediaEvent() still
// share a single `_onMediaEvent` slot, and the discovery room has no media
// use for it, so RoomSession keeps sole, direct ownership of that one (never
// register onRemoteTrack alongside). Every handler is guarded so events
// firing after leave() are dropped.

import {
  DELIVERY_RELIABLE,
  DELIVERY_UNRELIABLE,
  EVENT_AOI_ENTERED,
  EVENT_NEIGHBORS,
  EVENT_OVERLAY,
  EVENT_PEER_CONNECTED,
  EVENT_PEER_DISCONNECTED,
  EVENT_RAW,
  EVENT_ROOM_JOINED,
  MEDIA_EVENT_TRACK_ADDED,
  MEDIA_EVENT_TRACK_REMOVED,
} from '@tik-choco/mistlib-web'
import type {
  DeliveryMethod,
  MediaEventPayload,
  MistNode,
} from '@tik-choco/mistlib-web'
import { currentNodeId, ensureMistNode, subscribeRoomEvents, toBytes } from '../lib/mistNode'
import { DISCOVERY_ROOM_ID } from './DiscoverySession'
import { vrsnsDebug } from '../lib/debugHook'
import type {
  ChatMessage,
  ObjectState,
  PlacedObject,
  PlayerProfile,
  PlayerState,
  Skybox,
  WorldEditPolicy,
  WorldEnvironment,
} from '../shared/types'
import type { ScriptInput } from '../script/ir'
import {
  FALLBACK_COLOR,
  FALLBACK_NAME,
  MSG_CHAT,
  MSG_EVENT,
  MSG_INPUT,
  MSG_LEAVE,
  MSG_LOCK,
  MSG_NPC_SPEECH,
  MSG_OBJ_STATE,
  MSG_OBJECTS,
  MSG_POSE,
  MSG_PROFILE,
  MSG_SPEAKING,
  MSG_STATE,
  MSG_STATE_REQ,
  MSG_UNHEARD,
  MSG_WORLD,
  ROOM_ID_RE,
  TEXT_MAX_LEN,
  decode,
  encode,
  sanitizeProfile,
  unwrapEnvelope,
} from './protocol'
// Type-only, so it stays a separate import (verbatimModuleSyntax) from the
// MSG_EVENT/MSG_INPUT kind constants pulled from the same module above.
import type { ScriptEffect } from './protocol'
import type { NpcSpeechMessage, XrPose } from './protocol'

/** App prefix keeps our rooms from colliding with other mistlib apps. */
const ROOM_PREFIX = 'tc-vrsns2/'
/** The one local mic track id — registered once, then toggled warm. */
const MIC_TRACK_ID = 'mic'

// Peer discovery/presence tuning, ported from tc-vrsns (its NetworkClient
// uses aoiRange 64, a 500 ms getNeighbors() presence loop, and ~1 Hz
// overlay position updates). mistlib's default aoiRange is only 10 — beyond
// that distance the overlay culls the peer link and sync stops, so it must
// be widened before joinRoom.
const AOI_RANGE = 64
/**
 * Link to the nearest people, up to mistlib's limit of 30, whichever way they
 * stand. The default mode picks by direction instead, and re-picks as people
 * move or come back, so that somebody who had just reloaded was often dropped
 * again. Voice only travels over direct links, so a missing one is a person
 * who cannot be heard.
 */
const CONNECTION_MODE = 'node_list_proximity'
const PRESENCE_INTERVAL_MS = 500
/** node.updatePosition() cadence — feeds the AOI overlay only, not remote avatars. */
const POSITION_SYNC_INTERVAL_MS = 1000
/** Min interval between hello re-sends to a peer that hasn't answered yet. */
const GREET_MIN_INTERVAL_MS = 2000
/**
 * A peer is dropped when it is absent from getNeighbors() AND has been
 * silent this long. The local player streams state at ~10 Hz (see
 * World.onLocalState), so a live peer's lastSeen is always fresh.
 */
const PEER_TIMEOUT_MS = 4000

/**
 * Our microphone goes only to people known to be here: linked to us in the
 * room, or heard from in it this recently.
 */
const MIC_PRESENCE_MS = 1500
/**
 * Once somebody dropped out, what arrives from them within this time may have
 * been under way already, and does not show that they are back.
 */
const MIC_LEFTOVER_MS = 1000

/** How often we tell the room that we are speaking, while we are. */
const SPEAKING_INTERVAL_MS = 900
/** How many of those somebody may get without hearing us before they say so. */
const UNHEARD_MAX = 3
/** To send our voice to somebody afresh, we stop for this long (several rounds of syncPresence)... */
const RESEND_PAUSE_MS = 1000
/** ...of two people who do not hear each other, the higher id starts this much later... */
const RESEND_YIELD_MS = 2000
/** ...and nobody gets it again sooner than this, times the number of tries so far (up to 4). */
const RESEND_MIN_INTERVAL_MS = 8000

const textDecoder = new TextDecoder()

export type MicState = 'off' | 'on' | 'error'

type PeerEntry = {
  profile: PlayerProfile | null
  lastSeen: number
}

export class RoomSession {
  // Callbacks — settable properties; all optional. Cleared by leave().
  onPeerJoined: ((id: string) => void) | null = null
  onPeerLeft: ((id: string) => void) | null = null
  onRemoteState: ((id: string, state: PlayerState) => void) | null = null
  onChat: ((msg: ChatMessage) => void) | null = null
  onPeerProfile: ((id: string, profile: PlayerProfile) => void) | null = null
  /**
   * The peer's live audio tracks, oldest first; empty once they are gone. More
   * than one is the same voice over several links, of which some can be silent.
   */
  onRemoteAudio: ((id: string, tracks: MediaStreamTrack[]) => void) | null = null
  /** What only the playing side knows: whether our microphone has a voice on it, and whether a peer's voice comes through. */
  voice: { speaking: () => boolean; hears: (id: string) => boolean } | null = null
  /**
   * A peer applied a shared world environment and/or skybox (or reset either
   * with null) — both ride the one MSG_WORLD frame (see its doc), so both
   * are always reported together even when only one changed.
   */
  onWorldChange: ((fromId: string, env: WorldEnvironment | null, skybox: Skybox | null) => void) | null = null
  /** A peer's owned set of placed objects changed (full replace for that owner). */
  onObjectsChange: ((fromId: string, objects: PlacedObject[]) => void) | null = null
  /** A peer changed who may edit the room's world (advisory — see setWorldPolicy). */
  onWorldPolicyChange: ((fromId: string, policy: WorldEditPolicy) => void) | null = null
  /** A peer's scripts produced one-shot effects this frame (say/sound/window/etc — see sendScriptEffects). */
  onScriptEffects: ((fromId: string, effects: ScriptEffect[]) => void) | null = null
  /** A peer reported one-shot script inputs against objects we own (see sendScriptInputs). */
  onScriptInputs: ((fromId: string, inputs: ScriptInput[]) => void) | null = null
  /**
   * A peer's owned objects moved (script-driven, e.g. 'rotate'/'bob' —
   * see sendObjectStates). Transform-only and NOT tracked as room state,
   * unlike onObjectsChange — a newcomer gets the authoritative transform
   * from MSG_OBJECTS's replay and then simply starts receiving this too.
   */
  onObjectStates: ((fromId: string, states: ObjectState[]) => void) | null = null
  /** A completed owner-synthesized NPC clip is ready in the shared content store. */
  onNpcSpeech: ((fromId: string, speech: NpcSpeechMessage) => void) | null = null
  /** Our mic died on its own (unplugged, permission revoked); micState is already 'error'. */
  onMicEnded: (() => void) | null = null
  /** A peer's immersive head/hand pose (or its end marker) — see MSG_POSE. Live-only: not replayed to newcomers. */
  onRemotePose: ((fromId: string, pose: XrPose) => void) | null = null

  private readonly node: MistNode
  private profile: PlayerProfile
  private closed = false
  /** ROOM_PREFIX-namespaced room id — set in attach(), used to unjoin only our room in leave(). */
  private fullRoomId: string | null = null
  /** Unsubscribes us from the shared event dispatcher (see mistNode.ts's subscribeRoomEvents). */
  private unsubscribeEvents: (() => void) | null = null
  private readonly peers = new Map<string, PeerEntry>()
  /**
   * Every live audio track per sender, oldest first. One person can send us the
   * same voice twice: the node links to them in our room and, separately, in the
   * discovery lobby, and a microphone goes out on every link. See syncAudio.
   */
  private readonly audioTracks = new Map<string, MediaStreamTrack[]>()
  /** What onRemoteAudio was last given, per peer. */
  private readonly playing = new Map<string, MediaStreamTrack[]>()
  /** Last state we broadcast — replayed to peers that send MSG_STATE_REQ. */
  private lastState: PlayerState | null = null
  /** Shared world environment we last applied — replayed to newcomers. */
  private lastWorld: WorldEnvironment | null = null
  /** Shared skybox we last applied — replayed to newcomers. Independent of lastWorld; see MSG_WORLD's doc. */
  private lastSkybox: Skybox | null = null
  /** Objects WE placed (our owned set) — rebroadcast on change, replayed to newcomers. */
  private ownedObjects: PlacedObject[] = []
  /** Room-wide edit policy as we last knew it — replayed to newcomers unless default. */
  private worldPolicy: WorldEditPolicy = 'owner'
  /** 500 ms presence loop: discovers neighbors, re-greets, reaps silent peers. */
  private presenceTimer: ReturnType<typeof setInterval> | null = null
  /** Rate limit for hello re-sends, per peer. */
  private readonly lastGreetAt = new Map<string, number>()
  private lastPositionSentAt = 0

  private unsubscribeLobby: (() => void) | null = null
  /** People who dropped out of the room and are not known to be back, and since when. See micAudience. */
  private readonly leftAt = new Map<string, number>()
  /** Who the engine was last told may receive our microphone. */
  private sentAudience = ''
  private lastSpeakingAt = 0
  /** Per speaker: how often they said they were speaking since we last heard them. */
  private readonly unheard = new Map<string, number>()
  /** People who did not hear us, and when our voice is withheld to send it afresh. */
  private readonly resends = new Map<string, { from: number; tries: number }>()
  private micStream: MediaStream | null = null
  private micTrack: MediaStreamTrack | null = null
  private micStateValue: MicState = 'off'
  /** Serializes setMicEnabled() calls so a rapid on/off can't race getUserMedia. */
  private micOp: Promise<void> = Promise.resolve()
  /** Newest setMicEnabled() call; a queued "on" that is no longer it is skipped. */
  private micSeq = 0
  /** Stops waiting for a getUserMedia() the browser has not answered yet; null when none is open. */
  private abandonCapture: (() => void) | null = null

  private constructor(node: MistNode, profile: PlayerProfile) {
    this.node = node
    this.profile = profile
  }

  /**
   * Joins `roomId` (validated, then namespaced as `tc-vrsns2/<roomId>`) on the
   * page's shared MistNode and takes ownership of its event slots.
   */
  static async join(roomId: string, profile: PlayerProfile): Promise<RoomSession> {
    if (!ROOM_ID_RE.test(roomId)) {
      throw new Error(`invalid room id: must match ${ROOM_ID_RE}`)
    }
    const node = await ensureMistNode()
    const session = new RoomSession(node, profile)
    session.attach(roomId)
    return session
  }

  /** This participant's node id — the fromId peers see on our messages. */
  get selfId(): string {
    return currentNodeId()
  }

  /** Our own capture, so the UI can show "you are speaking". Null until the mic was first enabled. */
  get micMediaStream(): MediaStream | null {
    return this.micStream
  }

  get micState(): MicState {
    return this.micStateValue
  }

  /** Number of currently-known live peers (excluding self). */
  get peerCount(): number {
    return this.peers.size
  }

  /** Last known profile of a peer, if it has said hello. */
  peerProfile(id: string): PlayerProfile | null {
    return this.peers.get(id)?.profile ?? null
  }

  /** Transport stats snapshot (debug/E2E diagnostics). Never throws. */
  nodeStats(): unknown {
    try {
      return this.node.getStats()
    } catch (err) {
      return { error: String(err) }
    }
  }

  private attach(roomId: string): void {
    const fullRoomId = ROOM_PREFIX + roomId
    this.fullRoomId = fullRoomId
    this.unsubscribeEvents = subscribeRoomEvents(fullRoomId, (eventType, fromId, payload) => {
      if (this.closed) return
      this.handleEvent(eventType, fromId, payload)
    })
    this.unsubscribeLobby = subscribeRoomEvents(DISCOVERY_ROOM_ID, (eventType, fromId, payload) => {
      if (this.closed) return
      if (eventType === EVENT_ROOM_JOINED) this.publishMicAgain()
      if (eventType !== EVENT_RAW || !this.peers.has(fromId)) return
      const bytes = toBytes(payload)
      if (bytes && decode(bytes)?.kind === MSG_LEAVE) this.dropPeer(fromId)
    })
    this.node.onMediaEvent((eventType, payload) => {
      if (this.closed) return
      this.handleMediaEvent(eventType, payload)
    })
    // Widen the AOI before joining — the default (10) culls peers early.
    try {
      this.node.setConfig({ aoiRange: AOI_RANGE, connectionMode: CONNECTION_MODE })
    } catch (err) {
      console.debug('[net] setConfig failed', err)
    }
    this.node.joinRoom(fullRoomId)
    this.presenceTimer = setInterval(() => this.syncPresence(), PRESENCE_INTERVAL_MS)
  }

  // --- outbound ------------------------------------------------------------

  /** Broadcasts a presenting player's head/hand pose (unreliable, ~15-20 Hz; `active:false` is the end marker). */
  sendPose(pose: XrPose): void {
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_POSE, pose }), DELIVERY_UNRELIABLE)
  }

  /**
   * Broadcasts a state snapshot (unreliable). Called continuously at ~10 Hz —
   * the steady stream recovers unreliable-delivery drops and doubles as the
   * peers' liveness signal. Also feeds mistlib's AOI overlay at ~1 Hz.
   */
  sendState(s: PlayerState): void {
    if (this.closed) return
    this.lastState = s
    this.broadcast(encode({ kind: MSG_STATE, state: s }), DELIVERY_UNRELIABLE)
    const now = Date.now()
    if (now - this.lastPositionSentAt >= POSITION_SYNC_INTERVAL_MS) {
      this.lastPositionSentAt = now
      try {
        // Room-scoped for the same reason send() is: the wrapper dispatches on
        // the roomId argument (`mist_update_position_in_room` with it,
        // node-wide `mist_update_position` without), and this is the AOI
        // overlay — the thing that decides which peers we hold links to at
        // all. Unscoped, our avatar's position was published into EVERY room
        // on the node once a second, so peers in the discovery lobby and the
        // AI Network room were placed relative to us on the same map our
        // players are, inside an aoiRange widened to 64 for the game. They
        // then read as spatially near, and the overlay maintained links and
        // routed through them. Scoping this keeps the overlay's idea of "who
        // is near me" to the room the position actually means something in.
        //
        // mistlib never links to somebody who reports the same point as we do,
        // and everybody arrives at the same one, hence the small offset.
        const [dx, dz] = overlayOffset(this.selfId)
        this.node.updatePosition(s.x + dx, s.y, s.z + dz, this.fullRoomId ?? undefined)
      } catch (err) {
        console.debug('[net] updatePosition failed', err)
      }
    }
  }

  /**
   * Broadcasts a chat line (reliable). Returns the local ChatMessage for
   * immediate echo, or null if the text is empty after sanitization.
   */
  sendChat(text: string): ChatMessage | null {
    if (this.closed) return null
    const clean = text.trim().slice(0, TEXT_MAX_LEN)
    if (!clean) return null
    this.broadcast(encode({ kind: MSG_CHAT, text: clean }), DELIVERY_RELIABLE)
    const { name, color, avatarCid } = sanitizeProfile(this.profile)
    return {
      fromId: this.selfId,
      name,
      color,
      ...(avatarCid ? { avatarCid } : {}),
      text: clean,
      at: Date.now(),
    }
  }

  /** Rebroadcasts our profile (e.g. after publishing an avatar CID). */
  updateProfile(profile: PlayerProfile): void {
    this.profile = profile
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_PROFILE, profile: this.profile }), DELIVERY_RELIABLE)
  }

  /**
   * Applies a shared world environment for the whole room (last-writer-wins),
   * or resets to the default with null. Broadcast reliably and replayed to
   * newcomers so a late joiner sees the current world. Carries the
   * last-known skybox alongside it (both ride one MSG_WORLD frame — see its
   * doc), so calling this never clobbers a skybox set via setSkybox below.
   */
  setWorld(env: WorldEnvironment | null): void {
    this.lastWorld = env
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_WORLD, env, skybox: this.lastSkybox }), DELIVERY_RELIABLE)
  }

  /**
   * Applies a shared skybox for the whole room (last-writer-wins), or clears
   * it with null — same broadcast/replay contract as setWorld, and the
   * mirror image of it: carries the last-known env alongside so this never
   * clobbers an environment set via setWorld. Independent of it: a skybox may
   * be set with no environment (the default grid) or vice versa.
   */
  setSkybox(skybox: Skybox | null): void {
    this.lastSkybox = skybox
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_WORLD, env: this.lastWorld, skybox }), DELIVERY_RELIABLE)
  }

  /**
   * Publishes OUR set of placed objects (full replace for our owner id).
   * Peers key placed objects by owner, so this is how we add/move/remove any
   * object we placed. Replayed to newcomers.
   */
  setObjects(objects: PlacedObject[]): void {
    this.ownedObjects = objects
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_OBJECTS, objects }), DELIVERY_RELIABLE)
  }

  /**
   * Broadcasts a transform-only snapshot of OUR objects that moved since the
   * last call (unreliable, ~10 Hz — see World.emitObjectStates, which is the
   * only caller and already does the "did it actually change" filtering).
   * Unlike setObjects() this is NOT kept as room state and never replayed to
   * a newcomer (see MSG_OBJ_STATE's doc in protocol.ts). Skips an empty
   * batch, same as sendScriptEffects/sendScriptInputs — nothing moved this
   * tick means nothing to send.
   */
  sendObjectStates(states: ObjectState[]): void {
    if (this.closed || states.length === 0) return
    this.broadcast(encode({ kind: MSG_OBJ_STATE, states }), DELIVERY_UNRELIABLE)
  }

  /**
   * Announces who may edit the room's world (last-writer-wins, and anyone may
   * change it). Nothing here can *enforce* it — a P2P room has no authority —
   * so the policy is an announced intent that every well-behaved client
   * applies to its own editing UI. Replayed to newcomers unless it is the
   * default, so a late joiner doesn't start editing a world the room
   * considers finished.
   */
  setWorldPolicy(policy: WorldEditPolicy): void {
    this.worldPolicy = policy
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_LOCK, policy }), DELIVERY_RELIABLE)
  }

  /**
   * Broadcasts one-shot script effects our scripts produced this frame (say,
   * sound, window, closeWindow, emit — see ScriptEffect in protocol.ts). Not
   * replayed to newcomers: MSG_EVENT is deliberately not tracked as room
   * state, unlike setWorld/setObjects/setWorldPolicy above (see MSG_EVENT's
   * doc comment in protocol.ts). Skips an empty batch — see sendScriptInputs
   * for why a caller should never pay for a frame carrying nothing.
   */
  sendScriptEffects(effects: ScriptEffect[]): void {
    if (this.closed || effects.length === 0) return
    this.broadcast(encode({ kind: MSG_EVENT, effects }), DELIVERY_RELIABLE)
  }

  /** Announces one completed, content-addressed NPC utterance room-wide. */
  sendNpcSpeech(speech: NpcSpeechMessage): void {
    if (this.closed) return
    this.broadcast(encode({ kind: MSG_NPC_SPEECH, ...speech }), DELIVERY_RELIABLE)
  }

  /**
   * Broadcasts one-shot script inputs our client detected this frame against
   * objects we do NOT own (trigger enter/exit, interact, ui — see ScriptInput
   * in ir.ts). Room-wide broadcast(), same as every other outbound method
   * here, even though a given input logically has exactly one recipient: the
   * peer that owns the named object. Two reasons this stays broadcast rather
   * than a targeted unicast to that one peer:
   *  - Targeted RELIABLE unicast is per-destination sequenced, and builds
   *    predating mistlib-dev#16's fix double-wrap the envelope, burning two
   *    sequence numbers per message — the receiver's reorder buffer then
   *    waits forever for the odd seq that was never transmitted (see
   *    unwrapEnvelope's doc in protocol.ts). Broadcast envelopes carry no
   *    e2e seq at all, sidestepping this regardless of the peer's build.
   *  - The sender has no reliable way to know which peer currently owns a
   *    given object id: ownership moves by republication (a fresh
   *    MSG_OBJECTS from a different peer claims it), and there is no
   *    ownership handshake to consult before addressing one.
   * Receivers already discard an input naming an object they don't run (see
   * ScriptRuntime.applyInput's untrusted-sender check), so broadcasting to
   * everyone is correct, not merely convenient. Never sends an empty array —
   * a frame carrying nothing is pure waste at frame rate.
   */
  sendScriptInputs(inputs: ScriptInput[]): void {
    if (this.closed || inputs.length === 0) return
    this.broadcast(encode({ kind: MSG_INPUT, inputs }), DELIVERY_RELIABLE)
  }

  /**
   * Room-wide send via mistlib's empty broadcast target. Deliberately NOT
   * per-peer unicast: builds before mistlib-dev#16's fix assign per-destination
   * sequence numbers to RELIABLE unicast envelopes, and their double-wrap bug
   * (see unwrapEnvelope) burns two seqs per message — the receiver's reorder
   * buffer then waits forever for the odd seqs that were never transmitted.
   * The npm engine is fixed, but broadcast stays: it's correct semantics
   * for room-wide messages and keeps rooms with older-build peers working.
   * Broadcast envelopes are never sequenced (seq 0 → delivered immediately)
   * while still riding the reliable channel when `delivery` says so.
   */
  private broadcast(bytes: Uint8Array, delivery: DeliveryMethod): void {
    this.send(null, bytes, delivery)
  }

  // --- mic voice -------------------------------------------------------------
  // Mirrors the predecessor's NetworkClientMedia.ts: capture once, publish the
  // track over mistlib, and afterwards only flip `track.enabled` +
  // setLocalTrackEnabled so the track stays warm (no re-permission prompt, no
  // renegotiation) — but via a fixed registerLocalTrack('mic') id instead of
  // its addLocalStream, so toggling/cleanup addresses one stable track id.

  /**
   * On first enable captures + publishes the mic; afterwards toggles it warm.
   * "Off" does not wait for a capture the browser never answers (an ignored
   * prompt, a stuck audio service): it gives that request up, so the next "on"
   * asks again instead of queueing behind it forever.
   */
  async setMicEnabled(on: boolean): Promise<void> {
    const seq = ++this.micSeq
    if (!on) this.abandonCapture?.()
    this.micOp = this.micOp.then(() => (on && seq !== this.micSeq ? undefined : this.applyMicEnabled(on)))
    return this.micOp
  }

  private async applyMicEnabled(on: boolean): Promise<void> {
    if (this.closed) return

    if (!on) {
      if (this.micTrack) {
        this.micTrack.enabled = false
        try {
          this.node.setLocalTrackEnabled(MIC_TRACK_ID, false)
        } catch (err) {
          console.debug('[net] mic disable failed', err)
        }
      }
      this.micStateValue = 'off'
      return
    }

    if (this.micTrack && this.micTrack.readyState === 'live') {
      this.micTrack.enabled = true
      try {
        this.node.setLocalTrackEnabled(MIC_TRACK_ID, true)
        this.micStateValue = 'on'
      } catch (err) {
        console.debug('[net] mic enable failed', err)
        this.micStateValue = 'error'
      }
      return
    }

    try {
      const capture = this.node.createLocalMedia({ audio: true, video: false })
      const abandoned = new Promise<null>((resolve) => {
        this.abandonCapture = () => resolve(null)
      })
      const stream = await Promise.race([capture, abandoned]).finally(() => {
        this.abandonCapture = null
      })
      if (!stream || this.closed) {
        // An answer that comes after all must not leave the mic open.
        capture.then((late) => late.getTracks().forEach((track) => track.stop()), () => {})
        return
      }
      const track = stream.getAudioTracks()[0]
      if (!track) throw new Error('getUserMedia returned no audio track')
      this.micStream = stream
      this.publishMic(track)
      this.micStateValue = 'on'
      track.addEventListener('ended', () => {
        if (this.closed || this.micStream !== stream) return
        this.stopMic()
        this.micStateValue = 'error'
        this.onMicEnded?.()
      })
    } catch (err) {
      console.debug('[net] mic capture/publish failed', err)
      this.stopMic()
      this.micStateValue = 'error'
    }
  }

  /**
   * Who may receive our microphone: the people in this room, and only while
   * they are known to be in it. A published track goes out on every link of the
   * node otherwise, and the discovery lobby links us to people in other rooms,
   * and to people who just left this one.
   */
  private micAudience(): string[] {
    const now = Date.now()
    return [...this.peers]
      .filter(([id, peer]) => !this.leftAt.has(id) && now - peer.lastSeen <= MIC_PRESENCE_MS)
      .map(([id]) => id)
      .filter((id) => {
        const from = this.resends.get(id)?.from ?? Infinity
        return now < from || now >= from + RESEND_PAUSE_MS
      })
      .sort()
  }

  /** Something only a person in the room can do: after dropping out, they get our microphone again. */
  private confirmPresent(id: string): void {
    if (Date.now() - (this.leftAt.get(id) ?? Infinity) < MIC_LEFTOVER_MS) return
    if (this.leftAt.delete(id)) this.syncMicAudience()
  }

  /** If any of this fails, the microphone must not go out: nothing is published before its audience is set. */
  private publishMic(track: MediaStreamTrack): void {
    this.micTrack = this.node.registerLocalTrack(MIC_TRACK_ID, track, { publish: false })
    const audience = this.micAudience()
    this.node.setLocalTrackAudience(MIC_TRACK_ID, audience)
    this.sentAudience = audience.join()
    this.node.publishLocalTrack(MIC_TRACK_ID)
  }

  /**
   * The engine keeps tracks per room, and a room (the lobby is one) joined after
   * the microphone was turned on does not know it. That is worse than silence
   * there: every later change of the audience fails at that room, and the other
   * one may keep sending to people who left.
   */
  private publishMicAgain(): void {
    if (!this.micTrack) return
    try {
      this.publishMic(this.micTrack)
    } catch (err) {
      console.debug('[net] mic audience failed', err)
    }
  }

  private syncMicAudience(): void {
    if (!this.micTrack) return
    const ids = this.micAudience()
    if (ids.join() === this.sentAudience) return
    try {
      this.node.setLocalTrackAudience(MIC_TRACK_ID, ids)
      this.sentAudience = ids.join()
    } catch {
      this.publishMicAgain()
    }
  }

  /**
   * A link can end up bringing our packets to somebody without any sound: when
   * both sides change it at once, the engine may apply the older of two offers
   * last, and what is sent no longer matches what the receiver expects. Neither
   * side's connection shows it. So a speaker says so, whoever hears nothing
   * answers, and the speaker sends them the voice afresh.
   */
  private checkVoices(now: number): void {
    if (this.micStateValue !== 'on' || now - this.lastSpeakingAt < SPEAKING_INTERVAL_MS || !this.voice?.speaking()) return
    this.lastSpeakingAt = now
    this.broadcast(encode({ kind: MSG_SPEAKING }), DELIVERY_UNRELIABLE)
  }

  private handleSpeaking(id: string): void {
    if (!this.voice || this.voice.hears(id)) {
      this.unheard.delete(id)
      return
    }
    const times = (this.unheard.get(id) ?? 0) + 1
    this.unheard.set(id, times % UNHEARD_MAX)
    if (times === UNHEARD_MAX) this.send(id, encode({ kind: MSG_UNHEARD }), DELIVERY_UNRELIABLE)
  }

  private resendVoice(id: string): void {
    const now = Date.now(), last = this.resends.get(id)
    if (!this.micTrack || (last && now - last.from < RESEND_MIN_INTERVAL_MS * last.tries)) return
    this.resends.set(id, { from: now + (this.selfId < id ? 0 : RESEND_YIELD_MS), tries: Math.min(4, (last?.tries ?? 0) + 1) })
    this.syncMicAudience()
  }

  private stopMic(): void {
    if (this.micTrack) {
      try {
        this.node.unpublishLocalTrack(MIC_TRACK_ID)
        this.node.removeLocalTrack(MIC_TRACK_ID)
      } catch (err) {
        console.debug('[net] mic unpublish failed', err)
      }
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop()
    }
    this.micTrack?.stop()
    this.micStream = null
    this.micTrack = null
  }

  // --- teardown --------------------------------------------------------------

  /**
   * Leaves this room only. The wrapper's leaveAllRooms() decommissions the
   * whole page node; leaveRoom(fullRoomId) calls mist_leave_room(roomId) and
   * leaves the node and any other joined room untouched.
   */
  leave(): void {
    if (this.closed) return
    this.closed = true
    if (this.presenceTimer !== null) {
      clearInterval(this.presenceTimer)
      this.presenceTimer = null
    }
    this.stopMic()
    this.micStateValue = 'off'
    this.sayLeaving()
    // Detach our slots before tearing the room down, in case the wasm side
    // still flushes events during/after leaveRoom().
    this.unsubscribeEvents?.()
    this.unsubscribeEvents = null
    this.unsubscribeLobby?.()
    this.unsubscribeLobby = null
    this.node.onMediaEvent(() => {})
    try {
      if (this.fullRoomId) this.node.leaveRoom(this.fullRoomId)
    } catch (err) {
      console.debug('[net] leaveRoom failed', err)
    }
    this.fullRoomId = null
    this.peers.clear()
    this.audioTracks.clear()
    this.playing.clear()
    this.leftAt.clear()
    this.lastGreetAt.clear()
    this.lastWorld = null
    this.lastSkybox = null
    this.ownedObjects = []
    this.worldPolicy = 'owner'
    this.onPeerJoined = null
    this.onPeerLeft = null
    this.onRemoteState = null
    this.onChat = null
    this.onPeerProfile = null
    this.onRemoteAudio = null
    this.voice = null
    this.onWorldChange = null
    this.onObjectsChange = null
    this.onWorldPolicyChange = null
    this.onScriptEffects = null
    this.onScriptInputs = null
    this.onObjectStates = null
    this.onNpcSpeech = null
    this.onRemotePose = null
    this.onMicEnded = null
  }

  /**
   * Leaving closes our links in the room, but not those in the lobby, and the
   * others' voices would keep coming in there until they notice we are gone.
   * Unreliable for the same reason as greetPeer(); if it gets lost, they stop
   * after MIC_PRESENCE_MS.
   */
  private sayLeaving(): void {
    for (const id of this.peers.keys()) {
      try {
        this.node.sendMessage(id, encode({ kind: MSG_LEAVE }), DELIVERY_UNRELIABLE, DISCOVERY_ROOM_ID)
      } catch (err) {
        console.debug('[net] could not say we are leaving', err)
        return
      }
    }
  }

  // --- inbound ---------------------------------------------------------------

  private handleEvent(eventType: number, fromId: string, payload: unknown): void {
    if (vrsnsDebug) vrsnsDebug.events[eventType] = (vrsnsDebug.events[eventType] ?? 0) + 1
    // Neighbor lists arrive without a fromId — handle them before the guard.
    if (eventType === EVENT_NEIGHBORS) {
      for (const id of decodeNeighborIds(payload)) this.discoverPeer(id)
      return
    }
    if (eventType === EVENT_ROOM_JOINED) this.publishMicAgain()
    if (!fromId || fromId === this.selfId) return
    if (eventType === EVENT_RAW) {
      const bytes = toBytes(payload)
      if (!bytes) {
        console.debug(
          '[net] EVENT_RAW payload not convertible to bytes:',
          Object.prototype.toString.call(payload),
        )
        return
      }
      let senderId = fromId
      let msg = decode(bytes)
      // The npm mistlib engine delivers our frame directly, but peers on builds
      // predating mistlib-dev#16's fix double-wrap payloads and the engine
      // only unwraps the outer layer — peel any remaining envelopes until our
      // frame appears (see unwrapEnvelope in protocol.ts). Bounded: garbage
      // stops matching the envelope layout immediately.
      let inner = bytes
      for (let depth = 0; msg === null && depth < 3; depth += 1) {
        const env = unwrapEnvelope(inner)
        if (!env) break
        if (env.fromId) senderId = env.fromId
        inner = env.payload
        msg = decode(inner)
      }
      if (!msg) {
        console.debug(
          '[net] dropped malformed frame from',
          fromId,
          'len=' + bytes.length,
          'head=[' + Array.from(bytes.subarray(0, 24)).join(',') + ']',
        )
        return
      }
      if (senderId === this.selfId) return // relayed echo of our own frame
      this.handleMessage(senderId, msg)
    } else if (
      eventType === EVENT_PEER_CONNECTED ||
      eventType === EVENT_OVERLAY ||
      eventType === EVENT_AOI_ENTERED
    ) {
      // Any topology hint counts as discovery (ported from tc-vrsns, which
      // treats OVERLAY/AOI_ENTERED/NEIGHBORS as peer-join paths — waiting
      // for PEER_CONNECTED alone misses peers on some overlay routes).
      if (eventType === EVENT_PEER_CONNECTED) this.leftAt.delete(fromId)
      this.discoverPeer(fromId)
    } else if (eventType === EVENT_PEER_DISCONNECTED) {
      this.dropPeer(fromId)
    }
    // EVENT_AOI_LEFT is intentionally ignored: syncPresence() reaps peers
    // that actually went away; ones merely out of AOI stay visible.
  }

  private handleMessage(fromId: string, msg: NonNullable<ReturnType<typeof decode>>): void {
    switch (msg.kind) {
      case MSG_STATE: {
        this.touchPeer(fromId)
        this.onRemoteState?.(fromId, msg.state)
        break
      }
      case MSG_CHAT: {
        const entry = this.touchPeer(fromId)
        this.onChat?.({
          fromId,
          name: entry.profile?.name ?? FALLBACK_NAME,
          color: entry.profile?.color ?? FALLBACK_COLOR,
          ...(entry.profile?.avatarCid ? { avatarCid: entry.profile.avatarCid } : {}),
          text: msg.text,
          at: Date.now(),
        })
        break
      }
      case MSG_PROFILE: {
        const entry = this.touchPeer(fromId)
        entry.profile = msg.profile
        this.onPeerProfile?.(fromId, msg.profile)
        break
      }
      case MSG_WORLD: {
        this.touchPeer(fromId)
        this.onWorldChange?.(fromId, msg.env, msg.skybox)
        break
      }
      case MSG_OBJECTS: {
        this.touchPeer(fromId)
        this.onObjectsChange?.(fromId, msg.objects)
        break
      }
      case MSG_LOCK: {
        this.touchPeer(fromId)
        this.worldPolicy = msg.policy
        this.onWorldPolicyChange?.(fromId, msg.policy)
        break
      }
      case MSG_EVENT: {
        this.touchPeer(fromId)
        this.onScriptEffects?.(fromId, msg.effects)
        break
      }
      case MSG_INPUT: {
        this.touchPeer(fromId)
        this.onScriptInputs?.(fromId, msg.inputs)
        break
      }
      case MSG_OBJ_STATE: {
        this.touchPeer(fromId)
        this.onObjectStates?.(fromId, msg.states)
        break
      }
      case MSG_NPC_SPEECH: {
        this.touchPeer(fromId)
        this.onNpcSpeech?.(fromId, {
          objectId: msg.objectId,
          text: msg.text,
          utteranceId: msg.utteranceId,
          cid: msg.cid,
          mime: msg.mime,
        })
        break
      }
      case MSG_POSE: {
        this.touchPeer(fromId)
        this.onRemotePose?.(fromId, msg.pose)
        break
      }
      case MSG_SPEAKING: {
        this.touchPeer(fromId)
        this.handleSpeaking(fromId)
        break
      }
      case MSG_UNHEARD: {
        this.touchPeer(fromId)
        this.resendVoice(fromId)
        break
      }
      case MSG_STATE_REQ: {
        this.touchPeer(fromId)
        // A newcomer wants an immediate snapshot; also (re)send our profile in
        // case our hello raced their join. Unreliable for the same reason as
        // greetPeer() — the requester re-asks until our profile lands.
        if (this.lastState) {
          this.send(fromId, encode({ kind: MSG_STATE, state: this.lastState }), DELIVERY_UNRELIABLE)
        }
        this.send(fromId, encode({ kind: MSG_PROFILE, profile: this.profile }), DELIVERY_UNRELIABLE)
        // Also catch the newcomer up on the shared world/skybox we've applied
        // and any objects we own, so they don't see an empty world until we
        // next change something. Reliable: unlike state/profile these aren't
        // re-requested. One frame covers both — see MSG_WORLD's doc.
        if (this.lastWorld || this.lastSkybox) {
          this.send(
            fromId,
            encode({ kind: MSG_WORLD, env: this.lastWorld, skybox: this.lastSkybox }),
            DELIVERY_RELIABLE,
          )
        }
        if (this.ownedObjects.length > 0) {
          this.send(fromId, encode({ kind: MSG_OBJECTS, objects: this.ownedObjects }), DELIVERY_RELIABLE)
        }
        // Only a non-default policy is worth replaying: 'owner' is what a
        // newcomer already starts in, so replaying it would just race another
        // peer's genuine setting for no benefit.
        if (this.worldPolicy !== 'owner') {
          this.send(fromId, encode({ kind: MSG_LOCK, policy: this.worldPolicy }), DELIVERY_RELIABLE)
        }
        break
      }
    }
    this.confirmPresent(fromId)
  }

  private handleMediaEvent(eventType: number, payload: MediaEventPayload): void {
    if (!payload || payload.kind !== 'audio' || !payload.fromId) return
    if (payload.fromId === this.selfId) return
    const tracks = this.audioTracks.get(payload.fromId) ?? []
    if (eventType === MEDIA_EVENT_TRACK_ADDED) {
      this.audioTracks.set(payload.fromId, [
        // Not payload.stream: a renegotiation can take the track out of it again.
        ...tracks.filter((t) => t !== payload.track),
        payload.track,
      ])
    } else if (eventType === MEDIA_EVENT_TRACK_REMOVED && payload.track) {
      // mistlib before 0.8.0-beta.7 does not say which track ended; syncAudio sees it by its state.
      this.audioTracks.set(payload.fromId, tracks.filter((t) => t !== payload.track))
    }
    this.syncAudio(payload.fromId)
  }

  /**
   * Hands over the live tracks of a person in the room. A link that closes takes
   * only its own track with it, and nobody outside the room is played, even
   * though the lobby links us to them. Also polled by syncPresence, because
   * closing a connection ends its tracks without any event. Which track to play
   * is up to the receiver: a link can carry packets and still give silence, and
   * Chromium's track.muted does not tell.
   */
  private syncAudio(id: string): void {
    const live = (this.audioTracks.get(id) ?? []).filter((t) => t.readyState !== 'ended')
    if (live.length > 0) this.audioTracks.set(id, live)
    else this.audioTracks.delete(id)
    const next = this.peers.has(id) ? live : []
    const last = this.playing.get(id) ?? []
    if (next.length === last.length && next.every((t, i) => t === last[i])) return
    if (next.length > 0) this.playing.set(id, next)
    else this.playing.delete(id)
    this.onRemoteAudio?.(id, next)
  }

  // --- peer bookkeeping --------------------------------------------------

  /**
   * Registers a peer seen through any topology hint (neighbors list, overlay,
   * AOI, peer-connected) and sends it our hello until it answers with a
   * profile. Known-and-greeted peers are a no-op.
   */
  private discoverPeer(id: string): void {
    if (!id || id === this.selfId || this.closed) return
    if (!this.peers.has(id)) this.touchPeer(id)
    this.greetPeer(id)
  }

  /**
   * Hello handshake: our profile + a state request + our current state,
   * re-sent at most every GREET_MIN_INTERVAL_MS until the peer's profile
   * arrives. Both sides do this, so whoever joins later still gets the
   * earlier player's identity and position.
   *
   * Deliberately DELIVERY_UNRELIABLE: targeted RELIABLE messages are
   * sequenced, and the double-wrap in builds predating mistlib-dev#16's fix
   * makes them jam in the receiver's reorder buffer (see broadcast()).
   * Unreliable unicast carries no seq and works on every build; the
   * retry-until-profile loop absorbs any packet loss.
   */
  private greetPeer(id: string): void {
    const entry = this.peers.get(id)
    if (!entry || entry.profile) return
    const now = Date.now()
    if (now - (this.lastGreetAt.get(id) ?? 0) < GREET_MIN_INTERVAL_MS) return
    this.lastGreetAt.set(id, now)
    this.send(id, encode({ kind: MSG_PROFILE, profile: this.profile }), DELIVERY_UNRELIABLE)
    this.send(id, encode({ kind: MSG_STATE_REQ }), DELIVERY_UNRELIABLE)
    if (this.lastState) {
      this.send(id, encode({ kind: MSG_STATE, state: this.lastState }), DELIVERY_UNRELIABLE)
    }
  }

  /**
   * Presence loop body (every 500 ms, ported from tc-vrsns): polls
   * getNeighbors() for peers whose discovery events we missed, refreshes
   * liveness for those still in the topology, reaps peers that are both
   * missing from it and silent past PEER_TIMEOUT_MS, and keeps re-greeting
   * peers whose profile hasn't arrived (lost hello race).
   *
   * The poll MUST be scoped to our room. The page runs one MistNode shared by
   * every room it is in (lib/mistNode.ts), and a bare getNeighbors() asks the
   * NODE, not the room — `mist_get_neighbors()` versus
   * `mist_get_neighbors_in_room(roomId)` in the @tik-choco/mistlib-web wrapper. Unscoped, it
   * also returns everyone in the always-on discovery lobby and everyone in the
   * AI Network room, which since the LLM integration includes peers that are
   * not players at all (other tc-* tabs on this origin, a `mistl ai provide`
   * daemon). Each of those would be greeted as a player, counted in "N
   * online", and never reaped — they stay in the node's neighbour list
   * forever, so lastSeen keeps refreshing and the PEER_TIMEOUT_MS reap can
   * never fire.
   */
  private syncPresence(): void {
    if (this.closed) return
    // null = the topology could not be read this round, which is NOT the same
    // as "the room is empty". The room-scoped query throws ("Room not joined")
    // between joinRoom() being called and the join actually taking effect, and
    // feeding that in as an empty list would tell the reaper below that
    // everyone left. Skip both passes instead and try again in 500 ms.
    let neighborIds: Set<string> | null = null
    if (this.fullRoomId) {
      try {
        neighborIds = normalizePeerIds(this.node.getNeighbors(this.fullRoomId), this.selfId)
      } catch {
        neighborIds = null
      }
    }

    const now = Date.now()
    if (neighborIds) {
      for (const id of neighborIds) {
        const entry = this.peers.get(id)
        if (entry) entry.lastSeen = now
        else this.discoverPeer(id)
        this.confirmPresent(id)
      }

      for (const [id, entry] of [...this.peers]) {
        if (!neighborIds.has(id) && now - entry.lastSeen > PEER_TIMEOUT_MS) {
          this.dropPeer(id)
        }
      }
    }

    // Deliberately does NOT touch lastSeen: a hinted-but-unresponsive peer
    // must still be able to time out above.
    for (const [id, entry] of this.peers) {
      if (!entry.profile) this.greetPeer(id)
    }
    for (const id of [...this.audioTracks.keys()]) this.syncAudio(id)
    this.syncMicAudience()
    this.checkVoices(now)
  }

  /** Marks a peer alive, announcing it via onPeerJoined the first time. */
  private touchPeer(id: string): PeerEntry {
    let entry = this.peers.get(id)
    if (!entry) {
      entry = { profile: null, lastSeen: Date.now() }
      this.peers.set(id, entry)
      this.syncMicAudience()
      this.onPeerJoined?.(id)
    } else {
      entry.lastSeen = Date.now()
    }
    return entry
  }

  private dropPeer(id: string): void {
    this.lastGreetAt.delete(id)
    const known = this.peers.delete(id)
    if (known) this.leftAt.set(id, Date.now())
    this.unheard.delete(id)
    this.resends.delete(id)
    this.syncMicAudience()
    this.syncAudio(id)
    if (known) this.onPeerLeft?.(id)
  }

  /**
   * Every outbound frame, room-scoped. The roomId argument is NOT optional in
   * practice — it is the same trap syncPresence() documents, on the sending
   * side. The page runs ONE MistNode shared by every room it is in, and the
   * @tik-choco/mistlib-web dispatches on this argument: with it,
   * `mist_send_message_in_room(roomId, …)`; without it,
   * `mist_send_message(…)`, which is NODE-wide. Unscoped, a broadcast (an
   * empty target) therefore went to every peer on the node — our room, plus
   * the always-on discovery lobby, plus the AI Network room, which since the
   * LLM integration means every other tc-* tab and every `mistl ai provide`
   * daemon the user is running.
   *
   * That made the cost of playing scale with the size of an unrelated room:
   * MSG_STATE and MSG_OBJ_STATE go out at ~10 Hz each, and MSG_EVENT /
   * MSG_INPUT / MSG_OBJECTS are RELIABLE (acked, retransmitted, and up to
   * SCRIPT_LIMITS.maxGraphBytes per object), so each extra node peer was a
   * full extra copy of the entire game stream — to a peer that cannot even
   * parse it (our frames are a 1-byte kind 0x01-0x0b, mistai's are JSON) and
   * discards every byte. DiscoverySession and lib/mistaiNode.ts both already
   * scope their sends; this was the one sender that did not.
   *
   * Sends before attach() (or after leave()) are dropped rather than falling
   * back to the node-wide call: with no room there is no correct destination,
   * and the unscoped call is precisely the thing being avoided.
   *
   * The room-scoped call also THROWS "Room not joined" in the window between
   * joinRoom() and the join actually taking effect — the same transient
   * syncPresence() guards against, and one the node-wide call never produced
   * because it needed no room. It is not a failure: every stream through here
   * is self-healing by design (state re-sends at ~10 Hz, greetPeer re-sends
   * until a profile answers, and the world/objects/policy a newcomer missed
   * are replayed on MSG_STATE_REQ), so the frames dropped in that window are
   * all resent moments later. Counting them as send errors would make a
   * normal join look like a fault and bury a real one.
   */
  /**
   * Who the node is connected to, split by scope: peers in OUR room versus
   * every peer the shared node holds a link to (ours + the discovery lobby +
   * the AI Network room). `strangers` is the difference — connections that
   * are not players here.
   *
   * Diagnostics only, and worth having because a congestion warning names a
   * peer id and nothing else: whether that id is a second player or a daemon
   * on an unrelated room changes the diagnosis completely, and there is
   * otherwise no way to tell from the outside.
   */
  neighborScopes(): { room: string[]; node: string[]; strangers: string[] } {
    const read = (roomId?: string): string[] => {
      try {
        return [...normalizePeerIds(this.node.getNeighbors(roomId), this.selfId)]
      } catch {
        return []
      }
    }
    const room = this.fullRoomId ? read(this.fullRoomId) : []
    const node = read()
    const inRoom = new Set(room)
    return { room, node, strangers: node.filter((id) => !inRoom.has(id)) }
  }

  private send(toId: string | null, bytes: Uint8Array, delivery: DeliveryMethod): void {
    const roomId = this.fullRoomId
    if (!roomId) return
    try {
      this.node.sendMessage(toId, bytes, delivery, roomId)
      if (vrsnsDebug) {
        const kind = bytes[0]
        vrsnsDebug.sentBytes[kind] = (vrsnsDebug.sentBytes[kind] ?? 0) + bytes.byteLength
        vrsnsDebug.sentCount[kind] = (vrsnsDebug.sentCount[kind] ?? 0) + 1
      }
    } catch (err) {
      if (isRoomNotJoined(err)) return
      if (vrsnsDebug) vrsnsDebug.sendErrors += 1
      console.debug('[net] sendMessage failed', err)
    }
  }
}

/** A fixed offset of up to half a metre each way, different for every id. */
function overlayOffset(id: string): [number, number] {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193)
  return [(h & 0xffff) / 0xffff - 0.5, (h >>> 16) / 0xffff - 0.5]
}

/**
 * True for mistlib's "Room not joined" throw — the transient every
 * room-scoped call raises between joinRoom() and the join taking effect.
 * Matched on the message because that is all the wasm boundary gives us: it
 * throws a plain string/Error with no code to switch on. Deliberately narrow,
 * so anything else still surfaces as a real error.
 */
function isRoomNotJoined(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return message.includes('Room not joined')
}

/**
 * Extracts a peer id from a neighbor descriptor. mistlib reports neighbors
 * as plain id strings or objects carrying `id`/`nodeId` (shape has varied
 * across builds — tc-vrsns guards for both, so we do too).
 */
function peerIdOf(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object') {
    const maybe =
      (entry as { id?: unknown }).id ?? (entry as { nodeId?: unknown }).nodeId
    if (typeof maybe === 'string') return maybe
  }
  return null
}

/** Ids from a getNeighbors() result (already-parsed array), minus self. */
function normalizePeerIds(entries: unknown, selfId: string): Set<string> {
  const ids = new Set<string>()
  if (!Array.isArray(entries)) return ids
  for (const entry of entries) {
    const id = peerIdOf(entry)
    if (id && id !== selfId) ids.add(id)
  }
  return ids
}

/**
 * Ids from an EVENT_NEIGHBORS payload: a UTF-8 JSON array of neighbor
 * descriptors (bytes), though an already-parsed array is tolerated. Returns
 * [] for anything malformed — the payload crosses the wasm boundary.
 */
function decodeNeighborIds(payload: unknown): string[] {
  let parsed: unknown = payload
  const bytes = toBytes(payload)
  if (bytes) {
    try {
      parsed = JSON.parse(textDecoder.decode(bytes))
    } catch {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []
  const ids: string[] = []
  for (const entry of parsed) {
    const id = peerIdOf(entry)
    if (id) ids.push(id)
  }
  return ids
}
