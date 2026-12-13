import { Matrix4, Quaternion, Vector3 } from 'three'
import { ROOM_MARKER_EDGE } from './room'

export type ImagePoint = { x: number; y: number }
export type MarkerCorners = readonly [ImagePoint, ImagePoint, ImagePoint, ImagePoint]
export type CameraPose = { position: Vector3; quaternion: Quaternion; errorPx: number }

const half = ROOM_MARKER_EDGE / 2
// The solver uses right/down/away axes, with the marker lying in its XY plane.
const square = [new Vector3(-half, -half), new Vector3(half, -half), new Vector3(half, half), new Vector3(-half, half)]
const xAxis = new Vector3(1, 0, 0)
const roomToPlane = new Quaternion().setFromAxisAngle(xAxis, -Math.PI / 2)
const planeToRoom = roomToPlane.clone().invert()
const cvToThree = new Quaternion().setFromAxisAngle(xAxis, Math.PI)

// Approximate a pinhole camera with a 62° field of view along the long image side.
export function focalLengthPx(width: number, height: number): number {
  return Math.max(width, height) / (2 * Math.tan(31 * Math.PI / 180))
}

function solve(rows: number[][], rhs: number[]): number[] | null {
  const n = rhs.length
  const matrix = rows.map((row, i) => [...row, rhs[i]])
  for (let i = 0; i < n; i += 1) {
    let pivot = i
    for (let j = i + 1; j < n; j += 1) {
      if (Math.abs(matrix[j][i]) > Math.abs(matrix[pivot][i])) pivot = j
    }
    const divisor = matrix[pivot][i]
    if (!Number.isFinite(divisor) || Math.abs(divisor) < 1e-12) return null
    const row = matrix[pivot]
    matrix[pivot] = matrix[i]
    matrix[i] = row
    for (let k = i; k <= n; k += 1) row[k] /= divisor
    for (let j = 0; j < n; j += 1) {
      if (j === i) continue
      const factor = matrix[j][i]
      for (let k = i; k <= n; k += 1) matrix[j][k] -= factor * row[k]
    }
  }
  return matrix.map((row) => row[n])
}

function homography(points: ImagePoint[]): number[] | null {
  const rows: number[][] = []
  const rhs: number[] = []
  // DLT with h33 fixed to 1. Image points are in focal-length units.
  square.forEach(({ x, y }, i) => {
    const { x: u, y: v } = points[i]
    rows.push([x, y, 1, 0, 0, 0, -x * u, -y * u], [0, 0, 0, x, y, 1, -x * v, -y * v])
    rhs.push(u, v)
  })
  return solve(rows, rhs)
}

function rotation(x: Vector3, y: Vector3): Quaternion {
  const right = x.clone().normalize()
  const normal = right.clone().cross(y).normalize()
  const down = normal.clone().cross(right)
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(right, down, normal)).normalize()
}

function leastSquares(rows: number[][], values: number[], damping = 0): number[] | null {
  const n = rows[0].length
  const normal = Array.from({ length: n }, () => Array<number>(n).fill(0))
  const rhs = Array<number>(n).fill(0)
  rows.forEach((row, i) => {
    for (let j = 0; j < n; j += 1) {
      rhs[j] += row[j] * values[i]
      for (let k = 0; k < n; k += 1) normal[j][k] += row[j] * row[k]
    }
  })
  for (let i = 0; i < n; i += 1) normal[i][i] += damping * normal[i][i]
  return solve(normal, rhs)
}

function estimateTranslation(q: Quaternion, points: ImagePoint[]): Vector3 | null {
  const rows: number[][] = []
  const rhs: number[] = []
  square.forEach((point, i) => {
    const p = point.clone().applyQuaternion(q)
    const { x: u, y: v } = points[i]
    rows.push([1, 0, -u], [0, 1, -v])
    rhs.push(u * p.z - p.x, v * p.z - p.y)
  })
  const t = leastSquares(rows, rhs)
  return t && new Vector3(t[0], t[1], t[2])
}

function reprojection(q: Quaternion, t: Vector3, points: ImagePoint[]) {
  const rows: number[][] = []
  const residuals: number[] = []
  if (new Vector3(0, 0, 1).applyQuaternion(q).dot(t) <= 0) return null
  for (const [i, point] of square.entries()) {
    const { x, y, z } = point.clone().applyQuaternion(q)
    const depth = z + t.z
    if (!(depth > 0.01)) return null
    const u = (x + t.x) / depth
    const v = (y + t.y) / depth
    // Derivatives for a camera-axis rotation increment and a translation increment.
    rows.push([-u * y, z + u * x, -y, 1, 0, -u].map((value) => value / depth))
    rows.push([-z - v * y, v * x, x, 0, 1, -v].map((value) => value / depth))
    residuals.push(points[i].x - u, points[i].y - v)
  }
  const error = residuals.reduce((sum, residual) => sum + residual ** 2, 0)
  return Number.isFinite(error) ? { rows, residuals, error } : null
}

function refine(initial: Quaternion, points: ImagePoint[], focal: number): CameraPose | null {
  let q = initial
  let t = estimateTranslation(q, points)
  if (!t) return null
  let fit = reprojection(q, t, points)
  if (!fit) return null

  let damping = 1e-3
  for (let i = 0; i < 20 && fit.error > 1e-18; i += 1) {
    const step = leastSquares(fit.rows, fit.residuals, damping)
    if (!step) break
    const axis = new Vector3(step[0], step[1], step[2])
    const angle = axis.length()
    if (Math.hypot(...step) < 1e-8) break
    const nextQ = new Quaternion().setFromAxisAngle(axis.normalize(), angle).multiply(q).normalize()
    const nextT = t.clone().add(new Vector3(step[3], step[4], step[5]))
    const next = reprojection(nextQ, nextT, points)
    if (next && next.error < fit.error) {
      q = nextQ
      t = nextT
      fit = next
      damping *= 0.3
    } else {
      damping *= 10
    }
  }

  const position = t.negate().applyQuaternion(q.clone().invert()).applyQuaternion(planeToRoom)
  const quaternion = cvToThree.clone().multiply(q).multiply(roomToPlane).invert()
  return { position, quaternion, errorPx: Math.sqrt(fit.error / square.length) * focal }
}

function validCorners(corners: MarkerCorners): boolean {
  return corners.length === 4 && corners.every(({ x, y }, i) => {
    const next = corners[(i + 1) % 4]
    const after = corners[(i + 2) % 4]
    return Number.isFinite(x) && Number.isFinite(y) &&
      (next.x - x) * (after.y - next.y) - (next.y - y) * (after.x - next.x) > 4
  })
}

function distanceTo(pose: CameraPose, previous: CameraPose): number {
  return pose.quaternion.angleTo(previous.quaternion) + pose.position.distanceTo(previous.position) / previous.position.length()
}

export function estimateMarkerPose(corners: MarkerCorners, width: number, height: number, focal: number, previous?: CameraPose): CameraPose | null {
  if (![width, height, focal].every((value) => Number.isFinite(value) && value > 0) || !validCorners(corners)) return null
  const points = corners.map(({ x, y }) => ({ x: (x - width / 2) / focal, y: (y - height / 2) / focal }))
  const h = homography(points)
  if (!h) return null
  const right = new Vector3(h[0], h[3], h[6])
  const down = new Vector3(h[1], h[4], h[7])
  const primary = rotation(right, down)

  // The second planar solution reflects the plane axes about the plane
  // perpendicular to the centre ray. Both have the same local image Jacobian.
  const ray = new Vector3(h[2], h[5], 1).normalize()
  const alternate = rotation(xAxis.clone().applyQuaternion(primary).reflect(ray),
    new Vector3(0, 1, 0).applyQuaternion(primary).reflect(ray))
  const maxError = Math.max(2, Math.max(width, height) * 0.005)
  const candidates = [primary, alternate]
    .map((q) => refine(q, points, focal))
    .filter((pose): pose is CameraPose => pose !== null && pose.position.y > 0 && pose.errorPx <= maxError)
    .sort((a, b) => a.errorPx - b.errorPx)
  const [best, second] = candidates
  if (best && second && previous && second.errorPx - best.errorPx <= Math.max(width, height) * 0.0004 &&
    distanceTo(second, previous) < distanceTo(best, previous)) return second
  return best ?? null
}

export class PoseSmoother {
  private pose?: CameraPose

  update(next: CameraPose): CameraPose {
    const prev = this.pose
    const snap = !prev || prev.position.distanceTo(next.position) > Math.max(0.5, prev.position.length() * 0.2) ||
      prev.quaternion.angleTo(next.quaternion) > Math.PI / 5
    this.pose = snap ? next : {
      position: prev.position.clone().lerp(next.position, 0.5),
      quaternion: prev.quaternion.clone().slerp(next.quaternion, 0.5),
      errorPx: next.errorPx,
    }
    return this.pose
  }

  reset(): void {
    this.pose = undefined
  }
}
