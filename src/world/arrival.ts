// Where a newcomer stands. Everyone enters a room at the same point, so
// without this they arrive inside each other: one blurred body on a screen,
// and nobody at all in a headset, which is then inside the others' heads.
// Whoever just came in is put a step away from the people already there,
// facing them. Kept free of THREE/DOM so the rules are testable in plain Node.

export type ArrivalPose = { x: number; y: number; z: number; ry: number }
export type ArrivalPeer = ArrivalPose & { id: string }
/** `look` is the camera yaw (three.js convention) that shows the people `ry` faces. */
export type ArrivalView = ArrivalPose & { look: number }

/** Closer than this, two avatars stand inside each other. */
export const TOO_CLOSE = 1
/** Further than this, they are too far off to be noticed or heard well. */
const TOO_FAR = 8
/** Two newcomers moving at once keep this far from everyone they know of. */
const SLOT_GAP = 1.8
/** Easy talking distance, then a wider ring once the near one is full. */
const RINGS = [2.2, 3.6]
/**
 * Directions around the person being joined, from where they face: to the side
 * of their view first (in sight of a headset, not between them and their own
 * camera), behind them last.
 */
const ANGLES = [60, -60, 90, -90, 30, -30, 0, 120, -120, 150, -150, 180].map((deg) => (deg * Math.PI) / 180)
/** A slot this much above or below the person being joined is another floor. */
const SAME_FLOOR = 0.5

/** How long after joining the first peer may still turn up and be joined. */
const WINDOW_MS = 30_000
/** When two people arrive together only one has to move; the other gives them this long. */
const YIELD_MS = 2_000
/** Keeps checking this long after settling, for someone who landed on the same spot. */
const SETTLE_MS = 5_000
/** Further than this from where we put them, they are walking by themselves. */
const MOVED = 0.3

/** With one friend ahead the camera stands this far aside (radians), or one's own avatar would cover them. */
const SHOULDER = 0.5
/** People moving about within this angle need no new view. */
const SAME_VIEW = 0.35

/** Height of the surface at (x, z) for someone coming from height `fromY`. */
type GroundAt = (x: number, z: number, fromY: number) => number | null

const gap = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z)

const turn = (a: number, b: number): number => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))

/** Turns `from` to the middle of the people around it. */
function facing(from: ArrivalPose, peers: ArrivalPeer[]): ArrivalView {
  const near = peers.filter((p) => gap(p, from) <= TOO_FAR)
  const dx = near.reduce((sum, p) => sum + p.x - from.x, 0)
  const dz = near.reduce((sum, p) => sum + p.z - from.z, 0)
  const ry = Math.hypot(dx, dz) < 0.1 ? from.ry : Math.atan2(dx, dz)
  return { x: from.x, y: from.y, z: from.z, ry, look: ry + Math.PI + (near.length === 1 ? SHOULDER : 0) }
}

/** The peer to stand next to, or null when `me` is already at a good distance. */
function toJoin(me: ArrivalPose, peers: ArrivalPeer[]): ArrivalPeer | null {
  const nearest = [...peers].sort((a, b) => gap(a, me) - gap(b, me) || (a.id < b.id ? -1 : 1))[0]
  if (!nearest) return null
  const distance = gap(nearest, me)
  return distance < TOO_CLOSE || distance > TOO_FAR ? nearest : null
}

/**
 * A free place next to `anchor`, facing the group; null when there is none.
 * The one closest to everybody wins, so three people make a triangle and not
 * a row. `from` picks the direction preferred among equals.
 */
export function placeBeside(anchor: ArrivalPeer, peers: ArrivalPeer[], groundAt: GroundAt, from = 0): ArrivalView | null {
  const group = peers.filter((p) => gap(p, anchor) <= TOO_FAR)
  for (const ring of RINGS) {
    let best: ArrivalPose | null = null
    let reach = Infinity
    for (let i = 0; i < ANGLES.length; i += 1) {
      const ry = anchor.ry + ANGLES[(from + i) % ANGLES.length]
      const x = anchor.x + Math.sin(ry) * ring
      const z = anchor.z + Math.cos(ry) * ring
      if (peers.some((p) => gap(p, { x, z }) < SLOT_GAP)) continue
      const y = groundAt(x, z, anchor.y + SAME_FLOOR)
      if (y === null || Math.abs(y - anchor.y) > SAME_FLOOR) continue
      const furthest = Math.max(...group.map((p) => gap(p, { x, z })))
      if (furthest > reach - 0.1) continue
      reach = furthest
      best = { x, y, z, ry: ry + Math.PI }
    }
    if (best) return facing(best, peers)
  }
  return null
}

/**
 * One arrival: call `next` a few times a second after joining. It returns a
 * pose and view to take, null for "stay", or 'done' once the newcomer is
 * settled, has started moving by themselves, or nobody showed up in time.
 */
export class Arrival {
  /** Where the newcomer was left, so their own steps can be told apart. */
  private left: ArrivalView | null = null
  private closeSince: number | null = null
  private settledAt: number | null = null

  private readonly selfId: string
  private readonly startedAt: number

  constructor(selfId: string, now: number) {
    this.selfId = selfId
    this.startedAt = now
  }

  next(now: number, me: ArrivalView, peers: ArrivalPeer[], groundAt: GroundAt): ArrivalView | 'done' | null {
    this.left ??= me
    if (gap(me, this.left) > MOVED || turn(me.look, this.left.look) > 0.01) return 'done'
    if (now - this.startedAt > WINDOW_MS) return 'done'
    if (this.settledAt !== null && now - this.settledAt > SETTLE_MS) return 'done'
    if (!peers.length) return null

    const anchor = toJoin(me, peers)
    if (anchor) {
      this.closeSince ??= now
      // Of two on the same spot the larger id moves; the other only does if that one stays put.
      const first = peers.every((p) => gap(p, me) >= TOO_CLOSE || this.selfId > p.id)
      if (!first && now - this.closeSince < YIELD_MS) return null
      this.closeSince = null
      // Landed on someone's spot: a direction of one's own keeps two people from picking the same one again and again.
      const from = this.settledAt === null ? 0 : [...this.selfId].reduce((sum, c) => sum + c.charCodeAt(0), 0)
      this.settledAt = now
      const place = placeBeside(anchor, peers, groundAt, from)
      if (place) this.left = place
      return place
    }
    this.closeSince = null
    const view = facing(me, peers)
    const turned = this.settledAt === null || Math.max(turn(view.look, me.look), turn(view.ry, me.ry)) > SAME_VIEW
    this.settledAt ??= now
    if (!turned) return null
    this.left = view
    return view
  }
}
