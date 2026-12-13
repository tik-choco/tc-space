export type SpotId = 'seat' | 'lamp'

// An 80 mm marker at 1:10 scale. +X is right, +Y is up, +Z is printed down.
export const ROOM_MARKER_EDGE = 0.8
export const DEFAULT_RESIDENT_ID = 'default-resident'
export const ROOM_STORAGE_KEY = 'tc-vrsns2:real-space-v1'

export const SPOTS = {
  seat: { x: -1.1, z: 0.35, heading: 0.15 },
  lamp: { x: 1.1, z: -0.1, heading: -0.15 },
} as const

export type RoomState = {
  residentId: string
  x: number
  z: number
  status: 'waiting' | 'walking'
  spot: SpotId | null
  target: SpotId | null
}

export function isSpotId(value: unknown): value is SpotId {
  return value === 'seat' || value === 'lamp'
}

export function createRoomState(residentId = DEFAULT_RESIDENT_ID): RoomState {
  const { x, z } = SPOTS.seat
  return { residentId, x, z, status: 'waiting', spot: 'seat', target: null }
}

export function goTo(state: RoomState, target: SpotId): RoomState {
  const { x, z } = SPOTS[target]
  if (state.x === x && state.z === z) return { ...state, status: 'waiting', spot: target, target: null }
  return { ...state, status: 'walking', spot: null, target }
}

export function placeAt(state: RoomState, spot: SpotId): RoomState {
  const { x, z } = SPOTS[spot]
  return { ...state, x, z, status: 'waiting', spot, target: null }
}

export function waitHere(state: RoomState): RoomState {
  return state.status === 'waiting' ? state : { ...state, status: 'waiting', target: null }
}

export function stepRoom(state: RoomState, delta: number): RoomState {
  if (state.status !== 'walking' || !state.target || !Number.isFinite(delta) || delta <= 0) return state
  const { x, z } = SPOTS[state.target]
  const distance = Math.hypot(x - state.x, z - state.z)
  const step = 0.7 * Math.min(delta, 0.1)
  if (distance <= step) return { ...state, x, z, status: 'waiting', spot: state.target, target: null }
  const fraction = step / distance
  return { ...state, x: state.x + (x - state.x) * fraction, z: state.z + (z - state.z) * fraction }
}

type RoomStorage = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function isCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 2
}

export function loadRoomState(storage?: RoomStorage): RoomState | null {
  try {
    const raw = storage?.getItem(ROOM_STORAGE_KEY)
    if (!raw || raw.length > 1024) return null
    const record = JSON.parse(raw)
    if (record?.v !== 1 || typeof record.residentId !== 'string' || !record.residentId.trim() || record.residentId.length > 128 ||
      (record.spot !== null && !isSpotId(record.spot)) || !isCoordinate(record.x) || !isCoordinate(record.z)) return null
    const { residentId, x, z, spot } = record
    const atSpot = isSpotId(spot) && x === SPOTS[spot].x && z === SPOTS[spot].z
    return { residentId, x, z, status: 'waiting', spot: atSpot ? spot : null, target: null }
  } catch {
    return null
  }
}

export function saveRoomState(state: RoomState, storage?: RoomStorage): void {
  const { residentId, spot, x, z } = state
  try {
    storage?.setItem(ROOM_STORAGE_KEY, JSON.stringify({ v: 1, residentId, spot, x, z }))
  } catch {
    // The room can still run with storage disabled.
  }
}
