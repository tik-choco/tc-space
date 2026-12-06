// Local adapter for the VRM avatar v1 contract until the usage API is available
// in a published @tik-choco/mistseed/avatar package.
import type { AvatarDistribution } from '../shared/types'

export type { AvatarDistribution }

/** A permission that may be unstated. */
export type Tri = 'allow' | 'deny' | 'unknown'

/** The VRoid Hub "conditions of use" items, normalised across VRM 0.x and 1.0. */
export type AvatarConditions = {
  /** Who may use the model as an avatar. */
  avatarUser: 'onlyAuthor' | 'licensed' | 'everyone' | 'unknown'
  violent: Tri
  sexual: Tri
  politicalReligious: Tri
  antisocial: Tri
  /** Commercial use. VRM 0.x only states allow/deny, so the finer values are VRM 1.0 only. */
  commercial: 'deny' | 'allow' | 'personalNonProfit' | 'personalProfit' | 'corporation' | 'unknown'
  credit: 'required' | 'unnecessary' | 'unknown'
  modification: 'prohibited' | 'allowed' | 'allowedWithRedistribution' | 'unknown'
  redistribution: Tri
  /** Link to the full license / extra conditions, when the model carries one. */
  licenseUrl?: string
}

/** What the model file itself says (VRM 0.x or 1.0 `meta`). */
export type VrmLicense = {
  specVersion: '0' | '1'
  conditions: AvatarConditions
  additionalTerms: boolean
  credit?: string
}

/** Individual terms recorded in the shared model library (all optional). */
export type LibraryTerms = {
  sourceKind?: 'purchased' | 'distributed' | 'own' | 'unknown'
  /** Where the model came from (a page, a shop, a person). */
  source?: string
  sourceUrl?: string
  /** Free-text individual terms. */
  termsText?: string
  termsUrl?: string
  selfUse?: Tri
  redistribution?: Tri
  commercial?: Tri
  modification?: Tri
  credit?: string
  /** Checksum of a licensed stand-in avatar to show other people instead. */
  fallbackModelChecksum?: string
}

export type AvatarUsage = {
  selfUse: Tri
  distribution: AvatarDistribution
  conditions: AvatarConditions
  credit?: string
  /** The library's individual terms, if the model has a record there. */
  library: LibraryTerms | null
  /** True when the model file carried no readable VRM license data. */
  noMeta: boolean
}

const UNKNOWN_CONDITIONS: AvatarConditions = {
  avatarUser: 'unknown',
  violent: 'unknown',
  sexual: 'unknown',
  politicalReligious: 'unknown',
  antisocial: 'unknown',
  commercial: 'unknown',
  credit: 'unknown',
  modification: 'unknown',
  redistribution: 'unknown',
}

const GLB_MAGIC = 0x46546c67 // 'glTF'
const CHUNK_JSON = 0x4e4f534a // 'JSON'
const MAX_JSON_BYTES = 8 * 1024 * 1024
const URL_MAX_LEN = 2048

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

/** http(s) links only — a model file is untrusted and its URL ends up in an <a href>. */
export function safeHttpUrl(value: unknown): string | undefined {
  const text = str(value)
  if (!text || text.length > URL_MAX_LEN) return undefined
  try {
    const url = new URL(text)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}

function allowDisallow(value: unknown): Tri {
  if (typeof value === 'boolean') return value ? 'allow' : 'deny'
  if (typeof value !== 'string') return 'unknown'
  const v = value.toLowerCase()
  if (v === 'allow') return 'allow'
  if (v === 'disallow') return 'deny'
  return 'unknown'
}

const VRM0_CC_LICENSES = new Set([
  'CC0',
  'CC_BY',
  'CC_BY_NC',
  'CC_BY_SA',
  'CC_BY_NC_SA',
  'CC_BY_ND',
  'CC_BY_NC_ND',
])

function fromVrm0(meta: Record<string, unknown>): AvatarConditions {
  const licenseName = str(meta.licenseName)
  const user = str(meta.allowedUserName)
  return {
    avatarUser:
      user === 'OnlyAuthor' ? 'onlyAuthor' : user === 'ExplicitlyLicensedPerson' ? 'licensed' : user === 'Everyone' ? 'everyone' : 'unknown',
    violent: allowDisallow(meta.violentUssageName),
    sexual: allowDisallow(meta.sexualUssageName),
    politicalReligious: 'unknown',
    antisocial: 'unknown',
    commercial: allowDisallow(meta.commercialUssageName),
    credit: licenseName === 'CC0' ? 'unnecessary' : licenseName && VRM0_CC_LICENSES.has(licenseName) ? 'required' : 'unknown',
    modification:
      licenseName === 'CC_BY_ND' || licenseName === 'CC_BY_NC_ND'
        ? 'prohibited'
        : 'unknown',
    redistribution: 'deny',
    licenseUrl: safeHttpUrl(meta.otherLicenseUrl) ?? safeHttpUrl(meta.otherPermissionUrl),
  }
}

function fromVrm1(meta: Record<string, unknown>): AvatarConditions {
  const permission = str(meta.avatarPermission)
  const commercial = str(meta.commercialUsage)
  const credit = str(meta.creditNotation)
  const modification = str(meta.modification)
  return {
    avatarUser:
      permission === 'onlyAuthor' ? 'onlyAuthor' : permission === 'onlySeparatelyLicensedPerson' ? 'licensed' : permission === 'everyone' ? 'everyone' : 'unknown',
    violent: allowDisallow(meta.allowExcessivelyViolentUsage),
    sexual: allowDisallow(meta.allowExcessivelySexualUsage),
    politicalReligious: allowDisallow(meta.allowPoliticalOrReligiousUsage),
    antisocial: allowDisallow(meta.allowAntisocialOrHateUsage),
    commercial:
      commercial === 'personalNonProfit' || commercial === 'personalProfit' || commercial === 'corporation'
        ? commercial
        : 'unknown',
    credit: credit === 'required' ? 'required' : credit === 'unnecessary' ? 'unnecessary' : 'unknown',
    modification:
      modification === 'prohibited'
        ? 'prohibited'
        : modification === 'allowModification'
          ? 'allowed'
          : modification === 'allowModificationRedistribution'
            ? 'allowedWithRedistribution'
            : 'unknown',
    // Only a real boolean counts: a missing or oddly typed value is "unknown".
    redistribution: typeof meta.allowRedistribution === 'boolean' ? allowDisallow(meta.allowRedistribution) : 'unknown',
    licenseUrl: safeHttpUrl(meta.otherLicenseUrl) ?? safeHttpUrl(meta.licenseUrl),
  }
}

function readLicense(meta: Record<string, unknown>, specVersion: '0' | '1'): VrmLicense {
  const v1 = specVersion === '1'
  const authors = Array.isArray(meta.authors) && v1 ? meta.authors.map(str).filter(Boolean).join(', ') : str(meta.author)
  const credit = [authors, str(meta.copyrightInformation)].filter(Boolean).join(' · ').slice(0, 500)
  return {
    specVersion,
    conditions: v1 ? fromVrm1(meta) : fromVrm0(meta),
    additionalTerms: Boolean(str(meta.otherLicenseUrl) || (!v1 && (str(meta.otherPermissionUrl) || meta.licenseName === 'Other'))),
    credit: credit || undefined,
  }
}

/**
 * Reads the license fields out of a VRM (GLB) file's JSON chunk without
 * loading the model. Returns null for anything that isn't a readable VRM —
 * callers must treat that as "unknown", never as permission. Never throws.
 */
export function readVrmLicense(bytes: Uint8Array): VrmLicense | null {
  try {
    if (bytes.byteLength < 20) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytes.byteLength) return null
    const jsonLength = view.getUint32(12, true)
    if (view.getUint32(16, true) !== CHUNK_JSON) return null
    if (jsonLength > MAX_JSON_BYTES || 20 + jsonLength > bytes.byteLength) return null
    const text = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))
    const json = JSON.parse(text) as { extensions?: Record<string, { meta?: unknown }> }
    const v1 = json.extensions?.VRMC_vrm?.meta
    if (v1 && typeof v1 === 'object' && !Array.isArray(v1)) {
      return readLicense(v1 as Record<string, unknown>, '1')
    }
    const v0 = json.extensions?.VRM?.meta
    if (v0 && typeof v0 === 'object' && !Array.isArray(v0)) {
      return readLicense(v0 as Record<string, unknown>, '0')
    }
    return null
  } catch {
    return null
  }
}

/**
 * Combines the model file's own license with the library's individual terms.
 * Sharing requires explicit redistribution in VRM 1.0, permission to use the
 * model as an avatar, and any credit or additional terms the author requires.
 */
export function classifyAvatarUsage(input: { vrm: VrmLicense | null; library?: LibraryTerms | null }): AvatarUsage {
  const library = input.library ?? null
  const { vrm } = input
  const conditions = vrm?.conditions ?? UNKNOWN_CONDITIONS
  const selfUse = library?.sourceKind === 'own' ? 'allow' : combine(
    conditions.avatarUser === 'everyone' ? 'allow' : conditions.avatarUser === 'onlyAuthor' ? 'deny' : 'unknown',
    library?.selfUse,
  )
  const credit = library?.credit || vrm?.credit
  let distribution: AvatarDistribution = 'unknown'
  if (conditions.redistribution === 'deny' || library?.redistribution === 'deny' || selfUse === 'deny') {
    distribution = 'personalOnly'
  } else if (
    selfUse === 'allow' && conditions.redistribution === 'allow' &&
    (!vrm?.additionalTerms || library?.redistribution === 'allow') &&
    (conditions.credit !== 'required' || credit)
  ) {
    distribution = 'distributable'
  }
  return { selfUse, distribution, conditions, credit, library, noMeta: vrm === null }
}

export function combine(metadata: Tri, terms: Tri | undefined): Tri {
  if (metadata === 'deny' || terms === 'deny') return 'deny'
  if (metadata === 'allow' || terms === 'allow') return 'allow'
  return 'unknown'
}
