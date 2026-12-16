import { describe, expect, it } from 'vitest'
import { Arrival, placeBeside, TOO_CLOSE, type ArrivalPeer, type ArrivalPose, type ArrivalView } from './arrival'

const ORIGIN: ArrivalPose = { x: 0, y: 0, z: 0, ry: 0 }
const ME: ArrivalView = { ...ORIGIN, look: 0 }
const floor = () => 0
const gap = (a: ArrivalPose, b: ArrivalPose) => Math.hypot(a.x - b.x, a.z - b.z)
const at = (id: string, pose: Partial<ArrivalPose> = {}): ArrivalPeer => ({ ...ORIGIN, ...pose, id })

/** Runs everyone's arrival together, `lag` ticks of 250 ms behind each other's positions. */
function arrive(people: { id: string; joins: number }[], lag = 1, ticks = 120) {
  const poses = new Map(people.map((p) => [p.id, { ...ME }]))
  const history: Map<string, ArrivalPose>[] = []
  const arrivals = new Map<string, Arrival | null>()
  const moves = new Map(people.map((p) => [p.id, 0]))
  for (let t = 0; t < ticks; t += 1) {
    history.push(new Map([...poses].map(([id, p]) => [id, { ...p }])))
    const known = history[Math.max(0, t - lag)]
    for (const { id, joins } of people) {
      if (t < joins) continue
      if (!arrivals.has(id)) arrivals.set(id, new Arrival(id, t * 250))
      const arrival = arrivals.get(id)
      if (!arrival) continue
      const peers = people.filter((p) => p.id !== id && t - lag >= p.joins).map((p) => ({ ...known.get(p.id)!, id: p.id }))
      const me = poses.get(id)!
      const next = arrival.next(t * 250, me, peers, floor)
      if (next === 'done') arrivals.set(id, null)
      else if (next) {
        if (gap(next, me) > 0) moves.set(id, moves.get(id)! + 1)
        poses.set(id, next)
      }
    }
  }
  return { poses, moves }
}

describe('placeBeside', () => {
  it('stands at talking distance, facing the person', () => {
    const friend = at('a', { x: 3, z: -2, ry: 1 })
    const place = placeBeside(friend, [friend], floor)!
    expect(gap(place, friend)).toBeCloseTo(2.2)
    expect(place.x + Math.sin(place.ry) * 2.2).toBeCloseTo(friend.x)
    expect(place.z + Math.cos(place.ry) * 2.2).toBeCloseTo(friend.z)
  })

  it('makes a triangle with two people, not a row', () => {
    const friend = at('a')
    const other = { ...placeBeside(friend, [friend], floor)!, id: 'b' }
    const third = placeBeside(friend, [friend, other], floor)!
    expect(gap(third, friend)).toBeCloseTo(2.2)
    expect(gap(third, other)).toBeCloseTo(2.2)
  })

  it('skips places that are taken, or on another floor', () => {
    const friend = at('a')
    const first = placeBeside(friend, [friend], floor)!
    const second = placeBeside(friend, [friend, { ...first, id: 'b' }], floor)!
    expect(gap(second, first)).toBeGreaterThan(1.3)
    const wall = placeBeside(friend, [friend], (x) => (x > 0 ? 3 : 0))!
    expect(wall.x).toBeLessThanOrEqual(0)
    expect(placeBeside(friend, [friend], () => null)).toBeNull()
  })
})

describe('Arrival', () => {
  it('moves the newcomer, not the one who was there long before', () => {
    const { poses, moves } = arrive([{ id: 'z-host', joins: 0 }, { id: 'a-guest', joins: 125 }], 1, 160)
    expect(moves.get('z-host')).toBe(0)
    expect(moves.get('a-guest')).toBe(1)
    expect(gap(poses.get('z-host')!, poses.get('a-guest')!)).toBeCloseTo(2.2)
  })

  it.each([0, 1, 4, 7])('spreads people who arrive together (positions %i ticks late)', (lag) => {
    for (const ids of [['a', 'b', 'c'], ['c', 'a', 'b'], ['b', 'c', 'a']]) {
      for (const joins of [[0, 0, 0], [0, 6, 7], [0, 10, 30]]) {
        const { poses } = arrive(ids.map((id, i) => ({ id, joins: joins[i] })), lag)
        const [a, b, c] = ids.map((id) => poses.get(id)!)
        for (const d of [gap(a, b), gap(a, c), gap(b, c)]) expect(d).toBeGreaterThanOrEqual(TOO_CLOSE)
      }
    }
  })

  it('comes to friends who are far away', () => {
    const friend = at('a', { x: 40, z: 5 })
    const place = new Arrival('b', 0).next(0, ME, [friend], floor) as ArrivalPose
    expect(gap(place, friend)).toBeCloseTo(2.2)
  })

  it('only turns to friends who are already at a good distance', () => {
    const arrival = new Arrival('b', 0)
    expect(arrival.next(0, ME, [at('a', { x: 3 })], floor)).toMatchObject({ ...ORIGIN, ry: Math.PI / 2 })
    const turned = { ...ME, ry: Math.PI / 2, look: Math.PI * 1.5 + 0.5 }
    expect(arrival.next(250, turned, [at('a', { x: 4 })], floor)).toBeNull()
  })

  it('turns from the first friend to both when another one settles', () => {
    for (const x of [-2, 2]) {
      const arrival = new Arrival('c', 0)
      const ahead = at('a', { z: 2.2 })
      const one = arrival.next(0, ME, [ahead], floor) as ArrivalView
      const both = arrival.next(250, one, [ahead, at('b', { x, z: 1.1 })], floor) as ArrivalView
      expect(both.ry).toBeCloseTo(Math.atan2(x, 3.3))
      expect(both.look).toBeCloseTo(both.ry + Math.PI)
    }
  })

  it('lets go as soon as the newcomer walks or looks around', () => {
    const walked = new Arrival('b', 0)
    walked.next(0, ME, [], floor)
    expect(walked.next(250, { ...ME, x: 0.5 }, [at('a')], floor)).toBe('done')
    const looked = new Arrival('b', 0)
    looked.next(0, ME, [], floor)
    expect(looked.next(250, { ...ME, look: 0.2 }, [at('a')], floor)).toBe('done')
  })

  it('ends after settling, so a friend may walk up close', () => {
    const arrival = new Arrival('b', 0)
    const settled = arrival.next(0, ME, [at('a', { x: 3 })], floor) as ArrivalView
    expect(arrival.next(4_500, settled, [at('a', { x: 2 })], floor)).toBeNull()
    expect(arrival.next(5_500, settled, [at('a', { x: 0.5 })], floor)).toBe('done')
  })

  it('ends when nobody comes', () => {
    const arrival = new Arrival('b', 0)
    expect(arrival.next(0, ME, [], floor)).toBeNull()
    expect(arrival.next(30_001, ME, [at('a')], floor)).toBe('done')
  })
})
