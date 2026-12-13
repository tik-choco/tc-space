import { isCompanionToken, normalizeCompanionAddress } from './client'

export const COMPANION_STORAGE_KEY = 'tc-vrsns2:companion-v1'
export type CompanionConnection = { v: 1, address: string, token: string }
type ConnectionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function loadCompanionConnection(storage?: ConnectionStorage): CompanionConnection | null {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(COMPANION_STORAGE_KEY)
    if (!raw || raw.length > 4096) return null
    const saved = JSON.parse(raw)
    if (saved?.v !== 1 || typeof saved.address !== 'string' || !isCompanionToken(saved.token)) return null
    const address = normalizeCompanionAddress(saved.address)
    return address ? { v: 1, address, token: saved.token } : null
  } catch {
    return null
  }
}

export function saveCompanionConnection(connection: CompanionConnection, storage?: ConnectionStorage): void {
  try {
    const address = normalizeCompanionAddress(connection.address)
    if (connection.v !== 1 || !address || !isCompanionToken(connection.token)) return
    const { token } = connection
    const target = storage ?? globalThis.localStorage
    target?.setItem(COMPANION_STORAGE_KEY, JSON.stringify({ v: 1, address, token }))
  } catch {
    return
  }
}

export function clearCompanionConnection(storage?: ConnectionStorage): void {
  try {
    const target = storage ?? globalThis.localStorage
    target?.removeItem(COMPANION_STORAGE_KEY)
  } catch {
    return
  }
}
