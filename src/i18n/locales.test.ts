import { describe, expect, it } from 'vitest'
import { en } from './locales/en'
import { ja } from './locales/ja'
import { zh } from './locales/zh'
import { zhTW } from './locales/zhTW'

type Catalog = { [key: string]: string | Catalog }

function flattenEntries(catalog: Catalog, prefix = ''): [string, string][] {
  return Object.entries(catalog).flatMap(([key, value]) => {
    const path = prefix + key
    return typeof value === 'string' ? [[path, value]] : flattenEntries(value, path + '.')
  })
}

const slots = (text: string) => (text.match(/\{[^}]+\}/g) ?? []).sort()

const englishKeys = flattenEntries(en).map(([key]) => key).sort()

describe('locale catalogs', () => {
  for (const [locale, catalog] of Object.entries({ en, ja, zh, zhTW })) {
    const entries = flattenEntries(catalog)

    if (locale !== 'en') {
      it(`${locale} matches the English keys`, () => {
        expect(entries.map(([key]) => key).sort()).toEqual(englishKeys)
      })
    }

    it(`${locale} has no blank translations`, () => {
      for (const [key, value] of entries) {
        expect(value.trim(), key).not.toBe('')
      }
    })
  }

  it('zhTW keeps the English placeholders', () => {
    for (const [key, value] of Object.entries(zhTW)) {
      expect(slots(value), key).toEqual(slots(en[key as keyof typeof en]))
    }
  })

  // Big5 is the Traditional character set, so nearly every Simplified-only
  // character is missing from it: a miss means text was pasted from zh.ts.
  it('zhTW contains no Simplified-only characters', () => {
    const big5 = new Set<string>()
    const decoder = new TextDecoder('big5')
    for (let lead = 0xa4; lead <= 0xf9; lead++) {
      for (let trail = 0x40; trail <= 0xfe; trail++) {
        for (const c of decoder.decode(new Uint8Array([lead, trail]))) big5.add(c)
      }
    }
    for (const [key, value] of Object.entries(zhTW)) {
      const hits = [...value].filter((c) => /\p{Script=Han}/u.test(c) && !big5.has(c))
      expect(hits, key).toEqual([])
    }
  })
})
