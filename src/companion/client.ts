import type { SpotId } from '../realspace/room'

export const DEFAULT_COMPANION_ADDRESS = 'http://127.0.0.1:6478'
export const MAX_COMPANION_INPUT = 4000

type Device = { id: string, name: string }
export type Errand = {
  id: string
  state: 'draft' | 'waiting' | 'working' | 'done' | 'failed'
  memo: string
  preview: { channel: string, body: string, digest: string, vm: string, model: string }
  created_ms: number
  confirmed_ms: number | null
  finished_ms: number | null
  error: string | null
}
export type Envelope = {
  id: string
  result: string
  source: { kind: string, vm: string, model: string }
  opened: boolean
  opened_ms: number | null
}
export type Turn = {
  id: string
  device: string
  text: string
  state: 'waiting' | 'working' | 'done' | 'failed'
  reply: string | null
  error: string | null
  created_ms: number
}
export type CompanionState = {
  api: 1
  version: number
  companion: Device
  you: Device
  control: { holder: Device | null, yours: boolean, until_ms: number | null }
  /** Absent on daemons that do not share the place; each browser keeps its own then. */
  spot?: SpotId
  link: { mode: 'live' | 'request_only', reason: string }
  errand: Errand | null
  envelope: Envelope | null
  conversation: Turn[]
}

const apiErrorCodes = [
  'invalid_request', 'unauthorized', 'not_found', 'control_required', 'control_held',
  'version_conflict', 'errand_active', 'turn_active', 'digest_mismatch', 'channel_shared', 'request_only',
] as const

export type CompanionErrorCode = typeof apiErrorCodes[number] |
  'invalid_address' | 'invalid_token' | 'invalid_state' | 'network' | 'server_error'

export class CompanionError extends Error {
  readonly code: CompanionErrorCode
  readonly state?: CompanionState

  constructor(code: CompanionErrorCode, state?: CompanionState) {
    super(code)
    this.code = code
    this.state = state
  }
}

export function normalizeCompanionAddress(value: string): string | null {
  const input = value.trim()
  if (input.length > 2048 || /[?#\\\x00-\x20\x7f]/.test(input)) return null
  const authority = /^https?:\/\/([^/]+)/i.exec(input)?.[1]
  if (!authority || authority.includes('@')) return null
  try {
    const url = new URL(input)
    if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d*)?$/i.test(authority)) return null
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export function isCompanionToken(value: unknown): value is string {
  return typeof value === 'string' && value.length === 68 && /^mcd_[0-9a-f]{64}$/i.test(value)
}

const maxBodyBytes = 8 * 1024 * 1024
const maxOutputLength = 1024 * 1024
const turnStates = ['waiting', 'working', 'done', 'failed'] as const
const errandStates = ['draft', ...turnStates] as const

function invalidState(): never {
  throw new CompanionError('invalid_state')
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidState()
  return value as Record<string, unknown>
}

function string(value: unknown, max = 4096): string {
  return typeof value === 'string' && value.length <= max ? value : invalidState()
}

function id(value: unknown): string {
  return string(value, 256) || invalidState()
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalidState()
}

function boolean(value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalidState()
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T {
  return options.find((option) => value === option) ?? invalidState()
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value)
}

function device(value: unknown): Device {
  const data = record(value)
  return { id: id(data.id), name: string(data.name) }
}

function output(value: unknown): string {
  return string(value, maxOutputLength)
}

function errand(value: unknown): Errand {
  const data = record(value)
  const preview = record(data.preview)
  return {
    id: id(data.id), state: oneOf(data.state, errandStates), memo: string(data.memo, MAX_COMPANION_INPUT * 2),
    preview: { channel: string(preview.channel), body: output(preview.body), digest: id(preview.digest),
      vm: string(preview.vm), model: string(preview.model) },
    created_ms: number(data.created_ms), confirmed_ms: nullable(data.confirmed_ms, number),
    finished_ms: nullable(data.finished_ms, number), error: nullable(data.error, output),
  }
}

function envelope(value: unknown): Envelope {
  const data = record(value)
  const source = record(data.source)
  return {
    id: id(data.id), result: output(data.result), opened: boolean(data.opened), opened_ms: nullable(data.opened_ms, number),
    source: { kind: string(source.kind), vm: string(source.vm), model: string(source.model) },
  }
}

function turn(value: unknown): Turn {
  const data = record(value)
  return {
    id: id(data.id), device: string(data.device), text: string(data.text, MAX_COMPANION_INPUT * 2), state: oneOf(data.state, turnStates),
    reply: nullable(data.reply, output), error: nullable(data.error, output), created_ms: number(data.created_ms),
  }
}

export function parseCompanionState(value: unknown): CompanionState {
  const data = record(value)
  if (data.api !== 1 || !Array.isArray(data.conversation) || data.conversation.length > 1024) return invalidState()
  const control = record(data.control)
  const link = record(data.link)
  return {
    api: 1, version: number(data.version), companion: device(data.companion), you: device(data.you),
    control: { holder: nullable(control.holder, device), yours: boolean(control.yours), until_ms: nullable(control.until_ms, number) },
    ...(data.spot !== undefined && { spot: oneOf<SpotId>(data.spot, ['seat', 'lamp']) }),
    link: { mode: oneOf(link.mode, ['live', 'request_only']), reason: string(link.reason) },
    errand: nullable(data.errand, errand), envelope: nullable(data.envelope, envelope),
    conversation: Array.from(data.conversation, turn),
  }
}

export type CompanionChange =
  | { path: '/control', body: { action: 'take', force: boolean } }
  | { path: '/spot', body: { version: number, spot: SpotId } }
  | { path: '/errand', body: { version: number, memo: string } }
  | { path: '/errand/confirm', body: { version: number, id: string, digest: string } }
  | { path: '/errand/cancel' | '/envelope/open', body: { version: number, id: string } }
  | { path: '/conversation', body: { version: number, id: string, text: string } }

export interface CompanionClient {
  state(signal: AbortSignal, shown?: CompanionState): Promise<CompanionState>
  change(change: CompanionChange, signal: AbortSignal): Promise<CompanionState>
  release(): Promise<void>
}

type ClientOptions = {
  fetch?: typeof fetch
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) return invalidState()
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let body = ''
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read().catch(() => {
        throw new CompanionError('network')
      })
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBodyBytes) {
        void reader.cancel().catch(() => {})
        return invalidState()
      }
      body += decoder.decode(value, { stream: true })
    }
    return JSON.parse(body + decoder.decode())
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      void reader.cancel().catch(() => {})
      return invalidState()
    }
    throw error
  } finally {
    reader.releaseLock()
  }
}

export function createCompanionClient(address: string, token: string, options: ClientOptions = {}): CompanionClient {
  const normalized = normalizeCompanionAddress(address)
  if (!normalized) throw new CompanionError('invalid_address')
  if (!isCompanionToken(token)) throw new CompanionError('invalid_token')
  const base = `${normalized}/companion/v1`
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
  const schedule = options.setTimeout ?? globalThis.setTimeout.bind(globalThis)
  const unschedule = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis)

  async function request(path: string, signal: AbortSignal | undefined, body?: object, options?: { poll?: boolean, keepalive?: boolean }) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = schedule(abort, options?.poll ? 40_000 : 20_000)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    try {
      controller.signal.throwIfAborted()
      const response = await fetcher(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        keepalive: options?.keepalive,
      })
      controller.signal.throwIfAborted()
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {})
        throw new CompanionError('unauthorized')
      }
      const raw = await readJson(response)
      controller.signal.throwIfAborted()
      if (response.ok) return parseCompanionState(raw)
      const data = record(raw)
      const { code } = record(data.error)
      const knownCode = apiErrorCodes.find((known) => known === code) ?? 'server_error'
      const state = response.status === 409 ? parseCompanionState(data.state) : undefined
      throw new CompanionError(knownCode, state)
    } catch (error) {
      if (!controller.signal.aborted && error instanceof CompanionError) throw error
      throw new CompanionError('network')
    } finally {
      unschedule(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  return {
    state: (signal, shown) => !shown
      ? request('/state', signal)
      : request(// The daemons that know `spot` also accept `link`; older ones refuse it.
        `/state?after=${shown.version}&wait=10${shown.spot ? `&link=${shown.link.mode}` : ''}`, signal, undefined, { poll: true }),
    change: ({ path, body }, signal) => request(path, signal, body),
    async release() {
      await request('/control', undefined, { action: 'release' }, { keepalive: true })
    },
  }
}
