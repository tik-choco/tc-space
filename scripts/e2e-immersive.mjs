// Immersive VR in a shared room, with an EMULATED headset (iwer, Meta Quest 3
// profile): a VR player, a PC and a phone join one real room. What is asserted
// is what the PC RENDERS for the VR player, against positions computed here
// from the emulated device. Nothing here shows how a real headset tracks,
// performs or feels.
//
//   npm run build && npm run test:e2e:immersive  # previews dist/ on :4474
//   E2E_SHOTS_DIR=<dir>                          # screenshots and frames.json
import assert from 'node:assert/strict'
import {
  FRAME_NOTE, chat, distXZ, frameTimes, localState, log, runRoomCheck, sleep, waitFor, waitMutual,
} from './e2e-room.mjs'

const HEAD = { x: 0, y: 1.6, z: 0 }
/** The default avatar's eye height over the wire format's reference eye height (see AvatarRig). */
const SCALE = 1.36 / 1.6

function installHeadset() {
  const device = new window.IWER.XRDevice(window.IWER.metaQuest3)
  device.installRuntime({ forceInstall: true }) // headless Chromium has its own, deviceless navigator.xr
  device.position.set(0, 1.6, 0)
  device.controllers.left.position.set(-0.2, 1.0, -0.3)
  device.controllers.right.position.set(0.2, 1.0, -0.3)
  window.__headset = device
}

const near = (a, b, tolerance, what) => {
  const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
  assert.ok(d < tolerance, `${what}: off by ${d.toFixed(3)} m, got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))

await runRoomCheck({
  name: 'immersive',
  port: 4474,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
}, async ({ newPlayer, shots, save }) => {
  const room = `xr-${Date.now().toString(36)}`
  const wide = { viewport: { width: 1280, height: 720 } }
  const vr = await newPlayer('Vera', wide, [{ path: 'node_modules/iwer/build/iwer.min.js' }, installHeadset])
  const pc = await newPlayer('Paul', wide)
  const phone = await newPlayer('Fumi', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const all = [vr, pc, phone]
  await Promise.all(all.map(async (p) => { p.id = await p.join(room) }))
  await waitMutual(all)

  const toggle = vr.page.locator('.xr-toggle')
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
  assert.equal(await pc.page.locator('.xr-toggle').count(), 0, 'no button without a headset')
  assert.equal(await phone.page.locator('.xr-toggle').count(), 0, 'no button on the phone')

  // The PC steps back until Vera is in view; the phone steps aside.
  await pc.page.keyboard.down('s')
  await sleep(900)
  await pc.page.keyboard.up('s')
  await phone.page.keyboard.down('a')
  await sleep(700)
  await phone.page.keyboard.up('a')
  await pc.page.keyboard.press('g') // first person, so the watcher's own avatar is out of the picture
  await sleep(700)

  const headset = (fn, arg) => vr.page.evaluate(fn, arg)
  const xr = () => headset(() => {
    const { presenting, sentPoses, rig, moveMode, turnMode } = window.__vrsnsDebug.xr
    return { presenting, sentPoses, rig, moveMode, turnMode }
  })
  const rendered = () => pc.page.evaluate((id) => window.__vrsnsDebug.xr.remoteAvatar(id), vr.id)
  const shot = (p, name) => p.page.screenshot({ path: `${shots}/${name}.png` })
  const place = (part, x, y, z) => headset(({ part, x, y, z }) => {
    const d = window.__headset
    ;(part === 'head' ? d : d.controllers[part]).position.set(x, y, z)
  }, { part, x, y, z })
  const stick = async (hand, x, y, ms) => {
    await headset(({ hand, x, y }) => window.__headset.controllers[hand].updateAxes('thumbstick', x, y), { hand, x, y })
    await sleep(ms)
    await headset((hand) => window.__headset.controllers[hand].updateAxes('thumbstick', 0, 0), hand)
    await sleep(500)
  }
  const press = async (hand, button) => {
    await headset(({ hand, button }) => window.__headset.controllers[hand].updateButtonValue(button, 1), { hand, button })
    await sleep(200)
    await headset(({ hand, button }) => window.__headset.controllers[hand].updateButtonValue(button, 0), { hand, button })
    await sleep(200)
  }
  /** A point in the user's room, standing at `head` and facing `ry`, as the PC should draw it. */
  const expected = (root, ry, p, head = HEAD) => {
    const right = (p.x - head.x) * SCALE
    const ahead = -(p.z - head.z) * SCALE
    return {
      x: root.x - Math.cos(ry) * right + Math.sin(ry) * ahead,
      y: root.y + p.y * SCALE,
      z: root.z + Math.sin(ry) * right + Math.cos(ry) * ahead,
    }
  }
  const enter = async () => {
    await toggle.click()
    await waitFor(vr.page, () => window.__vrsnsDebug.xr.presenting, null, 'presenting')
    await waitFor(pc.page, (id) => window.__vrsnsDebug.xr.remotePoses[id], vr.id, 'the PC receives the pose')
    await sleep(800)
  }
  const ended = async () => {
    await waitFor(vr.page, () => !window.__vrsnsDebug.xr.presenting, null, 'the session ends')
    // iwer borrows the canvas for its own full-page view and hands it back as the LAST child, over the HUD.
    await headset(() => { const c = document.querySelector('.world-canvas'); c.parentElement.prepend(c) })
    await waitFor(pc.page, (id) => !window.__vrsnsDebug.xr.remotePoses[id], vr.id, 'the PC drops the pose')
  }

  const frames = [await frameTimes(vr, 'before VR'), await frameTimes(pc, 'PC, before VR')]
  await shot(pc, 'pc-1-before')
  await shot(vr, 'vr-1-before')
  const desktop = await headset(() => {
    const c = document.querySelector('canvas')
    return { w: c.width, h: c.height }
  })
  const start = await localState(vr)

  // --- enter: head and both hands, in the right places ---
  await enter()
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
  let me = await localState(vr)
  assert.ok(distXZ(start, me) < 0.05, `entering moved the avatar by ${distXZ(start, me)} m`)
  assert.ok(Math.abs(wrap(me.ry - start.ry)) < 0.05, 'entering keeps the avatar\'s heading')
  const raised = { left: { x: -0.45, y: 1.75, z: -0.25 }, right: { x: 0.3, y: 1.2, z: -0.45 } }
  await place('left', -0.45, 1.75, -0.25)
  await place('right', 0.3, 1.2, -0.45)
  await sleep(1200)
  let seen = await rendered()
  near(seen.left, expected(me, me.ry, raised.left), 0.05, 'left hand')
  near(seen.right, expected(me, me.ry, raised.right), 0.05, 'right hand')
  near(seen.head, expected(me, me.ry, HEAD), 0.08, 'head')
  await shot(pc, 'pc-2-hands')
  await shot(phone, 'phone-2-hands')
  await shot(vr, 'vr-2-presenting')
  frames.push(await frameTimes(vr, 'in VR (emulated)'), await frameTimes(pc, 'PC, watching VR'))
  log('head and both hands OK')

  // --- walking in the real room moves the avatar once, by the same distance ---
  for (let i = 1; i <= 20; i++) {
    await headset((k) => {
      const d = window.__headset
      d.position.set(0, 1.6, -0.7 * k)
      d.controllers.left.position.set(-0.45, 1.75, -0.25 - 0.7 * k)
      d.controllers.right.position.set(0.3, 1.2, -0.45 - 0.7 * k)
    }, i / 20)
    await sleep(40)
  }
  await sleep(800)
  const walked = await localState(vr)
  assert.ok(Math.abs(distXZ(me, walked) - 0.7) < 0.05, `0.7 m step moved the avatar ${distXZ(me, walked)} m`)
  seen = await rendered()
  near(seen.left, expected(walked, walked.ry, raised.left), 0.05, 'left hand after walking')
  log('room-scale walking OK')

  // --- sticks ---
  await stick('left', 0.1, -0.1, 500)
  assert.ok(distXZ(walked, await localState(vr)) < 0.02, 'a resting stick does not drift')
  await stick('left', 0, -1, 1000)
  me = await localState(vr)
  const ahead = (me.x - walked.x) * Math.sin(walked.ry) + (me.z - walked.z) * Math.cos(walked.ry)
  assert.ok(ahead > 1 && ahead > distXZ(walked, me) * 0.99, `stick forward went ${ahead} m ahead of ${distXZ(walked, me)} m`)
  const yaw = (await xr()).rig.yaw
  await stick('right', 1, 0, 900) // held: still one step
  assert.ok(Math.abs(wrap((await xr()).rig.yaw - yaw) + Math.PI / 6) < 0.01, 'one 30 degree step to the right per flick')
  assert.ok(distXZ(me, await localState(vr)) < 0.02, 'turning happens around the head')
  await stick('left', 0, -1, 600)
  const turned = await localState(vr)
  const course = Math.atan2(turned.x - me.x, turned.z - me.z)
  assert.ok(Math.abs(wrap(course - (walked.ry - Math.PI / 6))) < 0.05, 'forward follows the new view direction')
  log('stick movement and snap turn OK')

  // --- settings panel: point at "Teleport" and pull the trigger, then use it ---
  await press('right', 'b-button')
  await shot(vr, 'vr-3-menu')
  await place('right', 0.25, 1.5975, -1) // straight in front of that button; the head is at z = -0.7
  await sleep(300)
  await press('right', 'trigger')
  assert.equal((await xr()).moveMode, 'teleport')
  await press('right', 'b-button')
  await stick('left', 0, -1, 600)
  const jumped = await localState(vr)
  const leap = distXZ(turned, jumped)
  assert.ok(leap > 1 && leap < 10, `teleported ${leap} m`)
  assert.ok(Math.abs(wrap(Math.atan2(jumped.x - turned.x, jumped.z - turned.z) - course)) < 0.2, 'teleport goes where the hand points')

  // --- a lost controller, and the mute button ---
  await headset(() => { window.__headset.controllers.left.connected = false })
  await waitFor(pc.page, (id) => {
    const x = window.__vrsnsDebug.xr
    return x.remotePoses[id]?.left === null && x.remoteAvatar(id).left === null
  }, vr.id, 'the lost hand disappears')
  assert.ok((await rendered()).right, 'the other hand stays')
  await headset(() => { window.__headset.controllers.left.connected = true })
  await waitFor(pc.page, (id) => window.__vrsnsDebug.xr.remoteAvatar(id).left, vr.id, 'the hand comes back')
  await headset(() => { window.__headset.primaryInputMode = 'hand' })
  await sleep(800)
  const bare = await rendered()
  assert.ok(bare.left && bare.right, 'hands show without controllers too')
  await headset(() => { window.__headset.primaryInputMode = 'controller' })
  await sleep(500)
  await press('left', 'x-button')
  await waitFor(vr.page, () => document.querySelector('.voice-pill.is-on'), null, 'X turns the mic on')
  await press('left', 'x-button')
  await waitFor(vr.page, () => document.querySelector('.voice-pill.is-off'), null, 'X turns the mic off')
  log('hand loss and mic button OK')

  // --- the others keep playing, and everyone can talk ---
  const pcBefore = await localState(pc)
  await pc.page.keyboard.down('a')
  await sleep(700)
  await pc.page.keyboard.up('a')
  await sleep(500)
  const pcAfter = await localState(pc)
  assert.ok(distXZ(pcBefore, pcAfter) > 0.5, 'the PC can move during VR')
  await waitFor(vr.page, ({ id, to }) => {
    const s = window.__vrsnsDebug.states[id]
    return Math.hypot(s.x - to.x, s.z - to.z) < 0.1
  }, { id: pc.id, to: pcAfter }, 'VR sees the PC move')
  await chat(pc, [vr, phone], 'hi from the PC')
  await chat(phone, [vr, pc], 'hi from the phone')

  // --- leave with the headset's own menu, then play on the desktop ---
  await headset(() => window.__headset.activeSession.end())
  await ended()
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(await headset(() => {
    const c = document.querySelector('canvas')
    return { w: c.width, h: c.height }
  }), desktop, 'the canvas size is restored')
  await sleep(700)
  await shot(pc, 'pc-3-after')
  await shot(vr, 'vr-4-after')
  me = await localState(vr)
  await vr.page.keyboard.down('w')
  await sleep(700)
  await vr.page.keyboard.up('w')
  await sleep(200)
  assert.ok(distXZ(me, await localState(vr)) > 0.5, 'the keyboard works again after VR')
  log('exit OK')

  // --- again: exit with the button, then rejoin, then leave the room from inside VR ---
  await enter()
  await toggle.dispatchEvent('click') // the emulator's view covers the page while presenting
  await ended()
  await vr.page.reload({ waitUntil: 'load' })
  vr.id = await vr.joined()
  await waitMutual([vr, pc])
  await toggle.waitFor()
  await enter()
  assert.ok((await rendered()).right, 'hands are back after rejoining')
  await vr.page.locator('.hud-menu-btn').dispatchEvent('click')
  await vr.page.getByRole('button', { name: 'Leave', exact: true }).dispatchEvent('click')
  await waitFor(vr.page, () => window.__vrsnsDebug.phase === 'idle', null, 'left the room')
  await waitFor(vr.page, () => !window.__headset.activeSession, null, 'leaving the room ends VR')
  log('re-entry, rejoin and leaving from VR OK')

  save('frames.json', { note: FRAME_NOTE, emulator: 'iwer 2.9.2, metaQuest3 profile', frames })
  log(JSON.stringify(frames))
})
