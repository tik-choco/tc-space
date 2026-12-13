import { expect, it, vi } from 'vitest'
import { CameraSession } from './camera'

function testStream() {
  const track = () => Object.assign(new EventTarget(), { stop: vi.fn(), readyState: 'live' })
  const first = track()
  const second = track()
  const stream = { getTracks: () => [first, second], getVideoTracks: () => [first] } as unknown as MediaStream
  return { stream, first, second }
}

it.each([
  ['NotAllowedError', 'denied'],
  ['NotFoundError', 'unavailable'],
  ['NotReadableError', 'unavailable'],
  ['OtherError', 'failed'],
])('classifies %s and only asks for video', async (name, error) => {
  const getUserMedia = vi.fn().mockRejectedValue({ name })
  const camera = new CameraSession({ getUserMedia }, true)
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(await camera.start()).toEqual({ ok: false, error })
  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
    audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  })
})

it('does not request media in an insecure context or without a camera API', async () => {
  const getUserMedia = vi.fn()
  expect(await new CameraSession({ getUserMedia }, false).start()).toEqual({ ok: false, error: 'insecure' })
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(await new CameraSession(undefined, true).start()).toEqual({ ok: false, error: 'unavailable' })
})

it('stops an active stream once and removes ended listeners', async () => {
  const { stream, first, second } = testStream()
  const camera = new CameraSession({ getUserMedia: async () => stream }, true)
  camera.onEnded = vi.fn()
  expect(await camera.start()).toEqual({ ok: true, stream })
  camera.stop()
  camera.stop()
  first.dispatchEvent(new Event('ended'))
  expect(first.stop).toHaveBeenCalledOnce()
  expect(second.stop).toHaveBeenCalledOnce()
  expect(camera.onEnded).not.toHaveBeenCalled()
})

it('stops every track from a request that resolves after cancellation', async () => {
  const { stream, first, second } = testStream()
  let resolve!: (stream: MediaStream) => void
  const camera = new CameraSession({ getUserMedia: () => new Promise((done) => { resolve = done }) }, true)
  const pending = camera.start()
  camera.stop()
  resolve(stream)
  expect(await pending).toMatchObject({ ok: false })
  expect(first.stop).toHaveBeenCalledOnce()
  expect(second.stop).toHaveBeenCalledOnce()
})

it('stops the stream and notifies once when a track ends', async () => {
  const { stream, first, second } = testStream()
  const camera = new CameraSession({ getUserMedia: async () => stream }, true)
  camera.onEnded = vi.fn()
  await camera.start()
  first.dispatchEvent(new Event('ended'))
  second.dispatchEvent(new Event('ended'))
  expect(first.stop).toHaveBeenCalledOnce()
  expect(second.stop).toHaveBeenCalledOnce()
  expect(camera.onEnded).toHaveBeenCalledOnce()
})
