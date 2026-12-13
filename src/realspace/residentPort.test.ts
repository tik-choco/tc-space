import { expect, it, vi } from 'vitest'
import { createResidentController } from './residentPort'
import { createRoomState, SPOTS } from './room'

it('validates unknown commands and leaves the room unchanged on invalid input', () => {
  const { port } = createResidentController(createRoomState())
  const initial = port.snapshot()
  const listener = vi.fn()
  port.subscribe(listener)
  for (const raw of [null, undefined, 5, [], 'wait', { v: '1', type: 'wait' }, { v: 2, type: 'wait' },
    { v: 1, type: 'goto' }, { v: 1, type: 'goto', spot: 'door' }, { v: 1, type: 'wait', extra: true },
    Object.create({ v: 1, type: 'wait' }), { get v() { throw new Error('unreadable') } }]) {
    expect(port.dispatch(raw)).toBe(false)
  }
  expect(port.snapshot()).toEqual(initial)
  expect(listener).not.toHaveBeenCalled()
})

it('reports transitions and keeps frame updates out of subscriptions', () => {
  const controller = createResidentController(createRoomState())
  const { port } = controller
  const listener = vi.fn()
  const unsubscribe = port.subscribe(listener)
  controller.setView('ar', true)
  expect(port.dispatch({ v: 1, type: 'goto', spot: 'lamp' })).toBe(true)
  expect(listener).toHaveBeenCalledTimes(2)
  const start = port.snapshot().position
  for (let i = 0; i < 5; i += 1) controller.step(0.1)
  expect(port.snapshot().position.x).toBeGreaterThan(start.x)
  expect(listener).toHaveBeenCalledTimes(2)

  controller.setView('ar', false)
  const lost = port.snapshot()
  controller.step(0.1)
  expect(port.snapshot()).toEqual(lost)
  controller.setView('ar', true)
  expect(port.snapshot().position).toEqual(lost.position)
  for (let i = 0; i < 50; i += 1) controller.step(0.1)
  expect(listener).toHaveBeenCalledTimes(5)
  expect(listener).toHaveBeenLastCalledWith({
    v: 1, residentId: 'default-resident', status: 'waiting', spot: 'lamp', target: null,
    position: { x: SPOTS.lamp.x, z: SPOTS.lamp.z }, view: 'ar', tracking: true,
  })
  unsubscribe()
  controller.setView('simple')
  expect(listener).toHaveBeenCalledTimes(5)
  expect(port.dispatch({ v: 1, type: 'goto', spot: 'seat' })).toBe(true)
  controller.step(0.1)
  const position = port.snapshot().position
  expect(port.dispatch({ v: 1, type: 'wait' })).toBe(true)
  controller.step(0.1)
  expect(port.snapshot()).toMatchObject({ status: 'waiting', spot: null, target: null, position, view: 'simple', tracking: false })
})
