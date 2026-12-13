import { goTo, isSpotId, placeAt, stepRoom, waitHere, type RoomState, type SpotId } from './room'

export type ResidentCommand = { v: 1; type: 'goto'; spot: SpotId } | { v: 1; type: 'wait' }

export type ResidentSnapshot = {
  v: 1
  residentId: string
  status: RoomState['status']
  spot: SpotId | null
  target: SpotId | null
  position: { x: number; z: number }
  view: 'ar' | 'xr' | 'simple' | 'idle'
  tracking: boolean
}

export interface ResidentPort {
  dispatch(raw: unknown): boolean
  snapshot(): ResidentSnapshot
  subscribe(cb: (snapshot: ResidentSnapshot) => void): () => void
}

function parseCommand(raw: unknown): ResidentCommand | null {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const { v, type, spot } = raw as Record<string, unknown>
    const keys = Reflect.ownKeys(raw)
    if (v !== 1 || !keys.includes('v') || !keys.includes('type')) return null
    if (type === 'goto' && keys.length === 3 && keys.includes('spot') && isSpotId(spot)) return { v, type, spot }
    if (type === 'wait' && keys.length === 2) return { v, type }
  } catch {
    return null
  }
  return null
}

export function createResidentController(initial: RoomState) {
  let room = initial
  let view: ResidentSnapshot['view'] = 'idle'
  let tracking = false
  const listeners = new Set<(snapshot: ResidentSnapshot) => void>()

  const snapshot = (): ResidentSnapshot => {
    const { residentId, status, spot, target, x, z } = room
    return { v: 1, residentId, status, spot, target, position: { x, z }, view, tracking }
  }
  const notify = () => { for (const listener of [...listeners]) listener(snapshot()) }

  const setRoom = (next: RoomState) => {
    const previous = room
    room = next
    if (next.status !== previous.status || next.spot !== previous.spot || next.target !== previous.target ||
      next.residentId !== previous.residentId) notify()
  }

  const port: ResidentPort = {
    dispatch(raw) {
      const command = parseCommand(raw)
      if (!command) return false
      setRoom(command.type === 'goto' ? goTo(room, command.spot) : waitHere(room))
      return true
    },
    snapshot,
    subscribe(cb) {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
  }

  return {
    port,
    get room() { return room },
    selectResident(residentId: string) {
      if (residentId !== room.residentId) setRoom({ ...room, residentId })
    },
    place(spot: SpotId) { setRoom(placeAt(room, spot)) },
    step(delta: number) {
      if (view === 'simple' || tracking) setRoom(stepRoom(room, delta))
      return room
    },
    setView(nextView: ResidentSnapshot['view'], tracked = false) {
      const nextTracking = (nextView === 'ar' || nextView === 'xr') && tracked
      if (nextView === view && nextTracking === tracking) return
      view = nextView
      tracking = nextTracking
      notify()
    },
  }
}
