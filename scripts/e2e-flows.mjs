// Everyday flow with a PC and a phone in one real room: join, see each other,
// move, chat, leave, rejoin. Also records frame times and screenshots.
//
//   npm run build && npm run test:e2e:flows      # previews dist/ on :4473
//   E2E_SHOTS_DIR=<dir>                          # screenshots and frames.json
// Needs the public signaling relays (see e2e-sync.mjs), so it is a manual check.
import assert from 'node:assert/strict'
import { FRAME_NOTE, chat, distXZ, frameTimes, localState, log, runRoomCheck, sleep, waitFor, waitMutual } from './e2e-room.mjs'

await runRoomCheck({ name: 'flows', port: 4473 }, async ({ newPlayer, shots, save }) => {
  const room = `flows-${Date.now().toString(36)}`
  const pc = await newPlayer('Paul', { viewport: { width: 1280, height: 720 } })
  const phone = await newPlayer('Fumi', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const all = [pc, phone]
  ;[pc.id, phone.id] = await Promise.all(all.map((p) => p.join(room)))
  await waitMutual(all)
  log('joined and discovered')
  const frames = []
  for (const p of all) frames.push(await frameTimes(p, 'room, two players, idle'))
  await Promise.all(all.map((p) => p.page.screenshot({ path: `${shots}/${p.tag}-joined.png` })))

  /** Moves one player and checks the other's copy lands on the same spot. */
  const checkMove = async (mover, viewer, act) => {
    const from = await localState(mover)
    await act()
    await sleep(700)
    const to = await localState(mover)
    assert.ok(distXZ(from, to) > 0.5, `${mover.tag} moved only ${distXZ(from, to)} m`)
    await waitFor(viewer.page, ({ id, to }) => {
      const s = window.__vrsnsDebug.states[id]
      return Math.hypot(s.x - to.x, s.z - to.z) < 0.1
    }, { id: mover.id, to }, `${viewer.tag} sees ${mover.tag} at the new spot`)
  }
  await checkMove(pc, phone, async () => {
    await pc.page.keyboard.down('a')
    await sleep(900)
    await pc.page.keyboard.up('a')
  })
  const stick = await phone.page.locator('.joystick').boundingBox()
  assert.ok(stick, 'the phone shows the joystick')
  const [cx, cy] = [stick.x + stick.width / 2, stick.y + stick.height / 2]
  const touch = await phone.ctx.newCDPSession(phone.page)
  await checkMove(phone, pc, async () => {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy }] })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx + 40, y: cy }] })
    await sleep(900)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  })
  log('movement both ways')

  await chat(pc, [phone], 'hello from the PC')
  await chat(phone, [pc], 'hello from the phone')
  await Promise.all(all.map((p) => p.page.screenshot({ path: `${shots}/${p.tag}-chat.png` })))
  log('chat both ways')

  // Leave by reload: the app resumes the room by itself, as after closing the tab.
  await phone.page.reload({ waitUntil: 'load' })
  phone.id = await phone.joined()
  await waitMutual(all)
  await checkMove(pc, phone, async () => {
    await pc.page.keyboard.down('d')
    await sleep(900)
    await pc.page.keyboard.up('d')
  })
  await chat(phone, [pc], 'back again')
  for (const p of all) frames.push(await frameTimes(p, 'after the phone rejoined'))
  await Promise.all(all.map((p) => p.page.screenshot({ path: `${shots}/${p.tag}-rejoined.png` })))
  save('frames.json', { note: FRAME_NOTE, frames })
  log(JSON.stringify(frames))
})
