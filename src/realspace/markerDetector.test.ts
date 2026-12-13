/// <reference types="node" />
import { readFileSync } from 'node:fs'
import aruco from 'js-aruco2'
import { expect, it } from 'vitest'
import { MARKER_DICTIONARY, MARKER_ID, MarkerDetector } from './markerDetector'

const dictionary = new aruco.AR.Dictionary(MARKER_DICTIONARY)
const printable = readFileSync(new URL('../../public/real-space-marker.svg', import.meta.url), 'utf8')

function bits(svg: string) {
  const cells = Array.from({ length: 8 }, () => Array<number>(8).fill(0))
  for (const [, x, y] of svg.matchAll(/<rect x="(\d+)" y="(\d+)" width="1" height="1" fill="white"/g)) {
    cells[Number(y) - 1][Number(x) - 1] = 1
  }
  return cells
}

it('prints an 80 mm marker with the dictionary bit pattern for ID 7', () => {
  expect(printable).toContain('width="110mm" height="123mm" viewBox="0 0 110 123"')
  expect(printable).toContain('transform="translate(5 5) scale(10)"')
  expect(printable).toContain('<rect x="1" y="1" width="8" height="8" fill="black"/>')
  expect(bits(printable)).toEqual(bits(dictionary.generateSVG(MARKER_ID)))
})

function syntheticFrame(marker: number[][]) {
  const width = 256
  const height = 208
  const side = 128
  const left = 62
  const top = 35
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const i = 4 * ((top + y) * width + left + x)
      const color = marker[y >> 4][x >> 4] * 255
      data[i] = color
      data[i + 1] = color
      data[i + 2] = color
    }
  }
  return { width, height, data }
}

it('returns the printed corners in order for all four image rotations', () => {
  const detector = new MarkerDetector()
  let marker = bits(printable)
  const corners = [[62, 35], [189, 35], [189, 162], [62, 162]]
  for (let rotation = 0; rotation < 4; rotation += 1) {
    const detected = detector.detect(syntheticFrame(marker))
    expect(detected).not.toBeNull()
    detected!.forEach(({ x, y }, corner) => {
      const [expectedX, expectedY] = corners[(rotation + corner) % 4]
      expect(Math.hypot(x - expectedX, y - expectedY)).toBeLessThan(3)
    })
    marker = marker.map((row, y) => row.map((_, x) => marker[7 - x][y]))
  }
  expect(detector.detect(syntheticFrame(bits(dictionary.generateSVG(8))))).toBeNull()
})
