import { expect, it } from 'vitest'
import { MarkerTracking, TRACKING_TIMEOUT_MS } from './tracking'

it('requires consecutive detections at acquisition and reacquisition', () => {
  const tracker = new MarkerTracking()
  expect(tracker.update(0)).toBe('searching')
  expect(tracker.update(50, true)).toBe('searching')
  expect(tracker.update(80, false)).toBe('searching')
  expect(tracker.update(100, true)).toBe('searching')
  expect(tracker.update(145)).toBe('searching')
  expect(tracker.update(150, true)).toBe('tracking')
  expect(tracker.update(220, false)).toBe('tracking')
  expect(tracker.update(150 + TRACKING_TIMEOUT_MS - 1)).toBe('tracking')
  expect(tracker.update(150 + TRACKING_TIMEOUT_MS)).toBe('lost')
  expect(tracker.update(420, true)).toBe('lost')
  expect(tracker.update(700, true)).toBe('lost')
  expect(tracker.update(765, true)).toBe('tracking')
  tracker.reset()
  expect(tracker.update(800, true)).toBe('searching')
})
