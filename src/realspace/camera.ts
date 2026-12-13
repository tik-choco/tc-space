export type CameraError = 'denied' | 'unavailable' | 'insecure' | 'failed'
export type CameraResult = { ok: true; stream: MediaStream } | { ok: false; error: CameraError }

const CONSTRAINTS: MediaStreamConstraints = {
  video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  audio: false,
}

export class CameraSession {
  private generation = 0
  private stream: MediaStream | null = null
  private readonly mediaDevices: Pick<MediaDevices, 'getUserMedia'> | undefined
  private readonly secure: boolean
  onEnded?: () => void

  constructor(mediaDevices: Pick<MediaDevices, 'getUserMedia'> | undefined = globalThis.navigator?.mediaDevices,
    secure = globalThis.isSecureContext !== false) {
    this.mediaDevices = mediaDevices
    this.secure = secure
  }

  async start(): Promise<CameraResult> {
    this.stop()
    const generation = this.generation
    if (!this.secure) return { ok: false, error: 'insecure' }
    if (!this.mediaDevices?.getUserMedia) return { ok: false, error: 'unavailable' }

    try {
      const stream = await this.mediaDevices.getUserMedia(CONSTRAINTS)
      if (generation !== this.generation) {
        stream.getTracks().forEach((track) => track.stop())
        return { ok: false, error: 'failed' }
      }
      this.stream = stream
      const videoTracks = stream.getVideoTracks()
      if (!videoTracks.length || videoTracks.some((track) => track.readyState === 'ended')) {
        this.stop()
        return { ok: false, error: 'unavailable' }
      }
      for (const track of stream.getTracks()) track.addEventListener('ended', this.handleEnded)
      return { ok: true, stream }
    } catch (error) {
      if (generation === this.generation) this.stop()
      const name = (error as { name?: string } | null)?.name
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        return { ok: false, error: 'denied' }
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
        return { ok: false, error: 'unavailable' }
      }
      return { ok: false, error: 'failed' }
    }
  }

  stop(): void {
    this.generation += 1
    const stream = this.stream
    this.stream = null
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener('ended', this.handleEnded)
      track.stop()
    }
  }

  private handleEnded = () => {
    if (!this.stream) return
    this.stop()
    this.onEnded?.()
  }
}
