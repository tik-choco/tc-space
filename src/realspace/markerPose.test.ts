import { PerspectiveCamera, Vector3 } from 'three'
import { expect, it } from 'vitest'
import { estimateMarkerPose, focalLengthPx, PoseSmoother, type CameraPose, type ImagePoint, type MarkerCorners } from './markerPose'
import { ROOM_MARKER_EDGE, SPOTS } from './room'

const edge = ROOM_MARKER_EDGE / 2
const topLeft = new Vector3(-edge, 0, -edge)
const topRight = new Vector3(edge, 0, -edge)
const bottomRight = new Vector3(edge, 0, edge)
const bottomLeft = new Vector3(-edge, 0, edge)

function cameraAt(position: Vector3, roll = 0, aim = new Vector3(0.07, 0, -0.12)): CameraPose {
  const camera = new PerspectiveCamera()
  camera.position.copy(position)
  camera.lookAt(aim)
  camera.rotateZ(roll)
  return { position, quaternion: camera.quaternion, errorPx: 0 }
}

function project(point: Vector3, pose: CameraPose, width: number, height: number): ImagePoint {
  const { x, y, z } = point.clone().sub(pose.position).applyQuaternion(pose.quaternion.clone().invert())
  const focal = focalLengthPx(width, height)
  return { x: width / 2 + focal * x / -z, y: height / 2 - focal * y / -z }
}

function projectMarker(pose: CameraPose, width: number, height: number): MarkerCorners {
  return [project(topLeft, pose, width, height), project(topRight, pose, width, height),
    project(bottomRight, pose, width, height), project(bottomLeft, pose, width, height)]
}

it('recovers square poses at different angles and keeps a room point aligned while the camera moves', () => {
  const resident = new Vector3(SPOTS.lamp.x, 0.7, SPOTS.lamp.z)
  for (let i = 0; i < 32; i += 1) {
    const angle = i * Math.PI / 16
    const width = i % 2 ? 360 : 640
    const height = i % 2 ? 640 : 360
    const expected = cameraAt(new Vector3(Math.sin(angle) * 2.4, 1.2 + (i % 6) * 0.52, Math.cos(angle) * 2.4), angle * 0.28)
    const actual = estimateMarkerPose(projectMarker(expected, width, height), width, height, focalLengthPx(width, height))
    expect(actual).not.toBeNull()
    expect(actual!.position.distanceTo(expected.position)).toBeLessThan(1e-6)
    expect(actual!.quaternion.angleTo(expected.quaternion)).toBeLessThan(1e-6)
    const a = project(resident, expected, width, height)
    const b = project(resident, actual!, width, height)
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-5)
  }
})

it('refines a noisy observation and rejects impossible corner sets', () => {
  const width = 640
  const height = 360
  const focal = focalLengthPx(width, height)
  const expected = cameraAt(new Vector3(1, 2.1, 2.4), -0.23)
  const [tl, tr, br, bl] = projectMarker(expected, width, height)
  const noisy: MarkerCorners = [{ x: tl.x - 0.65, y: tl.y + 0.12 }, { x: tr.x + 0.19, y: tr.y - 0.4 },
    { x: br.x - 0.25, y: br.y - 0.3 }, { x: bl.x + 0.3, y: bl.y + 0.45 }]
  const result = estimateMarkerPose(noisy, width, height, focal)!
  expect(result.errorPx).toBeLessThan(0.7)
  expect(result.position.distanceTo(expected.position)).toBeLessThan(0.08)
  expect(result.quaternion.angleTo(expected.quaternion)).toBeLessThan(0.025)
  expect(estimateMarkerPose([tl, bl, br, tr], width, height, focal)).toBeNull()
  expect(estimateMarkerPose([tl, tl, tl, tl], width, height, focal)).toBeNull()
  expect(estimateMarkerPose([{ ...tl, x: NaN }, tr, br, bl], width, height, focal)).toBeNull()
  expect(estimateMarkerPose([tl, { x: tr.x + 60, y: tr.y - 20 }, br, bl], width, height, focal)).toBeNull()
  expect(estimateMarkerPose(projectMarker(cameraAt(new Vector3(0.3, -2, 1)), width, height), width, height, focal)).toBeNull()
})

it('uses the previous view to choose between nearly frontal poses with similar reprojection errors', () => {
  const width = 640
  const height = 360
  const focal = focalLengthPx(width, height)
  const a = cameraAt(new Vector3(0, 12, 2.64), 0, new Vector3())
  const b = cameraAt(new Vector3(0, 12, -2.64), Math.PI, new Vector3())
  const corners = projectMarker(a, width, height)
  const best = estimateMarkerPose(corners, width, height, focal)!
  const alternate = estimateMarkerPose(corners, width, height, focal, b)!
  expect(best.errorPx).toBeLessThan(1e-6)
  expect(alternate.errorPx).toBeLessThan(0.256)
  expect(alternate.position.distanceTo(b.position)).toBeLessThan(best.position.distanceTo(b.position))
  expect(best.position.distanceTo(alternate.position)).toBeGreaterThan(1)
})

it('smooths small changes and snaps after loss or a large jump', () => {
  const smoother = new PoseSmoother()
  const a = cameraAt(new Vector3(1, 2, 2))
  const b = cameraAt(new Vector3(1.1, 2, 2.1), 0.1)
  const c = cameraAt(new Vector3(-4, 2, -1))
  expect(smoother.update(a)).toBe(a)
  const mid = smoother.update(b)
  expect(mid.position.distanceTo(a.position)).toBeCloseTo(a.position.distanceTo(b.position) / 2)
  expect(mid.quaternion.angleTo(a.quaternion)).toBeCloseTo(a.quaternion.angleTo(b.quaternion) / 2)
  expect(smoother.update(c)).toBe(c)
  smoother.reset()
  expect(smoother.update(b)).toBe(b)
})
