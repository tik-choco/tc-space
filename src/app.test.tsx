import { isValidElement, toChildArray, type ComponentChildren, type VNode } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from './app'
import { Root } from './Root'
import { getLocale, setLocale, t } from './i18n'
import { loadLocalProfile, saveLocalProfile } from './profile/localProfile'
import type { PlayerProfile } from './shared/types'
import { AccentColor } from './ui/AccentColor'
import { ControlsPreview } from './ui/ControlsPreview'
import { GameOverlay } from './ui/GameOverlay'
import { JoinScreen } from './ui/JoinScreen'
import { isValidRoomId } from './ui/roomId'
import { withRoomParam } from './ui/roomUrl'
import { publishSpaceSnapshot } from './storage/catalog'

const { session, resumeJoin, createWorld } = vi.hoisted(() => {
  const resumeJoin = vi.fn()
  return {
    resumeJoin,
    createWorld: vi.fn(),
    session: {
      phase: 'idle', roomId: '', inviteUrl: '', error: null as string | null, errorCode: null as string | null, discoveredRooms: [],
      profile: { name: '', color: '' } as PlayerProfile,
      resumeJoin, cancelResumeJoin: vi.fn(), join: vi.fn(), setInputEnabled: vi.fn(),
      updateProfile: vi.fn(), equipAvatar: vi.fn(), leaveRoom: vi.fn(),
    },
  }
})

vi.mock('./ui/useSession', () => ({ useSession: () => session }))
vi.mock('./ui/GameOverlay', () => ({ GameOverlay: () => null }))
vi.mock('./world/World', () => ({ World: function () { return createWorld() } }))
vi.mock('./storage/catalog', () => ({ publishSpaceSnapshot: vi.fn() }))
vi.mock('./lib/mistNode', () => ({ suspendMistNode: vi.fn(() => () => {}) }))
vi.mock('./realspace/RealSpaceMode', () => ({ RealSpaceMode: () => null }))

const effects: Array<() => void | (() => void)> = []
const appHooks: unknown[] = []
const formHooks: unknown[] = []
const previewHooks: unknown[] = []
const rootHooks: unknown[] = []
const realSpaceHooks: unknown[] = []
let hooks = appHooks
let hookIndex = 0

function useSlot<T>(initialize: () => T) {
  const slots = hooks
  const index = hookIndex++
  if (!(index in slots)) slots[index] = initialize()
  return { value: slots[index] as T, set: (value: T) => { slots[index] = value } }
}

vi.mock('preact/hooks', async (importOriginal) => ({
  ...await importOriginal<typeof import('preact/hooks')>(),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void), dependencies?: unknown[]) => {
    if (hooks === previewHooks && dependencies) {
      const previous = useSlot<unknown[] | undefined>(() => undefined)
      if (previous.value && dependencies.every((value, index) => Object.is(value, previous.value?.[index]))) return
      previous.set(dependencies)
    }
    effects.push(effect)
  },
  useMemo: (factory: () => unknown) => useSlot(factory).value,
  useRef: (current: unknown) => useSlot(() => ({ current })).value,
  useState: (initial: unknown) => {
    const { value, set } = useSlot(() => typeof initial === 'function' ? initial() : initial)
    return [value, (next: unknown) => set(typeof next === 'function' ? next(value) : next)]
  },
}))

const initialLocale = getLocale()
const resume = { roomId: 'resume-room', updatedAt: 1 }
const profile = { name: 'Ada', color: '#ff0000' }

beforeEach(() => {
  const storage = new Map([
    ['tc-vrsns2:profile-v1', JSON.stringify(profile)],
    ['tc-vrsns2:resume-v1', JSON.stringify(resume)],
    ['tc-vrsns2:room-v1', 'last-room'],
  ])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
})

afterEach(() => {
  effects.length = 0
  appHooks.length = 0
  formHooks.length = 0
  previewHooks.length = 0
  rootHooks.length = 0
  realSpaceHooks.length = 0
  session.phase = 'idle'
  session.roomId = ''
  session.inviteUrl = ''
  session.error = null
  session.errorCode = null
  vi.resetAllMocks()
  setLocale(initialLocale)
  vi.unstubAllGlobals()
})

type Props = Record<string, unknown> & { children?: ComponentChildren }

function walk(children: ComponentChildren): VNode<Props>[] {
  return toChildArray(children)
    .filter(isValidElement)
    .flatMap((element) => {
      const node = element as VNode<Props>
      return [node, ...walk(node.props.children)]
    })
}

function renderApp(props?: Parameters<typeof App>[0]) {
  hooks = appHooks
  hookIndex = 0
  const app = walk(props ? App(props) : App())
  const join = app.find((node) => node.type === JoinScreen) as
    VNode<Parameters<typeof JoinScreen>[0]> | undefined
  hooks = formHooks
  hookIndex = 0
  if (!join) formHooks.length = 0
  const form = join ? walk(JoinScreen(join.props)) : []
  for (const effect of effects.splice(0)) effect()?.()
  return { app, form }
}

function initialize(search: string) {
  vi.stubGlobal('location', new URL(`https://example.test/app/${search}`))
  session.profile = loadLocalProfile()
  return renderApp().form
}

const retryButton = (form: VNode<Props>[], label = t('resume.retry')) =>
  form.find((node) => node.type === 'button' && node.props.children === label)

it('shows the saved room in the join form without resuming when autoResume is disabled', () => {
  vi.stubGlobal('location', new URL('https://example.test/app/'))
  const open = vi.fn()
  const { form } = renderApp({ autoResume: false, onOpenRealSpace: open })
  expect(resumeJoin).not.toHaveBeenCalled()
  expect(form.find((node) => node.props.id === 'join-room')?.props.value).toBe(resume.roomId)
  clickButton(form, t('realSpace.open'))
  expect(open).toHaveBeenCalledOnce()
  session.phase = 'joining'
  expect(retryButton(renderApp({ autoResume: false, onOpenRealSpace: open }).form, t('realSpace.open'))?.props.disabled).toBe(true)
})

it('opens the lazy mode directly and removes only the real-space parameter on exit', async () => {
  vi.stubGlobal('location', new URL('https://example.test/app/?mode=real-space&room=resume-room&debug#hash'))
  const state = { previous: true }
  const replaceState = vi.fn()
  vi.stubGlobal('history', { state, replaceState })

  function root() {
    hooks = rootHooks
    hookIndex = 0
    const vnode = Root()
    for (const effect of effects.splice(0)) effect()
    return vnode
  }

  const direct = root()
  expect(direct.type).not.toBe(App)
  expect(publishSpaceSnapshot).not.toHaveBeenCalled()
  const entry = direct.type as (props: typeof direct.props) => ComponentChildren
  hooks = realSpaceHooks
  hookIndex = 0
  const loading = walk(entry(direct.props))
  expect(loading.find((node) => node.props.role === 'status')?.props.children).toBe(t('common.loading'))
  const cleanup = effects.splice(0).map((effect) => effect())
  await vi.dynamicImportSettled()

  hooks = realSpaceHooks
  hookIndex = 0
  const loaded = walk(entry(direct.props))[0]
  expect(loaded.type).toBe((await import('./realspace/RealSpaceMode')).RealSpaceMode)
  effects.length = 0
  const close = loaded.props.onClose as () => void
  close()
  for (const dispose of cleanup) dispose?.()
  expect(String(replaceState.mock.calls[0][2])).toBe('https://example.test/app/?room=resume-room&debug#hash')
  expect(replaceState.mock.calls[0][0]).toBe(state)

  const regular = root()
  expect(regular.type).toBe(App)
  expect(regular.props.autoResume).toBe(false)
  expect(resumeJoin).not.toHaveBeenCalled()
})

it.each(['success', 'retry'] as const)('starts a room with a friend from a clean profile (%s)', (outcome) => {
  setLocale('en')
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  session.join.mockImplementation((roomId: string) => {
    session.phase = 'joined'
    session.roomId = roomId
    session.inviteUrl = withRoomParam(roomId)!.toString()
  })
  if (outcome === 'retry') {
    session.join.mockImplementationOnce(() => { session.phase = 'error' })
  }

  clickButton(initialize(''), 'Start a room with a friend')
  const [roomId] = session.join.mock.calls[0]
  expect(isValidRoomId(roomId)).toBe(true)
  expect(roomId).toMatch(/^[a-km-np-z2-9]{7}$/)
  expect(session.join).toHaveBeenCalledExactlyOnceWith(roomId, {
    name: expect.stringMatching(/^Guest /), color: expect.any(String),
  }, 'private')

  if (outcome === 'retry') {
    const { app, form } = renderApp()
    expect(app.some((node) => node.type === GameOverlay)).toBe(false)
    expect(form.find((node) => node.props.id === 'join-room')?.props.value).toBe(roomId)
    expect(form.find((node) => node.props.role === 'alert')?.props.children).toBe(t('join.manualRetry'))
    const submit = form.find((node) => node.type === 'form')!.props.onSubmit as (event: Event) => void
    submit(new Event('submit'))
    expect(session.join.mock.calls[1][0]).toBe(roomId)
  }

  const { app, form } = renderApp()
  expect(form).toEqual([])
  const overlay = app.find((node) => node.type === GameOverlay)
  expect(overlay?.props.showFriendInvite).toBe(true)
  expect(new URL(overlay?.props.inviteUrl as string).searchParams.get('room')).toBe(roomId)
})

it('submits the default and selected room visibility to the session', () => {
  const submit = (form: VNode<Props>[]) => {
    const onSubmit = form.find((node) => node.type === 'form')!.props.onSubmit as (event: unknown) => void
    onSubmit({ preventDefault() {} })
  }
  const initial = initialize('?room=friend-room')
  submit(initial)
  expect(session.join).toHaveBeenNthCalledWith(1, 'friend-room', profile, 'private')

  for (const [index, visibility] of [[2, 'public'], [3, 'private']] as const) {
    const radio = renderApp().form.find((node) => node.props.type === 'radio' && node.props.value === visibility)!
    const onChange = radio.props.onChange as () => void
    onChange()
    submit(renderApp().form)
    expect(session.join).toHaveBeenNthCalledWith(index, 'friend-room', profile, visibility)
  }
})

it.each(['new-avatar', null])('keeps profile edits when joining another room with avatar %j', (avatarCid) => {
  const startingProfile = { ...profile, avatarCid: 'old-avatar' }
  const edits = { name: 'Grace', color: '#22d3ee' }
  saveLocalProfile(startingProfile)
  session.join.mockImplementation((roomId: string, next: PlayerProfile) => {
    session.phase = 'joined'
    session.roomId = roomId
    session.profile = next
  })
  const persistProfile = (next: PlayerProfile) => {
    session.profile = next
    saveLocalProfile(next)
  }
  session.updateProfile.mockImplementation((patch: Partial<PlayerProfile>) => {
    persistProfile({ ...session.profile, ...patch })
  })
  session.equipAvatar.mockImplementation((cid: string | null) => {
    const { name, color } = session.profile
    persistProfile({ name, color, ...(cid ? { avatarCid: cid } : {}) })
  })
  session.leaveRoom.mockImplementation(() => { session.phase = 'idle' })

  const submit = (form: VNode<Props>[]) => {
    const onSubmit = form.find((node) => node.type === 'form')!.props.onSubmit as (event: Event) => void
    onSubmit(new Event('submit'))
  }
  submit(initialize('?room=first-room'))
  expect(session.join).toHaveBeenCalledExactlyOnceWith('first-room', startingProfile, 'private')

  const overlay = renderApp().app.find((node) => node.type === GameOverlay) as VNode<Parameters<typeof GameOverlay>[0]>
  overlay.props.onUpdateProfile(edits)
  overlay.props.onEquipAvatar(avatarCid)
  overlay.props.onLeave()

  const { form } = renderApp()
  expect(form.find((node) => node.props.maxLength === 40)?.props.value).toBe(edits.name)
  expect(form.find((node) => node.type === AccentColor)?.props.value).toBe(edits.color)
  const editRoom = form.find((node) => node.props.id === 'join-room')!.props.onInput as (event: unknown) => void
  editRoom({ target: { value: 'next-room' } })
  submit(renderApp().form)
  expect(session.join.mock.calls[1]).toStrictEqual([
    'next-room', { ...edits, ...(avatarCid ? { avatarCid } : {}) }, 'private',
  ])
})

it.each(['en', 'ja', 'zh-CN', 'zh-TW'] as const)('reviews a pasted room invite before joining in %s', (locale) => {
  setLocale(locale)
  const initial = initialize('?room=other-room&debug')
  const editRoom = initial.find((node) => node.props.id === 'join-room')?.props.onInput as (event: unknown) => void
  const enterRoom = (value: string) => {
    editRoom({ target: { value } })
    return renderApp().form
  }
  const submit = (form: VNode<Props>[]) => {
    const onSubmit = form.find((node) => node.type === 'form')?.props.onSubmit as (event: unknown) => void
    onSubmit({ preventDefault() {} })
  }

  for (const invalid of [
    'https://[',
    withRoomParam('bad room')!.href,
    'https://example.test/app/',
    'https://example.test/another-app/?room=friend-room',
    'https://unrelated.test/app/?room=friend-room',
  ]) {
    const form = enterRoom(invalid)
    expect(form.find((node) => node.props.id === 'join-room-format')?.props.children)
      .toBe(t('join.pastedInviteInvalid'))
    expect(form.find((node) => node.props.type === 'submit')?.props.disabled).toBe(true)
    submit(form)
    expect(session.join).not.toHaveBeenCalled()
  }

  const roomId = 'a'.repeat(64)
  const form = enterRoom(withRoomParam(roomId)!.href)
  expect(form.find((node) => node.props.id === 'join-room-choice')?.props.children)
    .toBe(t('join.inviteDestination', { roomId }))
  expect(form.find((node) => node.props.type === 'submit')?.props.disabled).toBe(false)
  expect(session.join).not.toHaveBeenCalled()
  submit(form)
  expect(session.join).toHaveBeenCalledExactlyOnceWith(roomId, profile, 'private')

  submit(enterRoom('plain-room'))
  expect(session.join).toHaveBeenLastCalledWith('plain-room', profile, 'private')
})

it.each([
  ['en', 'This invite link contains an invalid room ID. Enter a valid room ID to join.'],
  ['ja', '招待リンクのルームIDが無効です。参加するには有効なルームIDを入力してください。'],
  ['zh-CN', '此邀请链接中的房间 ID 无效。请输入有效的房间 ID 以加入。'],
  ['zh-TW', '此邀請連結中的房間 ID 無效。請輸入有效的房間 ID 以加入。'],
] as const)('shows the malformed invite warning in %s and leaves the room editable', (locale, warning) => {
  setLocale(locale)
  const form = initialize('?room=bad%20room')
  expect(resumeJoin).not.toHaveBeenCalled()
  expect(retryButton(form)).toBeUndefined()
  expect(form.find((node) => node.props.role === 'alert')?.props.children).toBe(warning)
  expect(form.find((node) => node.props.id === 'join-room')?.props).toMatchObject({
    value: '',
    onInput: expect.any(Function),
  })
  expect(form.find((node) => node.props.type === 'submit')?.props.disabled).toBe(true)
})

it.each(['', '?room=resume-room'])('resumes the saved room with search %j', (search) => {
  expect(initialize(search)).toEqual([])
  expect(resumeJoin).toHaveBeenCalledWith(resume, expect.objectContaining(profile))
})

it.each([
  ['en', 'This invite is for room friend-room.'],
  ['ja', 'この招待リンクの参加先は「friend-room」です。'],
  ['zh-CN', '此邀请链接指向房间「friend-room」。'],
  ['zh-TW', '此邀請連結指向房間「friend-room」。'],
] as const)('prefills and identifies a valid invite in %s until the room is edited', (locale, destination) => {
  setLocale(locale)
  const form = initialize('?room=friend-room')
  expect(resumeJoin).not.toHaveBeenCalled()
  const room = form.find((node) => node.props.id === 'join-room')
  const roomGuidance = (nodes: VNode<Props>[]) =>
    nodes.find((node) => node.props.id === 'join-room-choice')?.props.children
  expect(room?.props.value).toBe('friend-room')
  expect(roomGuidance(form)).toBe(destination)
  expect(form.some((node) => node.props.role === 'alert')).toBe(false)
  expect(retryButton(form)).toBeUndefined()

  const editRoom = room?.props.onInput as (event: unknown) => void
  editRoom({ target: { value: 'edited-room' } })
  expect(roomGuidance(renderApp().form)).toBe(t('join.roomChoice'))
})

it.each([
  ['en', 'Retry saved room'],
  ['ja', '保存したルームへの参加を再試行'],
  ['zh-CN', '重试加入已保存的房间'],
  ['zh-TW', '重試加入已儲存的房間'],
] as const)('retries a failed resume with the saved room and profile in %s', async (locale, label) => {
  setLocale(locale)
  let finishRetry!: () => void
  const pending = new Promise<void>((resolve) => { finishRetry = resolve })
  resumeJoin.mockImplementationOnce(() => {
    session.phase = 'error'
    session.error = 'Connection failed'
  }).mockImplementationOnce(async () => {
    session.phase = 'joining'
    session.error = null
    await pending
    session.phase = 'joined'
  })
  initialize('')
  renderApp()
  const { form } = renderApp()
  expect(form.find((node) => node.props.role === 'alert')?.props.children).toBe('Connection failed')
  const editRoom = form.find((node) => node.props.id === 'join-room')?.props.onInput as (event: unknown) => void
  editRoom({ target: { value: 'edited-room' } })
  const retry = retryButton(renderApp().form, label)
  expect(retry?.props).toMatchObject({ type: 'button', disabled: false })
  const click = retry?.props.onClick as () => Promise<void>
  const attempt = click()
  await click()
  expect(resumeJoin.mock.calls).toEqual([[resume, profile], [resume, profile]])
  const pendingForm = renderApp().form
  expect(retryButton(pendingForm, label)?.props.disabled).toBe(true)
  expect(pendingForm.find((node) => node.props.id === 'join-room')?.props.value).toBe('edited-room')
  finishRetry()
  await attempt
  const joined = renderApp()
  expect(joined.app.some((node) => node.type === GameOverlay)).toBe(true)
  expect(joined.form).toEqual([])
})

it.each([
  ['en', 'timeout', 'The connection took too long. Try joining again.'],
  ['ja', 'timeout', '接続に時間がかかりすぎました。もう一度参加してください。'],
  ['zh-CN', 'timeout', '连接耗时过长，请重新加入。'],
  ['zh-TW', 'timeout', '連線耗時過長，請重新加入。'],
  ['en', 'invalidRoom', 'Room name may use letters, digits, hyphen and underscore only (max 64).'],
  ['en', 'unknown', 'Could not join the room. Try joining again.'],
  ['ja', 'unknown', 'ルームに参加できませんでした。もう一度参加してください。'],
  ['zh-CN', 'unknown', '无法加入房间，请重试。'],
  ['zh-TW', 'unknown', '無法加入房間，請重試。'],
] as const)('recovers from a first manual join failure in %s (%s)', (locale, code, guidance) => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  setLocale(locale)
  session.join.mockImplementationOnce(() => {
    session.phase = 'error'
    session.error = 'Raw session failure'
    session.errorCode = code
  }).mockImplementationOnce(() => {
    session.phase = 'joining'
    session.error = null
    session.errorCode = null
  })

  const roomField = (nodes: VNode<Props>[]) => nodes.find((node) => node.props.id === 'join-room')
  const nameField = (nodes: VNode<Props>[]) =>
    nodes.find((node) => node.type === 'input' && node.props.maxLength === 40)
  const edit = (field: VNode<Props> | undefined, value: string) => {
    const onInput = field?.props.onInput as (event: unknown) => void
    onInput({ target: { value } })
  }
  const submit = (nodes: VNode<Props>[]) => {
    expect(nodes.find((node) => node.props.type === 'submit')?.props.disabled).toBe(false)
    const onSubmit = nodes.find((node) => node.type === 'form')?.props.onSubmit as (event: unknown) => void
    onSubmit({ preventDefault() {} })
  }

  const form = initialize('')
  edit(roomField(form), 'friend-room')
  edit(nameField(form), 'Draft Visitor')
  submit(renderApp().form)

  const failedForm = renderApp().form
  expect(failedForm.find((node) => node.props.role === 'alert')?.props.children).toBe(guidance)
  expect(roomField(failedForm)?.props.value).toBe('friend-room')
  expect(nameField(failedForm)?.props.value).toBe('Draft Visitor')
  expect(session.join).toHaveBeenCalledOnce()
  expect(resumeJoin).not.toHaveBeenCalled()

  submit(failedForm)
  expect(session.join).toHaveBeenCalledTimes(2)
  expect(session.join).toHaveBeenLastCalledWith(
    'friend-room', expect.objectContaining({ name: 'Draft Visitor' }), 'private',
  )
  const pendingForm = renderApp().form
  expect(pendingForm.find((node) => node.props.type === 'submit')?.props.disabled).toBe(true)
  expect(pendingForm.some((node) => node.props.role === 'alert')).toBe(false)
})

it.each([
  ['en', 'Reconnecting to "resume-room"…', 'Choose another room'],
  ['ja', 'ルーム「resume-room」に再接続中…', '別のルームを選ぶ'],
  ['zh-CN', '正在重新连接到房间「resume-room」…', '选择其他房间'],
  ['zh-TW', '正在重新連線到房間「resume-room」…', '選擇其他房間'],
] as const)('shows the saved room and allows switching during reconnect in %s', (locale, message, label) => {
  setLocale(locale)
  resumeJoin.mockImplementationOnce(() => {
    session.phase = 'joining'
    return new Promise(() => {})
  })
  expect(initialize('')).toEqual([])
  expect(resumeJoin).toHaveBeenCalledWith(resume, profile)
  const { app } = renderApp()
  expect(app.find((node) => node.props.class === 'resume-message')?.props.children).toBe(message)
  const switchRoom = app.find((node) => node.type === 'button' && node.props.children === label)
  expect(switchRoom).toBeDefined()
  const click = switchRoom?.props.onClick as () => void
  click()
  expect(session.cancelResumeJoin).toHaveBeenCalledOnce()
  const switched = renderApp()
  expect(switched.form.some((node) => node.props.id === 'join-room')).toBe(true)
  expect(switched.app.some((node) => node.props.class === 'resume-message')).toBe(false)
  expect(session.phase).toBe('joining')
  session.phase = 'error'
  session.error = 'Connection failed'
  expect(retryButton(renderApp().form)).toBeUndefined()
})

it('clears the retry when a manual join fails after a failed resume', () => {
  setLocale('en')
  initialize('')
  session.phase = 'error'
  session.error = 'Resume failed'
  renderApp()
  const { form } = renderApp()
  expect(retryButton(form)).toBeDefined()
  session.join.mockImplementationOnce(() => {
    session.phase = 'error'
    session.error = 'Connection failed'
  })
  const submit = form.find((node) => node.type === 'form')?.props.onSubmit as (event: unknown) => void
  submit({ preventDefault() {} })
  expect(session.join).toHaveBeenCalledOnce()
  const failedForm = renderApp().form
  expect(failedForm.find((node) => node.props.role === 'alert')?.props.children).toBe('Could not join the room. Try joining again.')
  expect(retryButton(failedForm)).toBeUndefined()
})


it('opens the controls preview without joining and preserves the join draft on return', () => {
  const form = initialize('?room=friend-room')
  const room = form.find((node) => node.props.id === 'join-room')
  const name = form.find((node) => node.type === 'input' && node.props.maxLength === 40)
  const edit = (field: VNode<Props> | undefined, value: string) => {
    const onInput = field?.props.onInput as (event: { target: { value: string } }) => void
    onInput({ target: { value } })
  }
  edit(room, 'draft-room')
  edit(name, 'Draft Visitor')

  const action = form.find((node) => node.props.children === t('preview.open'))
  expect(action?.props.type).toBe('button')
  const open = action?.props.onClick as () => void
  open()
  const opened = renderApp()
  expect(opened.form[0].props.hidden).toBe(true)
  expect(session.join).not.toHaveBeenCalled()
  expect(resumeJoin).not.toHaveBeenCalled()

  const preview = opened.app.find((node) => node.type === ControlsPreview)
  const exit = preview?.props.onExit as () => void
  exit()
  const returned = renderApp()
  expect(returned.form[0].props.hidden).toBe(false)
  expect(returned.form.find((node) => node.props.id === 'join-room')?.props.value).toBe('draft-room')
  expect(returned.form.find((node) => node.type === 'input' && node.props.maxLength === 40)?.props.value).toBe('Draft Visitor')
})

it.each([
  ['en', 'Retry preview', 'Back to join form', 'The 3D preview couldn’t start. Try again, or return to the join form if it still won’t start.'],
  ['ja', 'プレビューを再試行', '参加フォームに戻る', '3Dプレビューを開始できませんでした。再試行しても開始できない場合は、参加フォームに戻れます。'],
  ['zh-CN', '重试预览', '返回加入表单', '无法启动 3D 预览。请重试，如果仍无法启动，可以返回加入表单。'],
  ['zh-TW', '重試預覽', '返回加入表單', '無法啟動 3D 預覽。請重試，如果仍無法啟動，可以返回加入表單。'],
] as const)('recovers from a failed controls preview in %s', (locale, retry, exit, error) => {
  setLocale(locale)
  const open = openPreview()
  const failed = mockWorld(true)
  const recovered = mockWorld(false)
  createWorld.mockReturnValueOnce(failed).mockReturnValueOnce(recovered)
  open.render()
  const failure = open.render()
  expect(failure.find((node) => node.props.role === 'alert')?.props.children).toBe(error)
  expect(retryButton(failure, exit)?.props.type).toBe('button')
  expect(open.exitFocus).toHaveBeenCalledOnce()
  expect(failed.dispose).toHaveBeenCalledOnce()
  clickButton(failure, retry)
  open.render()
  expect(recovered.start).toHaveBeenCalledOnce()
  expect(open.canvasFocus).toHaveBeenCalledOnce()
  expect(open.render().some((node) => node.props.role === 'alert')).toBe(false)
  open.unmount()
  expect(recovered.dispose).toHaveBeenCalledOnce()
  expect(failed.dispose).toHaveBeenCalledOnce()
})

it.each([
  ['en', 'Back to join form', "3D can't start on this device, so here is a summary of the controls instead.", 'hardware acceleration'],
  ['ja', '参加フォームに戻る', 'この端末では3Dを開始できないため、操作方法の一覧を表示しています。', 'ハードウェアアクセラレーション'],
  ['zh-CN', '返回加入表单', '此设备无法启动 3D，因此改为显示操作说明。', '硬件加速'],
  ['zh-TW', '返回加入表單', '此裝置無法啟動 3D，因此改為顯示操作說明。', '硬體加速'],
] as const)('shows static controls instead of a 3D preview when WebGL is already known to be unavailable in %s', (locale, exit, alert, help) => {
  setLocale(locale)
  session.errorCode = 'renderer'
  const open = openPreview()
  const nodes = open.render()
  expect(createWorld).not.toHaveBeenCalled()
  expect(nodes.some((node) => node.type === 'canvas')).toBe(false)
  expect(nodes.find((node) => node.props.role === 'alert')?.props.children).toBe(alert)
  expect(nodes.some((node) => typeof node.props.children === 'string' && node.props.children.includes(help))).toBe(true)
  expect(nodes.some((node) => node.props.children === t('preview.desktop'))).toBe(true)
  expect(nodes.some((node) => node.props.children === t('preview.touch'))).toBe(true)
  expect(nodes.some((node) => node.props.children === t('preview.retry'))).toBe(false)
  expect(open.exitFocus).toHaveBeenCalledOnce()
  clickButton(nodes, exit)
  open.unmount()
  const returned = renderApp()
  expect(returned.form[0].props.hidden).toBe(false)
  expect(returned.app.some((node) => node.type === ControlsPreview)).toBe(false)
})

it('returns to the join form after the controls preview fails again', () => {
  setLocale('en')
  const open = openPreview()
  const first = mockWorld(true)
  const second = mockWorld(true)
  createWorld.mockReturnValueOnce(first).mockReturnValueOnce(second)
  open.render()
  clickButton(open.render(), 'Retry preview')
  open.render()
  const failure = open.render()
  expect(failure.some((node) => node.props.role === 'alert')).toBe(true)
  expect(second.dispose).toHaveBeenCalledOnce()
  expect(open.exitFocus).toHaveBeenCalledTimes(2)
  expect(open.canvasFocus).not.toHaveBeenCalled()
  clickButton(failure, 'Back to join form')
  open.unmount()
  const returned = renderApp()
  expect(returned.form[0].props.hidden).toBe(false)
  expect(returned.app.some((node) => node.type === ControlsPreview)).toBe(false)
  expect(second.dispose).toHaveBeenCalledOnce()
})

function clickButton(nodes: VNode<Props>[], label: string) {
  const button = retryButton(nodes, label)
  expect(button?.props).toMatchObject({ type: 'button', onClick: expect.any(Function) })
  expect(button?.props.disabled).toBeFalsy()
  expect(button?.props.tabIndex).toBeUndefined()
  const click = button?.props.onClick as () => void
  click()
}

function mockWorld(fails: boolean) {
  return {
    start: vi.fn(() => { if (fails) throw new Error('Renderer failed') }),
    dispose: vi.fn(),
  }
}

function openPreview() {
  clickButton(initialize('?room=friend-room'), t('preview.open'))
  const preview = renderApp().app.find((node) => node.type === ControlsPreview) as
    VNode<Parameters<typeof ControlsPreview>[0]>
  const canvasFocus = vi.fn()
  const exitFocus = vi.fn()
  const cleanups: Array<() => void> = []
  return {
    canvasFocus,
    exitFocus,
    render() {
      hooks = previewHooks
      hookIndex = 0
      const nodes = walk(ControlsPreview(preview.props))
      for (const [node, focus] of [
        [nodes.find((node) => node.type === 'canvas'), canvasFocus],
        [retryButton(nodes, t('preview.exit')), exitFocus],
      ] as const) {
        const ref = node?.ref as { current: unknown } | undefined
        if (ref) ref.current = { focus }
      }
      for (const effect of effects.splice(0)) {
        const cleanup = effect()
        if (cleanup) cleanups.push(cleanup)
      }
      return nodes
    },
    unmount() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
  }
}
