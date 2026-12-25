import { isValidElement, toChildArray, type ComponentChildren, type VNode } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getLocale, setLocale, t } from '../i18n'
import { JoinScreen } from './JoinScreen'

vi.mock('preact/hooks', async (importOriginal) => ({
  ...await importOriginal<typeof import('preact/hooks')>(),
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === 'function' ? initial() : initial, () => {}],
}))

const initialLocale = getLocale()

beforeEach(() => setLocale('en'))
afterEach(() => setLocale(initialLocale))

type Props = Record<string, unknown> & { children?: ComponentChildren }

function walk(node: ComponentChildren): VNode<Props>[] {
  return toChildArray(node)
    .filter(isValidElement)
    .flatMap((element) => {
      const vnode = element as VNode<Props>
      return [vnode, ...walk(vnode.props.children)]
    })
}

function render(initialRoomId = 'plaza') {
  return walk(
    JoinScreen({
      busy: false,
      error: null,
      errorCode: null,
      initialProfile: { name: 'Ada', color: '#ff0000' } as never,
      initialRoomId,
      discoveredRooms: [],
      onJoin: () => {},
    }),
  )
}

it.each(['en', 'ja', 'zh-CN', 'zh-TW'] as const)('describes the room input in %s', (locale) => {
  setLocale(locale)
  for (const roomId of ['friend-room', 'bad room!']) {
    const invalid = roomId === 'bad room!'
    const nodes = render(roomId)
    const input = nodes.find((node) => node.type === 'input' && node.props.value === roomId)!
    const descriptions = (input.props['aria-describedby'] as string)
      .split(' ')
      .map((id) => nodes.find((node) => node.props.id === id)?.props.children)

    expect(input.props['aria-invalid']).toBe(invalid)
    expect(descriptions).toEqual([
      t('join.roomChoice'),
      t(invalid ? 'join.roomInvalid' : 'join.roomHint'),
    ])
  }
})

it.each([
  ['en', 'Room visibility', 'Join by invite link or room ID', 'Listed in public rooms'],
  ['ja', 'ルームの表示設定', '招待リンクまたはルームIDで参加', '公開ルーム一覧に表示'],
  ['zh-CN', '房间可见性', '通过邀请链接或房间 ID 加入', '在公开房间列表中显示'],
  ['zh-TW', '房間可見性', '透過邀請連結或房間 ID 加入', '在公開房間列表中顯示'],
] as const)('labels both room visibility choices in %s', (locale, legend, privateLabel, publicLabel) => {
  setLocale(locale)
  const group = render().find((node) => node.type === 'fieldset')!
  const nodes = walk(group.props.children)
  expect(nodes.find((node) => node.type === 'legend')?.props.children).toBe(legend)

  const choices = nodes.filter((node) => node.type === 'label')
  expect(choices).toHaveLength(2)
  for (const [index, value, label] of [[0, 'private', privateLabel], [1, 'public', publicLabel]] as const) {
    const contents = walk(choices[index].props.children)
    expect(contents.find((node) => node.type === 'input')?.props).toMatchObject({
      type: 'radio',
      name: 'visibility',
      value,
      checked: value === 'private',
    })
    expect(contents.find((node) => node.type === 'span')?.props.children).toBe(label)
  }
})
