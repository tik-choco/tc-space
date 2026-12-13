export type TrackingStatus = 'searching' | 'tracking' | 'lost'

export const TRACKING_TIMEOUT_MS = 250

export class MarkerTracking {
  private status: TrackingStatus = 'searching'
  private consecutive = 0
  private lastSeen = -Infinity

  update(now: number, detected?: boolean): TrackingStatus {
    if (now - this.lastSeen >= TRACKING_TIMEOUT_MS) {
      if (this.status === 'tracking') this.status = 'lost'
      this.consecutive = 0
    }
    if (detected === true) {
      this.lastSeen = now
      this.consecutive += 1
      if (this.consecutive >= 2) this.status = 'tracking'
    } else if (detected === false) {
      this.consecutive = 0
    }
    return this.status
  }

  reset(): void {
    this.status = 'searching'
    this.consecutive = 0
    this.lastSeen = -Infinity
  }
}
