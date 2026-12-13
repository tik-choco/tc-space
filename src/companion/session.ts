import {
  CompanionError, MAX_COMPANION_INPUT,
  type CompanionChange, type CompanionClient, type CompanionErrorCode, type CompanionState,
} from './client'
import type { SpotId } from '../realspace/room'

export type CompanionStatus = 'disconnected' | 'connecting' | 'online' | 'offline' | 'unauthorized'
export type CompanionSnapshot = {
  status: CompanionStatus
  state: CompanionState | null
  stale: boolean
  busy: boolean
  error: CompanionErrorCode | null
}

export const disconnectedCompanion: CompanionSnapshot = {
  status: 'disconnected', state: null, stale: false, busy: false, error: null,
}

export type CompanionActionResult =
  | { ok: true }
  | { ok: false, code: CompanionErrorCode, holder?: string }
  | null

type SessionOptions = {
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
  uuid?: () => string
}

export function canPrepareErrand({ errand, envelope }: CompanionState): boolean {
  return !errand || errand.state === 'draft' || errand.state === 'failed' || !!envelope?.opened
}

export function hasActiveTurn(state: CompanionState): boolean {
  return state.conversation.some(({ state }) => state === 'waiting' || state === 'working')
}

export function validCompanionInput(text: string): boolean {
  return !!text.trim() && text.length <= MAX_COMPANION_INPUT
}

function newUuid(): string {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function connectionFailure(code: CompanionErrorCode): boolean {
  return code === 'network' || code === 'invalid_state' || code === 'server_error'
}

export function createCompanionSession(client: CompanionClient, options: SessionOptions = {}) {
  const schedule = options.setTimeout ?? globalThis.setTimeout.bind(globalThis)
  const unschedule = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis)
  const uuid = options.uuid ?? newUuid
  const listeners = new Set<(snapshot: CompanionSnapshot) => void>()
  let snapshot = disconnectedCompanion
  let lifetime: AbortController | null = null
  let companionId: string | undefined
  let nextRequest = 0
  let displayedRequest = 0
  let healthRequest = 0
  let pendingSay: { text: string, id: string } | null = null
  let releasePending: Promise<void> | undefined

  function publish(changes: Partial<CompanionSnapshot>) {
    snapshot = { ...snapshot, ...changes }
    for (const listener of listeners) listener(snapshot)
  }

  async function request(signal: AbortSignal, fetchState: () => Promise<CompanionState>, polling = false) {
    const sequence = ++nextRequest
    if (signal.aborted) throw new CompanionError('network')
    let state: CompanionState | undefined
    let failure: CompanionError | undefined
    try {
      state = await fetchState()
    } catch (error) {
      failure = error instanceof CompanionError ? error : new CompanionError('network')
      state = failure.state
    }
    if (signal.aborted) throw new CompanionError('network')
    if (failure?.code === 'unauthorized') {
      lifetime?.abort()
      lifetime = null
      pendingSay = null
      publish({ status: 'unauthorized', stale: !!snapshot.state, busy: false, error: 'unauthorized' })
      throw failure
    }
    if (state && companionId !== undefined && state.companion.id !== companionId) {
      state = undefined
      failure = new CompanionError('invalid_state')
    }

    const changes: Partial<CompanionSnapshot> = {}
    const current = snapshot.state
    if (state && (!current || state.version > current.version ||
      (state.version === current.version && sequence > displayedRequest))) {
      companionId = state.companion.id
      displayedRequest = sequence
      changes.state = state
    }
    if (sequence > healthRequest) {
      if (failure && (polling || connectionFailure(failure.code))) {
        healthRequest = sequence
        Object.assign(changes, { status: 'offline', stale: !!(changes.state ?? current), error: failure.code })
      } else if (changes.state ?? current) {
        healthRequest = sequence
        Object.assign(changes, { status: 'online', stale: false, error: null })
      }
    }
    if (Object.keys(changes).length) publish(changes)
    if (failure) throw failure
  }

  function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const finish = () => {
        unschedule(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = schedule(finish, ms)
      signal.addEventListener('abort', finish, { once: true })
    })
  }

  async function poll(signal: AbortSignal) {
    let delay = 1000
    while (!signal.aborted) {
      try {
        await request(signal, () => client.state(signal, snapshot.state ?? undefined), true)
        delay = 1000
      } catch {
        if (signal.aborted) break
        await pause(delay, signal)
        delay = Math.min(15_000, delay * 2)
      }
    }
  }

  function start() {
    if (lifetime) return
    const controller = new AbortController()
    lifetime = controller
    publish({ ...disconnectedCompanion, status: 'connecting' })
    void poll(controller.signal)
  }

  async function release() {
    try {
      await client.release()
    } catch {
      // The daemon expires the lease if release cannot reach it.
    }
  }

  function stop() {
    const ownsControl = !!lifetime && snapshot.state?.control.yours
    lifetime?.abort()
    lifetime = null
    pendingSay = null
    if (ownsControl) releasePending = release()
    if (snapshot.status !== 'disconnected') publish(disconnectedCompanion)
  }

  function send(change: CompanionChange, signal: AbortSignal) {
    return request(signal, () => client.change(change, signal))
  }

  async function sendWithRetry(change: CompanionChange, signal: AbortSignal) {
    try {
      await send(change, signal)
    } catch (error) {
      if (signal.aborted || !(error instanceof CompanionError) || error.code !== 'network') throw error
      await send(change, signal)
    }
  }

  async function run(action?: (state: CompanionState, signal: AbortSignal) => Promise<void>): Promise<CompanionActionResult> {
    const signal = lifetime?.signal
    if (!signal || !snapshot.state || snapshot.status !== 'online' || snapshot.busy) return null
    publish({ busy: true })
    try {
      if (releasePending) await releasePending
      await send({ path: '/control', body: { action: 'take', force: !action } }, signal)
      const state = snapshot.state
      if (signal.aborted || !state) return null
      if (!state.control.yours) throw new CompanionError(state.control.holder ? 'control_held' : 'control_required')
      await action?.(state, signal)
      return signal.aborted ? null : { ok: true }
    } catch (error) {
      if (signal.aborted) return null
      const code = error instanceof CompanionError ? error.code : 'server_error'
      return code === 'control_held'
        ? { ok: false, code, holder: snapshot.state?.control.holder?.name }
        : { ok: false, code }
    } finally {
      if (!signal.aborted) publish({ busy: false })
    }
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener: (snapshot: CompanionSnapshot) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start,
    stop,
    goTo(spot: SpotId): Promise<CompanionActionResult> {
      return run(async (state, signal) => {
        if (state.spot === spot) return
        await sendWithRetry({ path: '/spot', body: { version: state.version, spot } }, signal)
      })
    },
    prepare(memo: string): Promise<CompanionActionResult> {
      if (!validCompanionInput(memo)) return Promise.resolve({ ok: false, code: 'invalid_request' })
      return run(async (state, signal) => {
        if (!canPrepareErrand(state)) throw new CompanionError('errand_active')
        try {
          await send({ path: '/errand', body: { version: state.version, memo } }, signal)
        } catch (error) {
          if (!signal.aborted && error instanceof CompanionError && connectionFailure(error.code)) {
            await request(signal, () => client.state(signal), true).catch(() => {})
          }
          throw error
        }
      })
    },
    confirm(id: string, digest: string): Promise<CompanionActionResult> {
      return run((state, signal) => {
        if (state.errand?.state !== 'draft' || state.errand.id !== id || state.errand.preview.digest !== digest) {
          throw new CompanionError('version_conflict')
        }
        return sendWithRetry({ path: '/errand/confirm', body: { version: state.version, id, digest } }, signal)
      })
    },
    cancel(id: string): Promise<CompanionActionResult> {
      return run((state, signal) => {
        if (state.errand?.state !== 'draft' || state.errand.id !== id) throw new CompanionError('version_conflict')
        return send({ path: '/errand/cancel', body: { version: state.version, id } }, signal)
      })
    },
    open(id: string): Promise<CompanionActionResult> {
      return run((state, signal) => {
        if (state.envelope?.id !== id) throw new CompanionError('version_conflict')
        if (state.envelope.opened) return Promise.resolve()
        return sendWithRetry({ path: '/envelope/open', body: { version: state.version, id } }, signal)
      })
    },
    say(text: string): Promise<CompanionActionResult> {
      if (!validCompanionInput(text)) return Promise.resolve({ ok: false, code: 'invalid_request' })
      return run(async (state, signal) => {
        if (pendingSay?.text === text && state.conversation.some(({ id }) => id === pendingSay?.id)) {
          pendingSay = null
          return
        }
        if (state.link.mode !== 'live') throw new CompanionError('request_only')
        if (hasActiveTurn(state)) throw new CompanionError('turn_active')
        if (pendingSay?.text !== text) pendingSay = { id: uuid(), text }
        await sendWithRetry({ path: '/conversation', body: { version: state.version, ...pendingSay } }, signal)
        if (!signal.aborted) pendingSay = null
      })
    },
    takeOver(): Promise<CompanionActionResult> {
      return run()
    },
  }
}

export type CompanionSession = ReturnType<typeof createCompanionSession>
