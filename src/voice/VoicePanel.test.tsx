import { isValidElement, toChildArray, type ComponentChildren, type VNode } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getLocale, setLocale } from '../i18n'
import { VoicePanel } from './VoicePanel'
import type { VoiceRow, VoiceUi } from './types'

vi.mock('preact/hooks', async (importOriginal) => ({
  ...await importOriginal<typeof import('preact/hooks')>(),
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, () => {}],
}))

type P = {
  children?: ComponentChildren
  class?: string
  type?: string
  role?: string
  onClick?: () => void
  onInput?: (e: { currentTarget: { value: string } }) => void
  onKeyDown?: (e: { key: string; stopPropagation: () => void; preventDefault: () => void }) => void
  [attr: string]: unknown
}

const initialLocale = getLocale()
beforeEach(() => setLocale('en'))
afterEach(() => setLocale(initialLocale))

function all(node: ComponentChildren, out: VNode<P>[] = []): VNode<P>[] {
  for (const child of toChildArray(node)) {
    if (!isValidElement(child)) continue
    const v = child as VNode<P>
    out.push(v)
    all(v.props.children, out)
  }
  return out
}

const row = (id: string, patch: Partial<VoiceRow> = {}): VoiceRow => ({
  id, name: id.toUpperCase(), color: '#f00', speaking: false, volume: 1, muted: false, hasVoice: true, ...patch,
})

function render(rows: VoiceRow[], extra: Partial<VoiceUi> = {}, micState: 'on' | 'off' = 'off') {
  const voice: VoiceUi = {
    rows, selfSpeaking: false, blocked: false,
    setVolume: vi.fn(), setMuted: vi.fn(), muteAll: vi.fn(), resume: vi.fn(),
    ...extra,
  }
  const onClose = vi.fn()
  const tree = VoicePanel({ voice, micState, selfName: 'Me', selfColor: '#0f0', onClose, onFocusChange: vi.fn() })
  return { voice, onClose, nodes: all(tree as ComponentChildren), tree: tree as VNode<P> }
}

it('lists every peer with stable hooks and speaking attribute', () => {
  const { nodes } = render([row('a'), row('b', { speaking: true })])
  const rows = nodes.filter((n) => n.props['data-peer-id'] !== undefined)
  expect(rows.map((r) => r.props['data-peer-id'])).toEqual(['a', 'b'])
  expect(rows.map((r) => r.props['data-speaking'])).toEqual(['false', 'true'])
  expect(nodes.filter((n) => n.type === 'ul' && n.props.class === 'voice-list')).toHaveLength(1)
  expect(nodes.some((n) => n.props['data-self'] === 'true')).toBe(true)
})

it('slider is 0-200 % and reports volume as a fraction', () => {
  const { nodes, voice } = render([row('a', { volume: 1.25 })])
  const slider = nodes.find((n) => n.type === 'input' && n.props.type === 'range')!
  expect(slider.props.min).toBe(0)
  expect(slider.props.max).toBe(200)
  expect(slider.props.value).toBe(125)
  slider.props.onInput!({ currentTarget: { value: '50' } })
  expect(voice.setVolume).toHaveBeenCalledWith('a', 0.5)
})

it('mute button exposes aria-pressed and toggles', () => {
  const { nodes, voice } = render([row('a'), row('b', { muted: true })])
  const buttons = nodes.filter((n) => n.type === 'button' && n.props['aria-pressed'] !== undefined && n.props['aria-label'])
  expect(buttons.map((b) => b.props['aria-pressed'])).toEqual([false, true])
  buttons[0].props.onClick!()
  expect(voice.setMuted).toHaveBeenCalledWith('a', true)
  buttons[1].props.onClick!()
  expect(voice.setMuted).toHaveBeenCalledWith('b', false)
})

it('mute everyone flips to unmute everyone once all are muted', () => {
  const first = render([row('a'), row('b', { muted: true })])
  const btn = first.nodes.find((n) => n.type === 'button' && n.props.class === 'voice-btn')!
  btn.props.onClick!()
  expect(first.voice.muteAll).toHaveBeenCalledWith(true)
  const second = render([row('a', { muted: true }), row('b', { muted: true })])
  second.nodes.find((n) => n.type === 'button' && n.props.class === 'voice-btn')!.props.onClick!()
  expect(second.voice.muteAll).toHaveBeenCalledWith(false)
})

it('keeps keys away from the game and closes on Escape', () => {
  const { tree, onClose } = render([row('a')])
  const stop = vi.fn()
  tree.props.onKeyDown!({ key: 'v', stopPropagation: stop, preventDefault: vi.fn() })
  expect(stop).toHaveBeenCalledTimes(1)
  expect(onClose).not.toHaveBeenCalled()
  tree.props.onKeyDown!({ key: 'Escape', stopPropagation: stop, preventDefault: vi.fn() })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('own row shows speaking and mic state', () => {
  const idle = render([], { selfSpeaking: false }, 'on')
  const self = (r: ReturnType<typeof render>) => r.nodes.find((n) => n.props['data-self'] === 'true')!
  expect(self(idle).props['data-speaking']).toBe('false')
  const talking = render([], { selfSpeaking: true }, 'on')
  expect(self(talking).props['data-speaking']).toBe('true')
})
