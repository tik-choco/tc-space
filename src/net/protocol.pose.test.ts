// MSG_POSE (immersive head/hand pose): encode rounding, decode validation as
// untrusted input, and the old-build contract (unknown kind is ignored).
import { describe, expect, it } from 'vitest'
import {
  MSG_POSE,
  MSG_STATE,
  POSE_XZ_LIMIT,
  POSE_Y_MAX,
  POSE_Y_MIN,
  decode,
  encode,
  parsePosePoint,
  type XrPoint,
} from './protocol'

const enc = new TextEncoder()
const point = (over: Partial<XrPoint> = {}): XrPoint => ({ x: 0.1, y: 1.6, z: -0.2, qx: 0, qy: 0, qz: 0, qw: 1, ...over })
const raw = (body: unknown, kind: number = MSG_POSE): Uint8Array => {
  const json = enc.encode(JSON.stringify(body))
  const out = new Uint8Array(1 + json.length)
  out[0] = kind
  out.set(json, 1)
  return out
}

describe('MSG_POSE encode/decode', () => {
  it('round-trips head and hands, with untracked points staying null', () => {
    const msg = {
      kind: MSG_POSE,
      pose: { active: true, head: point(), left: point({ x: -0.3, y: 1.1 }), right: null },
    } as const
    const back = decode(encode(msg))
    expect(back?.kind).toBe(MSG_POSE)
    if (back?.kind !== MSG_POSE) return
    expect(back.pose.active).toBe(true)
    expect(back.pose.head).toEqual(point())
    expect(back.pose.left?.x).toBeCloseTo(-0.3, 6)
    expect(back.pose.right).toBeNull()
  })

  it('rounds compactly: millimetres for positions, 1e-4 for quaternion components', () => {
    const bytes = encode({
      kind: MSG_POSE,
      pose: { active: true, head: point({ x: 0.123456789, y: 1.987654321 }), left: null, right: null },
    })
    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(1)))
    expect(body.h.slice(0, 3)).toEqual([0.123, 1.988, -0.2])
    expect(body.h[6]).toBe(1)
    // A full three-point frame stays small enough for a 15-20 Hz unreliable stream.
    const full = encode({
      kind: MSG_POSE,
      pose: { active: true, head: point(), left: point(), right: point() },
    })
    expect(full.length).toBeLessThan(220)
  })

  it('has an explicit end marker', () => {
    const back = decode(encode({ kind: MSG_POSE, pose: { active: false, head: null, left: null, right: null } }))
    expect(back).toEqual({ kind: MSG_POSE, pose: { active: false, head: null, left: null, right: null } })
  })

  it('rejects frames that are not ours or carry nothing', () => {
    expect(decode(raw({}))).toBeNull()
    expect(decode(raw({ a: 2 }))).toBeNull()
    expect(decode(raw({ a: '1', h: [0, 1, 0, 0, 0, 0, 1] }))).toBeNull()
    // Live but nothing tracked: no information.
    expect(decode(raw({ a: 1, h: null, l: null, r: null }))).toBeNull()
    expect(decode(raw([1, 2, 3]))).toBeNull()
    expect(decode(new Uint8Array([MSG_POSE]))).toBeNull()
  })

  it('clamps positions to the pose box instead of rejecting', () => {
    const back = decode(raw({ a: 1, h: [999, 999, -999, 0, 0, 0, 1] }))
    if (back?.kind !== MSG_POSE) throw new Error('expected pose')
    expect(back.pose.head).toMatchObject({ x: POSE_XZ_LIMIT, y: POSE_Y_MAX, z: -POSE_XZ_LIMIT })
    const low = decode(raw({ a: 1, h: [0, -50, 0, 0, 0, 0, 1] }))
    if (low?.kind !== MSG_POSE) throw new Error('expected pose')
    expect(low.pose.head?.y).toBe(POSE_Y_MIN)
  })

  it('normalises quaternions', () => {
    const p = parsePosePoint([0, 1, 0, 0, 0, 5, 0])
    expect(p).not.toBeNull()
    expect(p!.qz).toBeCloseTo(1, 9)
    expect(Math.hypot(p!.qx, p!.qy, p!.qz, p!.qw)).toBeCloseTo(1, 9)
  })

  it('drops a bad point without sinking the rest of the frame', () => {
    const back = decode(raw({ a: 1, h: [0, 1.6, 0, 0, 0, 0, 1], l: [0, 1, 0, 0, 0, 0, 0], r: 'x' }))
    if (back?.kind !== MSG_POSE) throw new Error('expected pose')
    expect(back.pose.head).not.toBeNull()
    expect(back.pose.left).toBeNull() // degenerate (zero) quaternion
    expect(back.pose.right).toBeNull()
  })

  it('rejects non-finite, wrong-length, non-number and absurd values', () => {
    expect(parsePosePoint([0, 1, 0, 0, 0, 0])).toBeNull()
    expect(parsePosePoint([0, 1, 0, 0, 0, 0, 1, 0])).toBeNull()
    expect(parsePosePoint([0, 1, 0, 0, 0, 0, '1'])).toBeNull()
    expect(parsePosePoint([0, 1, 0, 0, 0, 0, null])).toBeNull()
    expect(parsePosePoint([NaN, 1, 0, 0, 0, 0, 1])).toBeNull()
    expect(parsePosePoint([0, Infinity, 0, 0, 0, 0, 1])).toBeNull()
    expect(parsePosePoint([0, 1, 0, 0, 0, 0, 1e9])).toBeNull()
    expect(parsePosePoint([0, 1, 0, 1e-9, 0, 0, 0])).toBeNull()
    expect(parsePosePoint({ x: 0 })).toBeNull()
    expect(parsePosePoint(undefined)).toBeNull()
  })

  it('JSON cannot smuggle NaN: a null/overflow number is rejected, never passed through', () => {
    // JSON.stringify turns NaN into null; 1e999 parses to Infinity.
    const back = decode(enc.encode('\u000d{"a":1,"h":[1e999,1,0,0,0,0,1],"l":[0,1,0,0,0,0,1]}'))
    if (back?.kind !== MSG_POSE) throw new Error('expected pose')
    expect(back.pose.head).toBeNull()
    expect(back.pose.left).not.toBeNull()
  })
})

describe('old builds and MSG_STATE', () => {
  it('an unassigned kind decodes to null (the default branch an older build runs for 0x0d)', () => {
    expect(decode(raw({ a: 1, h: [0, 1.6, 0, 0, 0, 0, 1] }, 0x7f))).toBeNull()
  })

  it('MSG_POSE does not alter MSG_STATE: the VR user is still a normal state frame', () => {
    const state = { x: 1, y: 0, z: 2, ry: 0.5, anim: 'walk' as const }
    const back = decode(encode({ kind: MSG_STATE, state }))
    expect(back).toEqual({ kind: MSG_STATE, state })
  })
})
