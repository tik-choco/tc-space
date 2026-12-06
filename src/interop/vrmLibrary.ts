// Read-only lookup into the shared VRM model library IndexedDB — database
// `tc-vrm-viewer`, object store `models` — written by tc-vrm-viewer and
// tc-town (see tc-town's src/vrm/library.ts FileRecord). tc-vrsns2 uses this
// to resolve bytes for a tc-town-published character's `vrmChecksum` so it
// can be equipped as an avatar without re-uploading.
//
// CRITICAL: this database belongs to tc-vrm-viewer, which owns its
// schema/version. We open it with no explicit version so we never trigger an
// upgrade. If the DB doesn't exist yet, `onupgradeneeded` fires (indexedDB.open
// with no version creates it at version 1) — we abort that version-change
// transaction immediately so we don't leave behind an empty, version-1
// database that could conflict with tc-vrm-viewer's own later versioned
// open. This module never throws.

import { vrmBytesFromDataUrl } from '../storage/vrmSource.js'
import { combine, safeHttpUrl, type LibraryTerms, type Tri } from '../avatar/usage.js'

const DB_NAME = 'tc-vrm-viewer'
const STORE_NAME = 'models'

/**
 * Max VRM payload accepted anywhere along the tc-town character equip path
 * (this module's IndexedDB lookup, and the useSession.ts mist-CID fallback),
 * matching the family apps' storage-drive-inbox limit (50MB). Refuses to
 * decode/trust oversized records rather than attempting to load them.
 */
export const MAX_VRM_BYTES = 50 * 1024 * 1024

/** Rough pre-decode ceiling on a base64 dataUrl's string length, so we can
 * refuse obviously-oversized records before paying for atob() on the whole
 * string. Base64 expands bytes by 4/3; the +64 is slack for the `data:...;base64,`
 * prefix and padding. This is an estimate — the exact post-decode byteLength
 * is checked too. */
const APPROX_MAX_DATA_URL_LEN = Math.ceil((MAX_VRM_BYTES * 4) / 3) + 64

/** Subset of tc-town/tc-vrm-viewer's FileRecord that this module reads. */
interface FileRecordSubset {
  checksum: string
  dataUrl?: string
}

function isFileRecordSubset(value: unknown): value is FileRecordSubset {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return typeof r.checksum === 'string' && (r.dataUrl === undefined || typeof r.dataUrl === 'string')
}

/** Null means the library is absent. Undefined means the lookup failed. */
function openExistingDb(): Promise<IDBDatabase | null | undefined> {
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME)
    } catch (error) {
      console.warn('vrmLibrary: failed to open indexedDB', error)
      resolve(undefined)
      return
    }
    let absent = false
    let blocked = false
    request.onupgradeneeded = () => {
      // No existing DB (or a lower version than we'd create) — abort rather
      // than let this app create/version tc-vrm-viewer's database.
      absent = true
      request.transaction?.abort()
    }
    request.onsuccess = () => {
      const db = request.result
      if (blocked || !db.objectStoreNames.contains(STORE_NAME)) {
        db.close()
        resolve(null)
        return
      }
      resolve(db)
    }
    request.onerror = () => {
      // Also reached when onupgradeneeded's abort() propagates as an
      // AbortError on the open request — the DB simply doesn't exist yet.
      resolve(absent ? null : undefined)
    }
    request.onblocked = () => {
      blocked = true
      resolve(undefined)
    }
  })
}

/**
 * Reads the OPTIONAL usage fields tc-vrm-viewer may have added to a model
 * record (source, individual terms, credit, stand-in avatar). Every field is
 * optional and a record written before they existed simply yields an empty
 * result — this never rejects an old record. The record lives in a
 * foreign-writable DB, so every value is type- and length-checked.
 */
export function readLibraryTerms(record: unknown): LibraryTerms {
  const out: LibraryTerms = {}
  if (typeof record !== 'object' || record === null) return out
  const r = record as Record<string, unknown>
  const text = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, max) : undefined

  const source = r.source
  if (typeof source === 'object' && source !== null) {
    const s = source as Record<string, unknown>
    const { kind } = s
    if (kind === 'purchased' || kind === 'distributed' || kind === 'own' || kind === 'unknown') out.sourceKind = kind
    out.source = text(s.shopName, 200)
    out.sourceUrl = safeHttpUrl(s.productUrl)
  }

  const terms = r.terms
  if (typeof terms === 'object' && terms !== null) {
    const t = terms as Record<string, unknown>
    const overrides = typeof t.overrides === 'object' && t.overrides !== null ? t.overrides as Record<string, unknown> : {}
    out.termsText = text(t.note, 2000)
    out.termsUrl = safeHttpUrl(t.url)
    out.selfUse = readOverride(overrides.selfUse, t.selfUse)
    out.redistribution = readOverride(overrides.distribute, t.redistribution)
    out.commercial = readOverride(overrides.commercial, t.commercial)
    out.modification = readOverride(overrides.modify, t.modification)
  }
  out.credit = text(r.credit, 500)
  if (typeof r.fallbackModelChecksum === 'string' && CHECKSUM_RE.test(r.fallbackModelChecksum)) {
    out.fallbackModelChecksum = r.fallbackModelChecksum
  }
  for (const key of Object.keys(out) as (keyof LibraryTerms)[]) {
    if (out[key] === undefined) delete out[key]
  }
  return out
}

const CHECKSUM_RE = /^[0-9a-f]{64}$/

/** Read the v1 terms and recognize the early viewer's flat terms fields. */
function readOverride(value: unknown, draft: unknown): Tri | undefined {
  const canonical = value === 'allowed' ? 'allow' : value === 'denied' ? 'deny' : 'unknown'
  const verdict = combine(canonical, draft === 'allow' || draft === 'deny' ? draft : undefined)
  return verdict === 'unknown' ? undefined : verdict
}

function findByChecksum(db: IDBDatabase, checksum: string, requireData = true): Promise<FileRecordSubset | null | undefined> {
  return new Promise((resolve) => {
    let tx: IDBTransaction
    try {
      tx = db.transaction(STORE_NAME, 'readonly')
    } catch (error) {
      console.warn('vrmLibrary: failed to open models transaction', error)
      resolve(undefined)
      return
    }
    const request = tx.objectStore(STORE_NAME).openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        resolve(null)
        return
      }
      const record = cursor.value as unknown
      if (isFileRecordSubset(record) && record.checksum === checksum && (record.dataUrl || !requireData)) {
        resolve(record)
        return
      }
      cursor.continue()
    }
    request.onerror = () => {
      console.warn('vrmLibrary: cursor iteration failed', request.error)
      resolve(undefined)
    }
  })
}

/**
 * Resolves raw VRM bytes for a checksum from the shared tc-vrm-viewer
 * library, or null if not found, oversized, corrupt/tampered (decoded bytes
 * don't hash back to `checksum`), or any failure occurs. Never throws, never
 * creates or upgrades the database (see file header).
 */
export async function vrmBytesByChecksum(checksum: string): Promise<Uint8Array | null> {
  if (!checksum) return null
  if (typeof indexedDB === 'undefined') return null
  let db: IDBDatabase | null | undefined
  try {
    db = await openExistingDb()
    if (!db) return null
    const record = await findByChecksum(db, checksum)
    if (!record?.dataUrl) return null
    if (record.dataUrl.length > APPROX_MAX_DATA_URL_LEN) {
      console.warn('vrmLibrary: dataUrl too large, refusing to decode', checksum, record.dataUrl.length)
      return null
    }
    let bytes: Uint8Array
    try {
      bytes = vrmBytesFromDataUrl({ dataUrl: record.dataUrl })
    } catch (error) {
      console.warn('vrmLibrary: failed to decode dataUrl', error)
      return null
    }
    if (bytes.byteLength > MAX_VRM_BYTES) {
      console.warn('vrmLibrary: decoded vrm exceeds max size', checksum, bytes.byteLength)
      return null
    }
    // Belt-and-suspenders: the record came from a shared, foreign-writable
    // DB (also written by tc-vrm-viewer), so re-verify its bytes actually
    // hash to the checksum we looked it up by, mirroring the verification
    // useSession.ts does on the mist-CID fallback path.
    const actual = await sha256Hex(bytes)
    if (actual !== checksum) {
      console.warn('vrmLibrary: decoded bytes do not match the requested checksum', checksum)
      return null
    }
    return bytes
  } catch (error) {
    console.warn('vrmLibrary: lookup failed', checksum, error)
    return null
  } finally {
    db?.close()
  }
}

/**
 * Individual usage terms the shared library holds for a model checksum, or
 * null when the library is absent / has no such model. A record without any
 * of the optional fields yields `{}` (found, nothing stated). Undefined means
 * the read failed and terms could not be checked. Never creates or upgrades
 * the database and never throws.
 */
export async function libraryTermsByChecksum(checksum: string): Promise<LibraryTerms | null | undefined> {
  if (!checksum) return null
  if (typeof indexedDB === 'undefined') return null
  let db: IDBDatabase | null | undefined
  try {
    db = await openExistingDb()
    if (!db) return db
    const record = await findByChecksum(db, checksum, false)
    return record ? readLibraryTerms(record) : record
  } catch (error) {
    console.warn('vrmLibrary: terms lookup failed', checksum, error)
    return undefined
  } finally {
    db?.close()
  }
}

/**
 * sha256 hex digest — same scheme as tc-town's vrm/library.ts checksumOf.
 * Used to verify VRM bytes fetched via a mist CID against a tc-town
 * character's published `vrmChecksum` before equipping it.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
