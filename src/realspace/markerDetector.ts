import aruco from 'js-aruco2'
import type { MarkerCorners } from './markerPose'

export const MARKER_DICTIONARY = 'ARUCO_MIP_36h12'
export const MARKER_ID = 7

export class MarkerDetector {
  private readonly detector = new aruco.AR.Detector({ dictionaryName: MARKER_DICTIONARY, maxHammingDistance: 3 })

  detect({ width, height, data }: Pick<ImageData, 'width' | 'height' | 'data'>): MarkerCorners | null {
    const markers = this.detector.detectImage(width, height, data)
    // The decoder rotates its corners into the printed orientation (TL first).
    const marker = markers.filter(({ id }) => id === MARKER_ID)
      .sort((a, b) => a.hammingDistance - b.hammingDistance)[0]
    return marker?.corners ?? null
  }
}
