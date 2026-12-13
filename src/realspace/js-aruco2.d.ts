declare module 'js-aruco2' {
  type Corner = { x: number; y: number }

  class Detector {
    constructor(config: { dictionaryName: string; maxHammingDistance: number })
    detectImage(width: number, height: number, rgba: Uint8ClampedArray): {
      id: number
      hammingDistance: number
      corners: [Corner, Corner, Corner, Corner]
    }[]
  }

  class Dictionary {
    constructor(name: string)
    generateSVG(id: number): string
  }

  const aruco: { AR: { Detector: typeof Detector; Dictionary: typeof Dictionary } }
  export default aruco
}
