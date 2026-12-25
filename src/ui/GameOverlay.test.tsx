import { isValidElement, toChildArray, type ComponentChildren, type VNode } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getLocale, setLocale } from '../i18n'
import { CopyInviteButton } from './CopyInviteButton'
import { GameOverlay } from './GameOverlay'
import type { GameOverlayProps } from './uiContract'

vi.mock('preact/hooks', async (importOriginal) => ({
  ...await importOriginal<typeof import('preact/hooks')>(),
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const index = stateIndex++
    if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
    return [state[index], (value: unknown) => { state[index] = value }]
  },
}))

let stateIndex = 0
const state: unknown[] = []
const initialLocale = getLocale()

beforeEach(() => {
  state.length = 0
  setLocale('en')
})

afterEach(() => {
  setLocale(initialLocale)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const inviteUrl = 'https://example.test/?room=plaza'
const session = {
  inviteUrl,
  worldPolicy: 'owner',
  ownPlacedCount: 0,
  micState: 'off',
  voice: { rows: [], selfSpeaking: false, blocked: false, setVolume: vi.fn(), setMuted: vi.fn(), muteAll: vi.fn(), resume: vi.fn() },
}

type ElementProps = {
  children?: ComponentChildren
  class?: string
  inviteUrl: string
  label?: 'room.copyInvite'
  onSelectInvite: () => void
  onClick: () => void | Promise<void>
}

function elements(children: ComponentChildren): VNode<ElementProps>[] {
  return toChildArray(children).filter(isValidElement) as VNode<ElementProps>[]
}

function roomHint(peerCount: number, showFriendInvite = false) {
  stateIndex = 0
  const overlay = GameOverlay({ ...session, peerCount, showFriendInvite } as unknown as GameOverlayProps)
  return elements(overlay.props.children).find((element) => element.props.class === 'hud-pill room-empty-hint')
}

it('shows the invite hint while alone and hides it when peers join', () => {
  const hint = roomHint(0)
  expect(elements(hint?.props.children)[0]?.props.children).toBe('You’re alone in this room. Invite a friend to join you.')
  expect(roomHint(1)).toBeUndefined()
  expect(roomHint(2)).toBeUndefined()
})

it('keeps the friend invite visible with peers present and copies through the shared button', async () => {
  vi.useFakeTimers()
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const children = elements(roomHint(1, true)?.props.children)
  expect(children.some((element) => element.type === 'span')).toBe(false)
  const invite = children.find((element) => element.type === CopyInviteButton)
  expect(invite?.props.inviteUrl).toBe(inviteUrl)
  const buttonStateIndex = stateIndex
  const button = CopyInviteButton(invite!.props)
  expect(button.props['aria-label']).toBe('Copy invite link')
  await button.props.onClick()
  expect(writeText).toHaveBeenCalledWith(inviteUrl)
  stateIndex = buttonStateIndex
  expect(CopyInviteButton(invite!.props).props['aria-label']).toBe('Copied!')
})

it.each(['rejected', 'unavailable'])('replaces copying when clipboard access is %s', async (access) => {
  const writeText = vi.fn().mockRejectedValue(new Error('Clipboard permission denied'))
  vi.stubGlobal('navigator', access === 'rejected' ? { clipboard: { writeText } } : {})
  const onSelectInvite = vi.fn()
  const props = { inviteUrl, onSelectInvite }

  stateIndex = 0
  await CopyInviteButton(props).props.onClick()
  expect(onSelectInvite).not.toHaveBeenCalled()

  stateIndex = 0
  const fallback = CopyInviteButton(props)
  expect(fallback.props['aria-label']).toBe('Select invite link')
  fallback.props.onClick()
  expect(onSelectInvite).toHaveBeenCalledOnce()
  expect(writeText).toHaveBeenCalledTimes(access === 'rejected' ? 1 : 0)
})

it('keeps the hint dismissed for the room visit', () => {
  const close = elements(roomHint(0)?.props.children).find((element) => element.type === 'button')
  close!.props.onClick()
  expect(roomHint(0)).toBeUndefined()
})
