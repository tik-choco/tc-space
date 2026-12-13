import { describe, expect, it } from 'vitest'
import { createRoomState, goTo, loadRoomState, placeAt, ROOM_STORAGE_KEY, saveRoomState, SPOTS, stepRoom, waitHere } from './room'

describe('room', () => {
  it('walks at character scale and arrives exactly at each spot', () => {
    let room = goTo(createRoomState(), 'lamp')
    expect(room).toMatchObject({ status: 'walking', spot: null, target: 'lamp' })
    const first = stepRoom(room, 0.05)
    expect(Math.hypot(first.x - room.x, first.z - room.z)).toBeCloseTo(0.035)
    for (let i = 0; i < 40; i += 1) room = stepRoom(room, 0.1)
    expect(room).toMatchObject({ x: SPOTS.lamp.x, z: SPOTS.lamp.z, status: 'waiting', spot: 'lamp', target: null })
    expect(goTo(room, 'lamp')).toEqual(room)
    room = goTo(room, 'seat')
    for (let i = 0; i < 40; i += 1) room = stepRoom(room, 0.1)
    expect(room).toEqual(createRoomState())
  })

  it('puts the resident at a shared place at once, also in the middle of a walk', () => {
    const walking = stepRoom(goTo(createRoomState('mochi'), 'lamp'), 0.1)
    expect(placeAt(walking, 'seat')).toEqual(createRoomState('mochi'))
  })

  it('clamps large steps and stops at the current coordinates', () => {
    const walking = goTo(createRoomState(), 'lamp')
    expect(stepRoom(walking, 1e6)).toEqual(stepRoom(walking, 0.1))
    for (const delta of [0, -1, NaN, Infinity]) expect(stepRoom(walking, delta)).toBe(walking)
    const moving = stepRoom(walking, 0.1)
    const stopped = waitHere(moving)
    expect(stopped).toEqual({ ...moving, status: 'waiting', target: null })
    expect(stepRoom(stopped, 0.1)).toBe(stopped)
  })

  it('restores a walking resident as waiting in place', () => {
    const walking = stepRoom(goTo(createRoomState('town-character'), 'lamp'), 0.1)
    const stored = new Map<string, string>()
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value) },
    }
    saveRoomState(walking, storage)
    const { residentId, x, z } = walking
    expect(JSON.parse(stored.get(ROOM_STORAGE_KEY)!)).toEqual({ v: 1, residentId, spot: null, x, z })
    expect(loadRoomState(storage)).toEqual(waitHere(walking))
    saveRoomState(createRoomState(), storage)
    expect(loadRoomState(storage)).toEqual(createRoomState())
  })

  it('ignores malformed, unsupported, or out-of-bounds storage', () => {
    const valid = { v: 1, residentId: 'town-character', spot: null, x: 0, z: 0 }
    for (const value of ['{', 'null', '[]', '{"v":1,"residentId":"a","spot":null,"x":1e999,"z":0}', ...[
      { v: 2 }, { residentId: '' }, { spot: 'table' }, { x: -2.01 }, { z: '0' },
    ].map((bad) => JSON.stringify({ ...valid, ...bad }))]) {
      expect(loadRoomState({ getItem: () => value, setItem: () => {} })).toBeNull()
    }
    const blocked = () => { throw new Error('Storage disabled') }
    expect(loadRoomState({ getItem: blocked, setItem: blocked })).toBeNull()
    expect(() => saveRoomState(createRoomState(), { getItem: blocked, setItem: blocked })).not.toThrow()
  })
})
