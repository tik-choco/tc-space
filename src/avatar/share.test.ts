import { describe, expect, it, vi } from 'vitest'
import { inspectAvatar, resolveAvatarShare, privateAvatarId, type ShareDeps } from './share'
import { vrm0, vrm1 } from './testVrm'
import type { LibraryTerms } from './usage'

const FALLBACK_SUM = 'f'.repeat(64)

/** Fake library keyed by test checksums. */
function makeDeps(opts: {
  terms?: Record<string, LibraryTerms | null>
  bytes?: Record<string, Uint8Array | null>
  checksumOf?: (bytes: Uint8Array) => string
}) {
  const publish = vi.fn(async (_name: string, bytes: Uint8Array) => `cid-of-${bytes.byteLength}`)
  const deps: ShareDeps = {
    libraryTerms: async (c) => opts.terms?.[c] ?? null,
    libraryBytes: async (c) => opts.bytes?.[c] ?? null,
    publish,
    sha256: async (b) => opts.checksumOf?.(b) ?? 'a'.repeat(64),
  }
  const resolve = async (cid: string, bytes: Uint8Array) =>
    resolveAvatarShare(cid, bytes, await inspectAvatar(bytes, deps), publish)
  return { deps, publish, resolve }
}

const PRIVATE_MODEL = vrm1({ avatarPermission: 'everyone', allowRedistribution: false })
const OPEN_MODEL = vrm1({ avatarPermission: 'everyone', allowRedistribution: true })

describe('resolveAvatarShare', () => {
  it('shares a model whose terms allow redistribution, publishing nothing extra', async () => {
    const { publish, resolve } = makeDeps({})
    expect(await resolve('cid-open', OPEN_MODEL)).toEqual({ cid: 'cid-open', distribution: 'distributable', sharedCid: 'cid-open' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('publishes permitted bytes held under a private catalog key', async () => {
    const { publish, resolve } = makeDeps({})
    const cid = privateAvatarId('a'.repeat(64))
    expect((await resolve(cid, OPEN_MODEL)).sharedCid).toBe(`cid-of-${OPEN_MODEL.byteLength}`)
    expect(publish).toHaveBeenCalledWith('Avatar', OPEN_MODEL)
  })

  it('does not share a prohibited model and has no stand-in without a library entry', async () => {
    const { publish, resolve } = makeDeps({})
    expect(await resolve('cid-private', PRIVATE_MODEL)).toEqual({ cid: 'cid-private', distribution: 'personalOnly' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('treats a model with unknown terms as not shareable', async () => {
    const { resolve } = makeDeps({})
    expect(await resolve('cid-x', vrm0({ licenseName: 'Other' }))).toEqual({ cid: 'cid-x', distribution: 'personalOnly' })
    expect(await resolve('cid-y', new Uint8Array([1, 2, 3]))).toEqual({ cid: 'cid-y', distribution: 'unknown' })
  })

  it('publishes the licensed stand-in, never the prohibited model', async () => {
    const standIn = vrm1({ avatarPermission: 'everyone', allowRedistribution: true, name: 'stand-in' })
    const { resolve, publish } = makeDeps({
      terms: { ['a'.repeat(64)]: { fallbackModelChecksum: FALLBACK_SUM }, [FALLBACK_SUM]: {} },
      bytes: { [FALLBACK_SUM]: standIn },
    })
    const share = await resolve('cid-private', PRIVATE_MODEL)
    expect(share).toEqual({ cid: 'cid-private', distribution: 'personalOnly', fallbackCid: `cid-of-${standIn.byteLength}` })
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish.mock.calls[0][1]).toBe(standIn)
  })

  it('refuses a stand-in that is itself not distributable, or whose bytes are missing', async () => {
    const lockedStandIn = vrm1({ avatarPermission: 'everyone', allowRedistribution: false })
    const locked = makeDeps({
      terms: { ['a'.repeat(64)]: { fallbackModelChecksum: FALLBACK_SUM } },
      bytes: { [FALLBACK_SUM]: lockedStandIn },
    })
    expect((await locked.resolve('c', PRIVATE_MODEL)).fallbackCid).toBeUndefined()
    expect(locked.publish).not.toHaveBeenCalled()

    const missing = makeDeps({ terms: { ['a'.repeat(64)]: { fallbackModelChecksum: FALLBACK_SUM } } })
    expect((await missing.resolve('c', PRIVATE_MODEL)).fallbackCid).toBeUndefined()
  })

  it('does not accept the model as its own stand-in', async () => {
    const self = 'a'.repeat(64)
    const { resolve, publish } = makeDeps({
      terms: { [self]: { fallbackModelChecksum: self } },
      bytes: { [self]: PRIVATE_MODEL },
    })
    expect((await resolve('c', PRIVATE_MODEL)).fallbackCid).toBeUndefined()
    expect(publish).not.toHaveBeenCalled()
  })

  it('falls back to "not shared" when the library lookup fails', async () => {
    const { deps, resolve } = makeDeps({})
    deps.libraryTerms = async () => {
      throw new Error('idb exploded')
    }
    expect(await resolve('c', OPEN_MODEL)).toEqual({ cid: 'c', distribution: 'unknown' })
  })

  it('lets individual library terms forbid a model the file says is free', async () => {
    const { resolve } = makeDeps({ terms: { ['a'.repeat(64)]: { redistribution: 'deny' } } })
    expect((await resolve('c', OPEN_MODEL)).distribution).toBe('personalOnly')
  })
})

describe('inspectAvatar', () => {
  it('reports the stand-in for the panel without publishing anything', async () => {
    const standIn = vrm1({ avatarPermission: 'everyone', allowRedistribution: true })
    const { deps, publish } = makeDeps({
      terms: { ['a'.repeat(64)]: { fallbackModelChecksum: FALLBACK_SUM, source: 'Shop' } },
      bytes: { [FALLBACK_SUM]: standIn },
    })
    const report = await inspectAvatar(PRIVATE_MODEL, deps)
    expect(report.usage.distribution).toBe('personalOnly')
    expect(report.usage.library?.source).toBe('Shop')
    expect(report.fallback?.bytes).toBe(standIn)
    expect(publish).not.toHaveBeenCalled()
  })

  it('reports a valid stand-in even when the equipped model may be shared', async () => {
    const { deps } = makeDeps({ terms: { ['a'.repeat(64)]: { fallbackModelChecksum: FALLBACK_SUM } }, bytes: { [FALLBACK_SUM]: OPEN_MODEL } })
    expect((await inspectAvatar(OPEN_MODEL, deps)).fallback?.bytes).toBe(OPEN_MODEL)
  })
})
