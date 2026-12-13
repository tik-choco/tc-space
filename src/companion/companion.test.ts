// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createCompanionClient, DEFAULT_COMPANION_ADDRESS, isCompanionToken, normalizeCompanionAddress, parseCompanionState,
  type CompanionState, type Envelope, type Errand,
} from './client'
import {
  clearCompanionConnection, COMPANION_STORAGE_KEY, loadCompanionConnection, saveCompanionConnection,
} from './connection'
import { createCompanionSession } from './session'

const token = 'mcd_' + 'aB'.repeat(32)
const you = { id: 'browser', name: 'This browser' }
const other = { id: 'tablet', name: 'Kitchen tablet' }
const lease = { holder: you, yours: true, until_ms: 60_000 }
const draft: Errand = {
  id: 'errand', state: 'draft', memo: 'Memo', preview: {
    channel: 'private', body: '  exact preview\n\n<em>plain text</em>  ', digest: 'digest', vm: 'vm', model: 'model',
  },
  created_ms: 1, confirmed_ms: null, finished_ms: null, error: null,
}
const sealed: Envelope = {
  id: 'envelope', result: 'Result', source: { kind: 'errand', vm: 'vm', model: 'model' }, opened: false, opened_ms: null,
}

function initialState(overrides: Partial<CompanionState> = {}): CompanionState {
  return {
    api: 1, version: 12, companion: { id: 'companion', name: 'MISTL resident' }, you,
    control: { holder: null, yours: false, until_ms: null }, link: { mode: 'live', reason: '' },
    errand: null, envelope: null, conversation: [], ...overrides,
  }
}

type Call = { path: string, query: string, body: Record<string, unknown> | null, init: RequestInit }
type Poll = { signal: AbortSignal, respond: (response: Response) => void, fail: () => void }

function fakeDaemon(start = initialState()) {
  let state = start
  const calls: Call[] = []
  const polls: Poll[] = []
  const error = (code: string, status = 409) => Response.json({
    error: { code, message: 'Raw server message' },
    ...(status === 409 && { state }),
  }, { status })
  const update = (next: Partial<CompanionState>) => { state = { ...state, version: state.version + 1, ...next } }
  const intercept = vi.fn<(call: Call) => Response | Promise<Response> | undefined>(() => undefined)

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
    const url = new URL(String(input))
    const call: Call = {
      path: url.pathname.split('/companion/v1')[1], query: url.search, body: init.body ? JSON.parse(String(init.body)) : null, init,
    }
    calls.push(call)
    const response = intercept(call)
    if (response) return response
    const { path, body } = call
    const sendState = () => Response.json(state)
    if (path === '/state') {
      if (!url.search) return sendState()
      return new Promise<Response>((respond, reject) => {
        const signal = init.signal!
        const fail = () => reject(new TypeError('Network failed'))
        signal.addEventListener('abort', fail, { once: true })
        polls.push({ signal, respond, fail })
      })
    }
    if (path === '/control') {
      if (body?.action === 'release') {
        state = { ...state, control: { holder: null, yours: false, until_ms: null } }
      } else if (state.control.yours) {
        state = { ...state, control: lease }
      } else if (state.control.holder && !body?.force) {
        return error('control_held')
      } else {
        update({ control: lease })
      }
      return sendState()
    }
    if (!state.control.yours) return error('control_required')
    if (path === '/errand/confirm' && body?.id === state.errand?.id && state.errand?.state === 'waiting') return sendState()
    if (path === '/envelope/open' && body?.id === state.envelope?.id && state.envelope?.opened) return sendState()
    if (path === '/conversation' && state.conversation.some(({ id }) => id === body?.id)) return sendState()
    if (body?.version !== state.version) return error('version_conflict')
    switch (path) {
      case '/spot':
        update({ spot: body.spot as 'seat' | 'lamp' })
        break
      case '/errand':
        update({ errand: { ...draft, memo: String(body.memo) } })
        break
      case '/errand/confirm':
        if (!state.errand || body.digest !== state.errand.preview.digest) return error('digest_mismatch')
        update({ errand: { ...state.errand, state: 'waiting', confirmed_ms: 2 } })
        break
      case '/errand/cancel':
        update({ errand: null })
        break
      case '/envelope/open':
        update({ envelope: { ...sealed, opened: true, opened_ms: 3 } })
        break
      case '/conversation':
        if (state.link.mode === 'request_only') return error('request_only', 503)
        update({ conversation: [...state.conversation, {
          id: String(body.id), device: you.name, text: String(body.text), state: 'done', reply: 'Reply', error: null, created_ms: 4,
        }] })
        break
      default:
        return error('not_found', 404)
    }
    return sendState()
  })

  const session = createCompanionSession(createCompanionClient(DEFAULT_COMPANION_ADDRESS, token, { fetch }))
  return {
    calls, polls, fetch, intercept, session, error, update,
    get state() { return state },
    respond(next = state) { polls.at(-1)!.respond(Response.json(next)) },
    posts: () => calls.flatMap(({ path, body }) => body ? [[path, body] as const] : []),
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

afterEach(() => vi.useRealTimers())

describe('Companion client', () => {
  it('accepts HTTPS and HTTP loopback URLs with optional path prefixes', () => {
    expect(normalizeCompanionAddress(' https://Example.com:8443/proxy/// ')).toBe('https://example.com:8443/proxy')
    expect(normalizeCompanionAddress('http://localhost:6478/')).toBe('http://localhost:6478')
    expect(normalizeCompanionAddress('http://127.0.0.1:6478/daemon')).toBe('http://127.0.0.1:6478/daemon')
    expect(normalizeCompanionAddress('http://[::1]:6478')).toBe('http://[::1]:6478')
    for (const address of [
      'localhost:6478', 'https:/example.com', 'http://example.com', 'http://localhost.example.com', 'http://127.1',
      'http://127.0.0.2', 'http://[::2]', 'ftp://localhost', 'https://user:pass@example.com', 'https://@example.com',
      'https://example.com/?', 'https://example.com/#', 'https://example.com/a?query=1', 'https://example.com/a#fragment',
      'https://example.com\\path', 'https://example.com/a\nb',
    ]) {
      expect(normalizeCompanionAddress(address), address).toBeNull()
    }
    expect(isCompanionToken(token)).toBe(true)
    expect(isCompanionToken(token.toUpperCase())).toBe(true)
    for (const invalid of [null, 'mcd_' + 'z'.repeat(64), token.slice(1), token + '\n', token + '0']) {
      expect(isCompanionToken(invalid)).toBe(false)
    }
  })

  it('parses bounded state and preserves preview text verbatim', () => {
    const state = initialState({
      errand: draft, envelope: sealed,
      conversation: [{ id: 'turn', device: 'Tablet', state: 'done', text: 'Hi', reply: 'Hello', error: null, created_ms: 1 }],
    })
    expect(parseCompanionState(state)).toEqual(state)
    for (const raw of [
      [], null, { ...state, api: 2 }, { ...state, version: -1 }, { ...state, version: 0.5 },
      { ...state, companion: { id: '', name: 'Empty ID' } }, { ...state, control: { ...state.control, yours: 'false' } },
      { ...state, link: { mode: 'other', reason: '' } }, { ...state, errand: { ...draft, confirmed_ms: undefined } },
      { ...state, envelope: { ...sealed, opened: 'false' } },
      { ...state, conversation: Array(1025).fill(state.conversation[0]) },
      { ...state, conversation: [{ ...state.conversation[0], state: 'unknown' }] },
      { ...state, errand: { ...draft, preview: { ...draft.preview, body: 'x'.repeat(1024 * 1024 + 1) } } },
    ]) expect(() => parseCompanionState(raw)).toThrow('invalid_state')
  })

  it('uses bearer headers, strict browser fetch options and 20s or 40s aborts', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>((_url, options) => new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    const client = createCompanionClient('https://example.com/prefix/', token, { fetch })
    const signal = new AbortController().signal
    const get = client.state(signal).catch((error) => error.code)
    const poll = client.state(signal, initialState()).catch((error) => error.code)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://example.com/prefix/companion/v1/state',
      'https://example.com/prefix/companion/v1/state?after=12&wait=10',
    ])
    const init = fetch.mock.calls[0][1]!
    const pollInit = fetch.mock.calls[1][1]!
    expect(init).toMatchObject({
      method: 'GET', headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(init.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await get).toBe('network')
    expect(pollInit.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await poll).toBe('network')
  })
})

describe('Companion connection storage', () => {
  it('only writes connection fields and clears them on disconnect', () => {
    const data = new Map<string, string>()
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    }
    const config = { v: 1 as const, address: 'http://localhost:6478/prefix/', token, state: initialState(), memo: 'private', text: 'private' }
    saveCompanionConnection(config, storage)
    const expected = { address: 'http://localhost:6478/prefix', token, v: 1 }
    expect([...data.keys()]).toEqual([COMPANION_STORAGE_KEY])
    expect(JSON.parse(data.get(COMPANION_STORAGE_KEY)!)).toEqual(expected)
    expect(loadCompanionConnection(storage)).toEqual(expected)
    clearCompanionConnection(storage)
    expect(loadCompanionConnection(storage)).toBeNull()
    for (const value of ['{', '[]', '{}', JSON.stringify({ ...config, v: 2 }), JSON.stringify({ ...config, token: 'wrong' })]) {
      storage.setItem(COMPANION_STORAGE_KEY, value)
      expect(loadCompanionConnection(storage)).toBeNull()
    }
    const blocked = () => { throw new Error('Storage disabled') }
    const unavailable = { getItem: blocked, setItem: blocked, removeItem: blocked }
    expect(loadCompanionConnection(unavailable)).toBeNull()
    expect(() => saveCompanionConnection(config, unavailable)).not.toThrow()
    expect(() => clearCompanionConnection(unavailable)).not.toThrow()
  })
})

describe('Companion session', () => {
  it('polls immediately, orders state by version and request start, and rejects changed companion IDs', async () => {
    vi.useFakeTimers()
    const original = initialState({ control: lease })
    const daemon = fakeDaemon(original)
    const { session, calls } = daemon
    session.start()
    expect(calls.map(({ path, query }) => [path, query])).toEqual([['/state', '']])
    await flush()
    expect(calls[1].query).toBe('?after=12&wait=10')
    daemon.update({
      version: 12, link: { mode: 'request_only', reason: 'VM sleeping' },
      control: { holder: other, yours: false, until_ms: 70_000 },
    })
    daemon.respond()
    await flush()
    expect(session.snapshot().state).toMatchObject({
      version: 12, control: { holder: other, yours: false }, link: { mode: 'request_only', reason: 'VM sleeping' },
    })
    expect(await session.takeOver()).toEqual({ ok: true })
    expect(session.snapshot().state?.version).toBe(13)
    daemon.respond({ ...original, version: 13 })
    await flush()
    expect(session.snapshot().state?.link.mode).toBe('request_only')
    expect(await session.takeOver()).toEqual({ ok: true })
    daemon.respond({ ...original, version: 14 })
    await flush()
    expect(session.snapshot().state).toMatchObject({ version: 14, link: { mode: 'live' } })
    daemon.respond({ ...original, version: 11 })
    await flush()
    expect(session.snapshot().state?.version).toBe(14)
    daemon.respond({ ...original, version: 20, companion: { id: 'different', name: 'Different' } })
    await flush()
    expect(session.snapshot()).toMatchObject({ status: 'offline', stale: true, error: 'invalid_state', state: { version: 14 } })
    session.stop()
  })

  it('applies 409 state and forces take only after an explicit take-over, without replaying the action', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon()
    const { session, posts } = daemon
    session.start()
    await flush()
    daemon.update({ control: { holder: other, yours: false, until_ms: 999_999 } })
    expect(await session.prepare('Memo')).toEqual({ ok: false, code: 'control_held', holder: other.name })
    expect(session.snapshot().state).toMatchObject({ version: 13, control: { holder: other } })
    expect(posts()).toEqual([['/control', { action: 'take', force: false }]])
    expect(await session.takeOver()).toEqual({ ok: true })
    expect(posts()).toEqual([
      ['/control', { action: 'take', force: false }], ['/control', { action: 'take', force: true }],
    ])
    expect(await session.prepare('Memo')).toEqual({ ok: true })
    expect(posts().slice(2)).toEqual([
      ['/control', { action: 'take', force: false }], ['/errand', { version: 14, memo: 'Memo' }],
    ])
    session.stop()
  })

  it('shares only the name of the place, never sends a place it received, and leaves older daemons alone', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon(initialState({ spot: 'seat' }))
    const { session, posts, calls } = daemon
    session.start()
    await flush()
    expect(calls.at(-1)?.query).toBe('?after=12&wait=10&link=live')
    expect(await session.goTo('lamp')).toEqual({ ok: true })
    expect(posts()).toEqual([
      ['/control', { action: 'take', force: false }],
      ['/spot', { version: 13, spot: 'lamp' }],
    ])
    expect(session.snapshot().state?.spot).toBe('lamp')
    expect(await session.goTo('lamp')).toEqual({ ok: true })
    expect(posts().filter(([path]) => path === '/spot')).toHaveLength(1)

    daemon.update({ spot: 'seat', control: { holder: other, yours: false, until_ms: 1 } })
    daemon.respond()
    await flush()
    expect(session.snapshot().state?.spot).toBe('seat')
    expect(posts().filter(([path]) => path === '/spot')).toHaveLength(1)
    expect(await session.goTo('lamp')).toEqual({ ok: false, code: 'control_held', holder: other.name })
    expect(session.snapshot().state?.spot).toBe('seat')
    session.stop()

    const older = fakeDaemon()
    older.session.start()
    await flush()
    expect(older.session.snapshot().state).not.toHaveProperty('spot')
    expect(older.calls.at(-1)?.query).toBe('?after=12&wait=10')
    older.session.stop()
    expect(() => parseCompanionState({ ...initialState(), spot: 'window' })).toThrow()
  })

  it('stops on a 401 and preserves the previous state as stale', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon()
    const { session, calls } = daemon
    session.start()
    await flush()
    daemon.polls[0].respond(new Response(null, { status: 401 }))
    await flush()
    expect(session.snapshot()).toMatchObject({ status: 'unauthorized', error: 'unauthorized', stale: true, state: { version: 12 } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(2)
    expect(await session.say('Hello')).toBeNull()
    session.stop()
    expect(daemon.posts()).toEqual([])
  })

  it('backs off from one to fifteen seconds, keeps state stale, and resets after recovery', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon()
    const { session, calls } = daemon
    session.start()
    await flush()
    daemon.intercept.mockImplementation(() => Promise.reject(new TypeError('offline')))
    daemon.polls[0].fail()
    await flush()
    expect(session.snapshot()).toMatchObject({ status: 'offline', stale: true, error: 'network', state: { version: 12 } })
    for (const delay of [1000, 2000, 4000, 8000, 15_000, 15_000]) {
      const count = calls.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(calls).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(count + 1)
    }
    daemon.intercept.mockReset()
    await vi.advanceTimersByTimeAsync(15_000)
    daemon.respond()
    await flush()
    expect(session.snapshot()).toMatchObject({ status: 'online', stale: false, error: null })
    daemon.polls.at(-1)!.fail()
    await flush()
    const count = calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(count + 1)
    session.stop()
  })

  it('aborts polling and mutations, releases only its own lease, and ignores late responses after restart', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon(initialState({ control: lease }))
    const { session, calls, polls, posts } = daemon
    const listener = vi.fn()
    session.subscribe(listener)
    session.start()
    session.start()
    await flush()
    expect(calls).toHaveLength(2)
    let finish!: (response: Response) => void
    daemon.intercept.mockImplementation((call) => call.path === '/errand'
      ? new Promise((resolve) => { finish = resolve })
      : undefined)
    const prepare = session.prepare('Pending')
    await flush()
    const mutation = calls.at(-1)!
    expect(mutation.path).toBe('/errand')
    expect(await session.say('Concurrent action')).toBeNull()
    session.stop()
    session.stop()
    expect(polls[0].signal.aborted).toBe(true)
    expect(mutation.init.signal?.aborted).toBe(true)
    expect(posts().at(-1)).toEqual(['/control', { action: 'release' }])
    expect(calls.at(-1)?.init.keepalive).toBe(true)
    const stopped = listener.mock.calls.length
    await flush()
    expect(listener).toHaveBeenCalledTimes(stopped)
    session.start()
    await flush()
    const restarted = listener.mock.calls.length
    finish(Response.json(initialState({ version: 99, errand: draft })))
    expect(await prepare).toBeNull()
    await flush()
    expect(listener).toHaveBeenCalledTimes(restarted)
    expect(session.snapshot().state?.version).toBe(12)
    session.stop()
    expect(posts().filter(([, body]) => body.action === 'release')).toHaveLength(1)
  })

  it('does not confirm a draft if its displayed ID or digest changed during the take', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon(initialState({ errand: draft, control: lease }))
    const { session, posts } = daemon
    session.start()
    await flush()
    daemon.intercept.mockImplementation(({ path }) => {
      if (path === '/control') daemon.update({ errand: { ...draft, preview: { ...draft.preview, digest: 'changed' } } })
      return undefined
    })
    expect(await session.confirm(draft.id, draft.preview.digest)).toEqual({ ok: false, code: 'version_conflict' })
    daemon.intercept.mockImplementation(({ path }) => {
      if (path === '/control') daemon.update({ errand: { ...draft, id: 'another' } })
      return undefined
    })
    expect(await session.confirm(draft.id, 'changed')).toEqual({ ok: false, code: 'version_conflict' })
    expect(posts()).toEqual([
      ['/control', { action: 'take', force: false }], ['/control', { action: 'take', force: false }],
    ])
    session.stop()
  })

  it('refreshes after an ambiguous prepare without resending and never retries a version conflict', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon(initialState({ control: lease }))
    const { session, calls } = daemon
    session.start()
    await flush()
    daemon.intercept.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      daemon.update({ errand: draft })
      return Promise.reject(new TypeError('response lost'))
    })
    expect(await session.prepare('Memo')).toEqual({ ok: false, code: 'network' })
    expect(calls.slice(2).map(({ path, query }) => [path, query])).toEqual([['/control', ''], ['/errand', ''], ['/state', '']])
    expect(session.snapshot().state?.errand).toEqual(draft)
    daemon.intercept.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      daemon.update({ link: { mode: 'request_only', reason: 'Checking' } })
      return daemon.error('version_conflict')
    })
    expect(await session.confirm(draft.id, draft.preview.digest)).toEqual({ ok: false, code: 'version_conflict' })
    expect(calls.slice(5).map(({ path }) => path)).toEqual(['/control', '/errand/confirm'])
    expect(session.snapshot().state?.link.mode).toBe('request_only')
    session.stop()
  })

  it('matches the mutation request bodies, and retries confirm and open with identical bodies', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon(initialState({ control: lease, link: { mode: 'request_only', reason: '' } }))
    const { session, posts } = daemon
    session.start()
    await flush()
    expect(await session.prepare('Memo')).toEqual({ ok: true })
    expect(await session.cancel(draft.id)).toEqual({ ok: true })
    expect(await session.prepare(' Again ')).toEqual({ ok: true })
    daemon.intercept.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      daemon.update({ errand: { ...draft, state: 'waiting', confirmed_ms: 2 } })
      return Promise.reject(new TypeError('response lost'))
    })
    expect(await session.confirm(draft.id, draft.preview.digest)).toEqual({ ok: true })
    daemon.update({ errand: { ...draft, state: 'done' }, envelope: sealed })
    daemon.respond()
    await flush()
    expect(await session.say('Unavailable')).toEqual({ ok: false, code: 'request_only' })
    daemon.intercept.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      daemon.update({ envelope: { ...sealed, opened: true, opened_ms: 3 } })
      return Promise.reject(new TypeError('response lost'))
    })
    expect(await session.open(sealed.id)).toEqual({ ok: true })
    expect(session.snapshot().state?.envelope?.opened).toBe(true)
    expect(posts().filter(([path]) => path !== '/control')).toEqual([
      ['/errand', { version: 12, memo: 'Memo' }],
      ['/errand/cancel', { version: 13, id: draft.id }],
      ['/errand', { version: 14, memo: ' Again ' }],
      ['/errand/confirm', { version: 15, id: draft.id, digest: draft.preview.digest }],
      ['/errand/confirm', { version: 15, id: draft.id, digest: draft.preview.digest }],
      ['/envelope/open', { version: 17, id: sealed.id }],
      ['/envelope/open', { version: 17, id: sealed.id }],
    ])
    session.stop()
  })

  it('reuses the conversation UUID after network failure and gives a new message a new UUID', async () => {
    vi.useFakeTimers()
    const daemon = fakeDaemon(initialState({ control: lease }))
    const { session, posts } = daemon
    session.start()
    await flush()
    daemon.intercept.mockImplementationOnce(() => undefined)
      .mockRejectedValueOnce(new TypeError('response lost')).mockRejectedValueOnce(new TypeError('response lost'))
    expect(await session.say('Hello')).toEqual({ ok: false, code: 'network' })
    daemon.respond()
    await flush()
    daemon.update({ link: { mode: 'live', reason: 'Back' } })
    daemon.respond()
    await flush()
    expect(await session.say('Hello')).toEqual({ ok: true })
    expect(await session.say('Hello')).toEqual({ ok: true })
    const conversation = posts().filter(([path]) => path === '/conversation').map(([, body]) => body)
    const id = conversation[0].id
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(conversation.slice(0, 3)).toEqual([
      { version: 12, id, text: 'Hello' },
      { version: 12, id, text: 'Hello' },
      { version: 13, id, text: 'Hello' },
    ])
    expect(conversation[3]).toEqual({ version: 14, id: expect.any(String), text: 'Hello' })
    expect(conversation[3].id).not.toBe(id)
    session.stop()
  })
})
