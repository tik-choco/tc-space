import { describe, expect, it } from 'vitest'
import type { XrPoint, XrPose } from '../net/protocol'
import { POSE_TIMEOUT_MS, RemotePoseTracker } from './remotePose'

const pt = (x: number, y = 1.6, z = 0): XrPoint => ({ x, y, z, qx: 0, qy: 0, qz: 0, qw: 1 })
const live = (head: XrPoint | null, left: XrPoint | null = null, right: XrPoint | null = null): XrPose => ({
  active: true, head, left, right,
})
const END: XrPose = { active: false, head: null, left: null, right: null }

/** Runs `seconds` of 60 fps updates starting at `t0` ms; returns the end time. */
function run(tr: RemotePoseTracker, seconds: number, t0: number): number {
  let t = t0
  for (let i = 0; i < seconds * 60; i++) {
    t += 1000 / 60
    tr.update(1 / 60, t)
  }
  return t
}

describe('RemotePoseTracker', () => {
  it('is idle until a pose arrives', () => {
    const tr = new RemotePoseTracker()
    expect(tr.engaged).toBe(false)
    expect(tr.isLive(0)).toBe(false)
  })

  it('first sample snaps (no sweep in from the origin) and fades in', () => {
    const tr = new RemotePoseTracker()
    tr.receive(live(pt(0.4, 1.7, 0.1), pt(-0.3, 1.1)), 0)
    expect(tr.head.pos.x).toBeCloseTo(0.4, 9)
    expect(tr.head.weight).toBe(0)
    run(tr, 0.6, 0)
    expect(tr.head.weight).toBeGreaterThan(0.95)
    expect(tr.left.weight).toBeGreaterThan(0.95)
    expect(tr.right.weight).toBe(0) // never tracked
  })

  it('smooths ordinary motion instead of stepping, and snaps on a big jump', () => {
    const tr = new RemotePoseTracker()
    tr.receive(live(pt(0)), 0)
    const t = run(tr, 0.5, 0)
    tr.receive(live(pt(0.3)), t)
    tr.update(1 / 60, t + 16)
    expect(tr.head.pos.x).toBeGreaterThan(0)
    expect(tr.head.pos.x).toBeLessThan(0.3) // one frame later: part-way
    tr.receive(live(pt(3.9)), t + 20) // > snap distance
    expect(tr.head.pos.x).toBeCloseTo(3.9, 9)
  })

  it('times out after ~1.5 s without frames and fades back to the plain animation', () => {
    const tr = new RemotePoseTracker()
    tr.receive(live(pt(0), pt(0.3), pt(-0.3)), 0)
    let t = run(tr, 0.5, 0)
    expect(tr.isLive(t)).toBe(true)
    expect(tr.engaged).toBe(true)
    t = run(tr, POSE_TIMEOUT_MS / 1000 + 0.1, t)
    expect(tr.isLive(t)).toBe(false)
    t = run(tr, 1.5, t) // fade out
    expect(tr.head.weight).toBe(0)
    expect(tr.left.weight).toBe(0)
    expect(tr.right.weight).toBe(0)
    expect(tr.engaged).toBe(false)
  })

  it('does not time out while frames keep arriving', () => {
    const tr = new RemotePoseTracker()
    let t = 0
    for (let i = 0; i < 200; i++) {
      t += 50
      tr.receive(live(pt(0)), t)
      tr.update(0.05, t)
    }
    expect(tr.isLive(t)).toBe(true)
    expect(tr.head.weight).toBeGreaterThan(0.99)
  })

  it('an explicit end marker releases immediately (no waiting for the timeout)', () => {
    const tr = new RemotePoseTracker()
    tr.receive(live(pt(0), pt(0.3)), 0)
    let t = run(tr, 0.5, 0)
    tr.receive(END, t)
    expect(tr.isLive(t)).toBe(false)
    t = run(tr, 1.2, t)
    expect(tr.engaged).toBe(false)
    expect(tr.last).toBeNull()
  })

  it('a hand that stops being tracked fades out alone while the head stays', () => {
    const tr = new RemotePoseTracker()
    tr.receive(live(pt(0), pt(0.3), pt(-0.3)), 0)
    let t = run(tr, 0.5, 0)
    tr.receive(live(pt(0), null, pt(-0.3)), t)
    t = run(tr, 1, t)
    expect(tr.left.weight).toBe(0)
    expect(tr.right.weight).toBeGreaterThan(0.95)
    expect(tr.head.weight).toBeGreaterThan(0.95)
  })

  it('re-entry after an end starts clean (snaps, then fades in again)', () => {
    const tr = new RemotePoseTracker()
    tr.receive(live(pt(0)), 0)
    let t = run(tr, 0.5, 0)
    tr.receive(END, t)
    t = run(tr, 1.2, t)
    tr.receive(live(pt(2)), t)
    expect(tr.head.pos.x).toBeCloseTo(2, 9)
    t = run(tr, 0.6, t)
    expect(tr.head.weight).toBeGreaterThan(0.95)
  })

  it('produces no NaN through a long mixed run', () => {
    const tr = new RemotePoseTracker()
    let t = 0
    for (let i = 0; i < 500; i++) {
      t += 16
      if (i % 3 === 0) tr.receive(live(pt(Math.sin(i)), i % 2 ? pt(0.2) : null, null), t)
      tr.update(0.016, t)
      for (const p of [tr.head, tr.left, tr.right]) {
        expect(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.quat.w + p.weight)).toBe(true)
      }
    }
  })
})
