import { describe, expect, it } from 'vitest'
import { classifyAvatarUsage, readVrmLicense } from './usage'
import { glb, vrm0, vrm1 } from './testVrm'

describe('readVrmLicense', () => {
  it('reads VRM 1.0 conditions of use', () => {
    const license = readVrmLicense(
      vrm1({
        avatarPermission: 'everyone',
        commercialUsage: 'personalNonProfit',
        creditNotation: 'required',
        allowRedistribution: true,
        modification: 'allowModification',
        allowExcessivelyViolentUsage: false,
        allowExcessivelySexualUsage: false,
        allowPoliticalOrReligiousUsage: true,
        allowAntisocialOrHateUsage: false,
        licenseUrl: 'https://vrm.dev/licenses/1.0/',
      }),
    )
    expect(license?.specVersion).toBe('1')
    expect(license?.conditions).toMatchObject({
      avatarUser: 'everyone',
      commercial: 'personalNonProfit',
      credit: 'required',
      redistribution: 'allow',
      modification: 'allowed',
      violent: 'deny',
      sexual: 'deny',
      politicalReligious: 'allow',
      antisocial: 'deny',
      licenseUrl: 'https://vrm.dev/licenses/1.0/',
    })
  })

  it('reads VRM 0.x conditions of use', () => {
    const license = readVrmLicense(
      vrm0({
        allowedUserName: 'OnlyAuthor',
        violentUssageName: 'Disallow',
        sexualUssageName: 'Allow',
        commercialUssageName: 'Disallow',
        licenseName: 'Redistribution_Prohibited',
        otherPermissionUrl: 'https://hub.vroid.com/characters/1/models/2',
      }),
    )
    expect(license?.specVersion).toBe('0')
    expect(license?.conditions).toMatchObject({
      avatarUser: 'onlyAuthor',
      violent: 'deny',
      sexual: 'allow',
      commercial: 'deny',
      redistribution: 'deny',
      licenseUrl: 'https://hub.vroid.com/characters/1/models/2',
    })
  })

  it('drops non-http(s) license links from an untrusted file', () => {
    const license = readVrmLicense(vrm1({ allowRedistribution: true, licenseUrl: 'javascript:alert(1)' }))
    expect(license?.conditions.licenseUrl).toBeUndefined()
  })

  it('returns null for anything that is not a readable VRM', () => {
    expect(readVrmLicense(new Uint8Array(0))).toBeNull()
    expect(readVrmLicense(new TextEncoder().encode('not a glb file at all, just text'))).toBeNull()
    expect(readVrmLicense(glb({ asset: { version: '2.0' } }))).toBeNull()
    const truncated = vrm1({ allowRedistribution: true }).subarray(0, 30)
    expect(readVrmLicense(truncated)).toBeNull()
  })
})

describe('classifyAvatarUsage', () => {
  const open = { avatarPermission: 'everyone', allowRedistribution: true }
  const classify = (meta: Record<string, unknown>, library?: Parameters<typeof classifyAvatarUsage>[0]['library']) =>
    classifyAvatarUsage({ vrm: readVrmLicense(vrm1(meta)), library })

  it('shares a VRM 1.0 model with explicit avatar and redistribution permissions', () => {
    expect(classify(open)).toMatchObject({ selfUse: 'allow', distribution: 'distributable' })
  })

  it('distinguishes private use from models the holder cannot use', () => {
    expect(classify({ ...open, allowRedistribution: false })).toMatchObject({ selfUse: 'allow', distribution: 'personalOnly' })
    expect(classify({ ...open, avatarPermission: 'onlyAuthor' })).toMatchObject({ selfUse: 'deny' })
    expect(classify({ ...open, avatarPermission: 'onlyAuthor' }, { sourceKind: 'own' })).toMatchObject({
      selfUse: 'allow', distribution: 'distributable',
    })
    const licensed = { ...open, avatarPermission: 'onlySeparatelyLicensedPerson' }
    expect(classify(licensed)).toMatchObject({ selfUse: 'unknown', distribution: 'unknown' })
    expect(classify(licensed, { selfUse: 'allow' })).toMatchObject({ selfUse: 'allow', distribution: 'distributable' })
  })

  it('requires the VRM 1.0 redistribution flag, including when individual terms allow distribution', () => {
    for (const vrm of [
      null,
      readVrmLicense(vrm1({ avatarPermission: 'everyone' })),
      readVrmLicense(vrm1({ ...open, allowRedistribution: 'true' })),
      readVrmLicense(vrm0({ allowedUserName: 'Everyone', licenseName: 'CC0' })),
    ]) {
      expect(classifyAvatarUsage({ vrm, library: { redistribution: 'allow' } }).distribution).not.toBe('distributable')
    }
  })

  it('keeps an explicit prohibition in either source', () => {
    expect(classify(open, { redistribution: 'deny' }).distribution).toBe('personalOnly')
    expect(classify({ ...open, allowRedistribution: false }, { redistribution: 'allow' }).distribution).toBe('personalOnly')
    expect(classify(open, { selfUse: 'deny' }).selfUse).toBe('deny')
  })

  it('requires explicit confirmation for a model with additional terms', () => {
    const meta = { ...open, otherLicenseUrl: 'https://example.com/terms' }
    expect(classify(meta, { termsText: 'Redistribution is allowed' }).distribution).toBe('unknown')
    expect(classify(meta, { redistribution: 'allow' }).distribution).toBe('distributable')
  })

  it('requires displayable attribution when credit is mandatory', () => {
    const meta = { ...open, creditNotation: 'required' }
    expect(classify(meta).distribution).toBe('unknown')
    expect(classify({ ...meta, authors: ['A', 'B'], copyrightInformation: '© C' })).toMatchObject({
      distribution: 'distributable', credit: 'A, B · © C',
    })
    expect(classify(meta, { credit: 'Studio' })).toMatchObject({ distribution: 'distributable', credit: 'Studio' })
  })
})
