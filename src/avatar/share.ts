import { classifyAvatarUsage, readVrmLicense, type AvatarUsage, type LibraryTerms } from './usage'
import type { AvatarShare } from '../shared/types'

export type ShareDeps = {
  /** Null indicates no matching record. Undefined indicates a failed lookup. */
  libraryTerms: (checksum: string) => Promise<LibraryTerms | null | undefined>
  /** Verified bytes of a library model (null = not available). */
  libraryBytes: (checksum: string) => Promise<Uint8Array | null>
  /** Publishes licensed bytes for peers and returns their CID. */
  publish: (name: string, bytes: Uint8Array) => Promise<string>
  sha256: (bytes: Uint8Array) => Promise<string>
}

export type AvatarReport = {
  usage: AvatarUsage
  fallback: { bytes: Uint8Array; credit?: string } | null
}

type UsageDeps = Pick<ShareDeps, 'libraryTerms' | 'sha256'>

export async function inspectAvatarUsage(bytes: Uint8Array, deps: UsageDeps, checksum?: string): Promise<AvatarUsage> {
  const vrm = readVrmLicense(bytes)
  try {
    const library = await deps.libraryTerms(checksum ?? await deps.sha256(bytes))
    if (library !== undefined) return classifyAvatarUsage({ vrm, library })
  } catch {
    // A failed lookup might conceal a restriction from the library.
  }
  return { ...classifyAvatarUsage({ vrm }), distribution: 'unknown' }
}

/** Checks the library fallback once, including the fallback's own permissions. */
export async function inspectAvatar(bytes: Uint8Array, deps: Pick<ShareDeps, 'libraryTerms' | 'libraryBytes' | 'sha256'>): Promise<AvatarReport> {
  let checksum: string
  try {
    checksum = await deps.sha256(bytes)
  } catch {
    return { usage: { ...classifyAvatarUsage({ vrm: readVrmLicense(bytes) }), distribution: 'unknown' }, fallback: null }
  }
  const usage = await inspectAvatarUsage(bytes, deps, checksum)
  const fallbackChecksum = usage.library?.fallbackModelChecksum
  if (!fallbackChecksum || fallbackChecksum === checksum) return { usage, fallback: null }
  try {
    const fallbackBytes = await deps.libraryBytes(fallbackChecksum)
    if (fallbackBytes) {
      const fallbackUsage = await inspectAvatarUsage(fallbackBytes, deps, fallbackChecksum)
      if (fallbackUsage.distribution === 'distributable') {
        return { usage, fallback: { bytes: fallbackBytes, credit: fallbackUsage.credit } }
      }
    }
  } catch {
    // The fallback may have been removed or its data might be unreadable.
  }
  return { usage, fallback: null }
}

export const privateAvatarId = (checksum: string): string => `local-avatar:${checksum}`
export const isPrivateAvatarId = (cid: string): boolean => cid.startsWith('local-avatar:')

export async function resolveAvatarShare(
  cid: string, bytes: Uint8Array, report: AvatarReport, publish: ShareDeps['publish'],
): Promise<AvatarShare> {
  const { usage, fallback } = report
  const share: AvatarShare = { cid, distribution: usage.distribution }
  if (usage.selfUse !== 'allow') return share
  try {
    if (usage.distribution === 'distributable') {
      const sharedCid = isPrivateAvatarId(cid) ? await publish('Avatar', bytes) : cid
      return { ...share, sharedCid, ...(usage.credit ? { credit: usage.credit } : {}) }
    }
    if (fallback) {
      const fallbackCid = await publish('Fallback avatar', fallback.bytes)
      return { ...share, fallbackCid, ...(fallback.credit ? { credit: fallback.credit } : {}) }
    }
  } catch {
    return { cid, distribution: usage.distribution === 'distributable' ? 'unknown' : usage.distribution }
  }
  return share
}
