// Three people who have never been here: a PC starts a room and shares its
// invite link, a phone and an EMULATED headset (iwer, Meta Quest 3 profile)
// open it. Each does only what the screen offers, and the check follows them
// until everyone has found everyone and a conversation has gone round.
// Microphones are Chromium's synthetic beep.
//
//   npm run build && npm run test:e2e:newcomers   # previews dist/ on :4480
//   E2E_SHOTS_DIR=<dir>                           # steps.jsonl, screenshots
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { chat, distXZ, localState, log, runRoomCheck, sleep, waitFor, waitMutual } from './e2e-room.mjs'

/** Closer than this, two avatars stand inside each other (and a headset is inside a head). */
const APART = 1
/** Within this many degrees of straight ahead, a headset shows them without turning the head. */
const IN_VIEW = 45

function installHeadset() {
  const device = new window.IWER.XRDevice(window.IWER.metaQuest3)
  device.installRuntime({ forceInstall: true })
  device.position.set(0, 1.6, 0)
  device.controllers.left.position.set(-0.2, 1.0, -0.3)
  device.controllers.right.position.set(0.2, 1.0, -0.3)
  window.__headset = device
}

await runRoomCheck({
  name: 'newcomers',
  port: 4480,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
}, async ({ newPlayer, shots }) => {
  const wide = { viewport: { width: 1280, height: 720 } }
  const pc = await newPlayer('Paul', wide)
  const phone = await newPlayer('Fumi', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const vr = await newPlayer('Vera', wide, [{ path: 'node_modules/iwer/build/iwer.min.js' }, installHeadset])
  const all = [pc, phone, vr]
  const t0 = Date.now()
  const step = (who, did, more = {}) => {
    const line = { ms: Date.now() - t0, who, did, ...more }
    appendFileSync(`${shots}/steps.jsonl`, `${JSON.stringify(line)}\n`)
    log(JSON.stringify(line))
  }
  const shot = (p, name) => p.page.screenshot({ path: `${shots}/${name}-${p.tag}.png` })
  const press = (p, locator) => (p === phone ? locator.tap() : locator.click())

  // --- the PC starts a room from the first button on the page ---
  await pc.page.goto(pc.url, { waitUntil: 'load' })
  await sleep(1000)
  await shot(pc, '1-open')
  await pc.page.getByPlaceholder('Your name').fill('Paul')
  await pc.page.getByRole('button', { name: 'Start a room with a friend' }).click()
  await waitFor(pc.page, () => window.__vrsnsDebug?.phase === 'joined', null, 'Paul joined', 60_000)
  pc.id = await pc.page.evaluate(() => window.__vrsnsDebug.selfId)
  step('Paul', 'started a room')
  await sleep(800)
  await shot(pc, '2-joined')

  // --- the other two open the link Paul would send ---
  const link = new URL(pc.page.url())
  assert.ok(link.searchParams.get('room'), 'the room is in the link')
  await Promise.all([phone, vr].map(async (p) => {
    await p.page.goto(`${link.origin}${link.pathname}?room=${link.searchParams.get('room')}&debug`, { waitUntil: 'load' })
    await sleep(1000)
    await shot(p, '1-open')
    await p.page.getByPlaceholder('Your name').fill(p.tag)
    await press(p, p.page.locator('.join-submit'))
    await waitFor(p.page, () => window.__vrsnsDebug?.phase === 'joined', null, `${p.tag} joined`, 60_000)
    p.id = await p.page.evaluate(() => window.__vrsnsDebug.selfId)
    step(p.tag, 'opened the invite link and joined')
  }))
  await waitMutual(all)
  step('all', 'are connected')
  await sleep(1500)
  await Promise.all(all.map((p) => shot(p, '3-connected')))

  // --- can they see each other without moving first? ---
  const at = Object.fromEntries(await Promise.all(all.map(async (p) => [p.tag, await localState(p)])))
  const gaps = {}
  for (const [a, b] of [['Paul', 'Fumi'], ['Paul', 'Vera'], ['Fumi', 'Vera']]) gaps[`${a}-${b}`] = Number(distXZ(at[a], at[b]).toFixed(2))
  step('all', 'distance between them on arrival, metres', { gaps })
  // How far each would have to turn to look straight at each of the others, degrees.
  const turns = {}
  for (const a of all) for (const b of all) {
    if (a === b || gaps[`${a.tag}-${b.tag}`] === 0 || gaps[`${b.tag}-${a.tag}`] === 0) continue
    const d = Math.atan2(at[b.tag].x - at[a.tag].x, at[b.tag].z - at[a.tag].z) - at[a.tag].ry
    turns[`${a.tag}>${b.tag}`] = Math.round(Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) * 180 / Math.PI)
  }
  step('all', 'angle off each one\'s heading at which the others stand, degrees', { turns })

  for (const p of all) {
    const skip = p.page.locator('.onboarding-close')
    if (await skip.count()) await press(p, skip)
  }
  await sleep(500)
  await Promise.all(all.map((p) => shot(p, '4-tour-closed')))
  await press(vr, vr.page.locator('.xr-toggle'))
  await waitFor(vr.page, () => window.__vrsnsDebug.xr.presenting, null, 'presenting')
  step('Vera', 'entered VR (emulated)')
  await sleep(1000)
  await Promise.all(all.map((p) => shot(p, '5-vr')))

  if (!process.argv.includes('--measure')) {
    for (const [pair, gap] of Object.entries(gaps)) assert.ok(gap >= APART, `${pair} arrive ${gap} m apart`)
    for (const [pair, deg] of Object.entries(turns)) assert.ok(deg <= IN_VIEW, `${pair}: ${deg} degrees aside`)
  }

  // --- the conversation goes round: everyone speaks, everyone else hears and sees who ---
  const micOn = {
    Paul: () => pc.page.locator('.voice-pill').click(),
    Fumi: () => phone.page.locator('.m-meta button').last().tap(),
    Vera: async () => {
      await vr.page.evaluate(() => window.__headset.controllers.left.updateButtonValue('x-button', 1))
      await sleep(200)
      await vr.page.evaluate(() => window.__headset.controllers.left.updateButtonValue('x-button', 0))
    },
  }
  for (const p of all) {
    await micOn[p.tag]()
    await Promise.all(all.filter((o) => o !== p).map((o) => waitFor(
      o.page, (id) => window.__vrsnsDebug.voice.peers[id]?.speaking, p.id, `${o.tag} hears ${p.tag}`)))
    step(p.tag, 'spoke, heard by the other two')
  }
  // One after the other: the synthetic microphones beep once a second, not necessarily together.
  for (const name of ['Paul', 'Fumi']) {
    await waitFor(vr.page, (n) => window.__vrsnsDebug.xr.voiceHud().view.speakers.some((s) => s.name === n), name, `the headset names ${name}`)
  }
  await chat(pc, [phone, vr], 'hi both')
  await chat(phone, [pc, vr], 'hello from the phone')
  step('all', 'talked and chatted')
  await Promise.all(all.map((p) => shot(p, '6-talking')))

  // --- the phone reloads the page: same place, and everyone finds everyone again ---
  if (!process.argv.includes('--measure')) {
    const before = await localState(phone)
    await phone.page.reload({ waitUntil: 'load' })
    await Promise.all([pc, vr].map((p) => p.page.evaluate((id) => { delete window.__vrsnsDebug.states[id] }, phone.id)))
    phone.id = await phone.joined()
    await waitMutual(all)
    step('Fumi', 'reloaded the page and found the others again')
    await sleep(2000)
    const back = await localState(phone)
    assert.ok(distXZ(before, back) < 0.1, `back where they stood: ${JSON.stringify([before, back])}`)
  }
})
