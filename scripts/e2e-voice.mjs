// Voice in a small room: a real WebRTC track reaches the listener through the
// spatial graph, and the participant panel controls it. The microphone is
// Chromium's built-in synthetic beep; no real voice is ever captured.
//
//   npm run build && npm run test:e2e:voice      # previews dist/ on :4476
//   E2E_SHOTS_DIR=<dir>
// Echo cancellation, real microphones and how it sounds are NOT covered.
import assert from 'node:assert/strict'
import { localState, log, runRoomCheck, sleep, waitFor, waitMutual } from './e2e-room.mjs'

await runRoomCheck({
  name: 'voice',
  port: 4476,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
}, async ({ newPlayer, shots }) => {
  const room = `voice-${Date.now().toString(36)}`
  const pc = await newPlayer('Paul', { viewport: { width: 1280, height: 720 } })
  const phone = await newPlayer('Fumi', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const third = await newPlayer('Vera', { viewport: { width: 1280, height: 720 } })
  const all = [pc, phone, third]
  await Promise.all(all.map(async (p) => { p.id = await p.join(room) }))
  await waitMutual(all)

  const voiceOf = (listener, id) => listener.page.evaluate((id) => window.__vrsnsDebug.voice.peers[id], id)
  const speaking = (listener, id, on) => waitFor(
    listener.page, ({ id, on }) => window.__vrsnsDebug.voice.peers[id]?.speaking === on, { id, on },
    `${listener.tag} ${on ? 'hears speech' : 'hears silence'}`)

  // --- two people talk at once, and a third hears both ---
  await pc.page.locator('.voice-pill').click()
  await phone.page.locator(".m-meta button").last().click()
  for (const [listener, id] of [[third, pc.id], [third, phone.id], [phone, pc.id], [pc, phone.id]]) {
    await speaking(listener, id, true)
    const v = await voiceOf(listener, id)
    assert.ok(v.spatial && v.hasTrack && v.position, `spatial playback: ${JSON.stringify(v)}`)
  }
  await speaking(third, pc.id, false) // the beep pauses between beats
  log('voices arrive, speaking turns on and off')

  // --- the panel: who speaks, volume, mute ---
  const row = third.page.locator(`.voice-panel [data-peer-id="${pc.id}"]`)
  await third.page.locator('.peer-pill').click()
  await row.waitFor()
  await waitFor(third.page, (id) => document.querySelector(`[data-peer-id="${id}"]`)?.dataset.speaking === 'true', pc.id, 'the row shows who speaks')
  await third.page.screenshot({ path: `${shots}/pc-panel.png` })
  const stood = await localState(third)
  await row.locator('input[type=range]').focus()
  for (const key of ['ArrowLeft', 'ArrowLeft', 'w', 'v']) await third.page.keyboard.press(key, { delay: 120 })
  assert.equal((await voiceOf(third, pc.id)).gain, 0.9, 'two steps down is 90 %')
  const after = await localState(third)
  assert.ok(Math.hypot(after.x - stood.x, after.z - stood.z) < 0.01, 'keys in the panel do not move the avatar')
  assert.equal(await third.page.locator('.voice-pill.is-off').count(), 1, 'nor toggle the mic')
  await row.locator('button').click()
  assert.equal(await row.locator('button').getAttribute('aria-pressed'), 'true')
  assert.equal((await voiceOf(third, pc.id)).gain, 0, 'muted')
  assert.equal((await voiceOf(third, phone.id)).gain, 1, 'only that person')
  await speaking(third, pc.id, true) // a muted person still shows as speaking
  await third.page.screenshot({ path: `${shots}/pc-panel-muted.png` })
  await third.page.keyboard.press('Escape')
  await row.waitFor({ state: 'detached' })

  await phone.page.locator('.peer-pill').click()
  await phone.page.locator('.voice-panel').waitFor()
  await phone.page.screenshot({ path: `${shots}/phone-panel.png` })
  const box = await phone.page.locator('.voice-panel').boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 390, `the panel fits the phone: ${JSON.stringify(box)}`)
  await phone.page.locator('.voice-panel .voice-panel-head .voice-icon-btn').click()
  log('panel OK')

  // --- the voice comes from where the person stands ---
  const from = (await voiceOf(third, pc.id)).position
  await pc.page.keyboard.down('a')
  await sleep(1000)
  await pc.page.keyboard.up('a')
  await sleep(1000)
  const to = (await voiceOf(third, pc.id)).position
  const at = await localState(pc)
  assert.ok(Math.hypot(to[0] - from[0], to[2] - from[2]) > 1, 'the voice moved')
  assert.ok(Math.hypot(to[0] - at.x, to[2] - at.z) < 0.1, 'to where the speaker is')

  // --- mic off, rejoin, and talk again ---
  await pc.page.locator('.voice-pill').click()
  await speaking(third, pc.id, false)
  await sleep(1500)
  assert.equal((await voiceOf(third, pc.id))?.speaking ?? false, false, 'silent after the mic is off')
  const oldId = pc.id
  await pc.page.reload({ waitUntil: 'load' })
  pc.id = await pc.joined()
  await waitMutual(all)
  await pc.page.locator('.voice-pill').click()
  await speaking(third, pc.id, true)
  const left = await third.page.evaluate(() => ({
    voices: Object.keys(window.__vrsnsDebug.voice.peers).length,
    elements: document.querySelectorAll('audio').length,
  }))
  log(`node id after reload: ${oldId === pc.id ? 'same' : 'new'}; players left over: ${JSON.stringify(left)}`)
  await waitFor(third.page, () => Object.keys(window.__vrsnsDebug.voice.peers).length === 2, null, 'the old voice is cleaned up')
  assert.equal((await voiceOf(third, pc.id)).muted, oldId === pc.id, 'a mute follows the id, never the name')
  log('rejoin OK')
})
