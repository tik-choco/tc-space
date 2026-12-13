import { useEffect, useRef, useState } from 'preact/hooks'
import {
  createCompanionClient, DEFAULT_COMPANION_ADDRESS, isCompanionToken, normalizeCompanionAddress,
  type CompanionErrorCode,
} from './client'
import { clearCompanionConnection, loadCompanionConnection, saveCompanionConnection, type CompanionConnection } from './connection'
import { createCompanionSession, disconnectedCompanion, type CompanionSession } from './session'

export function useCompanion() {
  const [snapshot, setSnapshot] = useState(disconnectedCompanion)
  const [address, setAddress] = useState(DEFAULT_COMPANION_ADDRESS)
  const [token, setToken] = useState('')
  const [inputError, setInputError] = useState<CompanionErrorCode | null>(null)
  const [didDisconnect, setDidDisconnect] = useState(false)
  const current = useRef<{ session: CompanionSession, unsubscribe: () => void } | null>(null)

  const stop = () => {
    current.current?.unsubscribe()
    current.current?.session.stop()
    current.current = null
  }

  const start = (connection: CompanionConnection, saved: boolean) => {
    stop()
    const session = createCompanionSession(createCompanionClient(connection.address, connection.token))
    const unsubscribe = session.subscribe((next) => {
      if (next.state && !saved) {
        saved = true
        saveCompanionConnection(connection)
        setToken('')
      }
      setSnapshot(next)
    })
    current.current = { session, unsubscribe }
    session.start()
  }

  useEffect(() => {
    const saved = loadCompanionConnection()
    if (saved) {
      setAddress(saved.address)
      start(saved, true)
    }
    return stop
  }, [])

  const connect = () => {
    const normalized = normalizeCompanionAddress(address)
    if (!normalized || !isCompanionToken(token)) {
      setInputError(normalized ? 'invalid_token' : 'invalid_address')
      return
    }
    setInputError(null)
    setDidDisconnect(false)
    setAddress(normalized)
    start({ v: 1, address: normalized, token }, false)
  }

  const disconnect = () => {
    stop()
    clearCompanionConnection()
    setSnapshot(disconnectedCompanion)
    setToken('')
    setInputError(null)
    setDidDisconnect(true)
  }

  return {
    snapshot, session: current.current?.session, address, token, inputError, didDisconnect, connect, disconnect,
    setAddress(value: string) {
      setInputError(null)
      setAddress(value)
    },
    setToken(value: string) {
      setInputError(null)
      setToken(value)
    },
  }
}

export type CompanionUI = ReturnType<typeof useCompanion>
