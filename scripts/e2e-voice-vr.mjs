// Talking with a PC while staying in VR: one room, one uninterrupted session of
// an EMULATED headset (iwer, Meta Quest 3 profile). Each player's microphone is
// a synthetic tone of its own pitch, and the sound is measured where the app
// hands it to the speakers, left and right apart, so the check knows whose
// voice comes out, on which side, and that nobody hears themselves. It also
// checks the display the wearer sees in VR: own mic state and who is talking.
//
//   npm run build && npm run test:e2e:voice-vr   # previews dist/ on :4479
//   E2E_SHOTS_DIR=<dir>                          # voice-vr.jsonl, screenshots
// NOT covered: a real headset, its microphone and speakers, echo, sound quality.
// The browser's own capture path is covered by e2e-voice and e2e-immersive.
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { distXZ, localState, log, runRoomCheck, sleep, waitFor, waitMutual } from './e2e-room.mjs'

const VR_HZ = 500
const PC_HZ = 1300
/** dB at the tone's pitch in the speaker signal. Measured: 30+ dB apart from silence. */
const HEARD = -60
const SILENT = -75

function installHeadset() {
  const device = new window.IWER.XRDevice(window.IWER.metaQuest3)
  device.installRuntime({ forceInstall: true })
  device.stereoEnabled = true
  device.position.set(0, 1.6, 0)
  device.controllers.left.position.set(-0.2, 1.0, -0.3)
  device.controllers.right.position.set(0.2, 1.0, -0.3)
  window.__headset = device
}

/** A microphone that plays `__tone.hz` while `__tone.talk(true)`, and a tap on everything sent to the speakers. */
function installSound() {
  const connect = AudioNode.prototype.connect
  const taps = []
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to === this.context.destination) {
      const split = this.context.createChannelSplitter(2)
      connect.call(this, split)
      taps.push([0, 1].map((channel) => {
        const a = this.context.createAnalyser()
        a.fftSize = 8192
        a.smoothingTimeConstant = 0
        connect.call(split, a, channel)
        return a
      }))
    }
    return connect.call(this, to, ...rest)
  }
  let gain = null
  let talking = false
  const tone = (window.__tone = {
    hz: 0,
    asked: 0,
    /** How the next permission request is answered: null = granted, 'refuse', or 'never'. */
    answer: null,
    talk(on) { talking = on; if (gain) gain.gain.value = on ? 0.3 : 0 },
    /** [left, right] dB at `hz` in what reaches the speakers. */
    out: (hz) => [0, 1].map((side) => Math.max(-200, ...taps.map((pair) => {
      const a = pair[side]
      const bins = new Float32Array(a.frequencyBinCount)
      a.getFloatFrequencyData(bins)
      const at = Math.round(hz / (a.context.sampleRate / a.fftSize))
      return Math.max(...bins.subarray(at - 3, at + 4))
    }))),
  })
  navigator.mediaDevices.getUserMedia = async () => {
    tone.asked++
    const answer = tone.answer
    tone.answer = null
    if (answer === 'refuse') throw new DOMException('test', 'NotAllowedError')
    if (answer === 'never') await new Promise(() => {})
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    osc.frequency.value = tone.hz
    gain = ctx.createGain()
    gain.gain.value = talking ? 0.3 : 0
    const out = ctx.createMediaStreamDestination()
    osc.connect(gain).connect(out)
    osc.start()
    await ctx.resume()
    return out.stream
  }
}

await runRoomCheck({ name: 'voice-vr', port: 4479 }, async ({ newPlayer, shots }) => {
  const room = `voicevr-${Date.now().toString(36)}`
  const wide = { viewport: { width: 1280, height: 720 } }
  const vr = await newPlayer('Vera', wide, [{ path: 'node_modules/iwer/build/iwer.min.js' }, installHeadset, installSound])
  const pc = await newPlayer('Paul', wide, [installSound])
  await Promise.all([vr, pc].map(async (p) => { p.id = await p.join(room) }))
  await waitMutual([vr, pc])
  vr.hz = VR_HZ
  pc.hz = PC_HZ
  for (const p of [vr, pc]) await p.page.evaluate((hz) => { window.__tone.hz = hz }, p.hz)
  await pc.page.keyboard.down('s') // a few metres apart, so voices have a direction
  await sleep(900)
  await pc.page.keyboard.up('s')

  const inVr = (fn, arg) => vr.page.evaluate(fn, arg)
  const talk = (p, on) => p.page.evaluate((on) => window.__tone.talk(on), on)
  const pressX = async () => {
    await inVr(() => window.__headset.controllers.left.updateButtonValue('x-button', 1))
    await sleep(200)
    await inVr(() => window.__headset.controllers.left.updateButtonValue('x-button', 0))
  }
  const mic = (p, state) => waitFor(p.page, (s) => document.querySelector(`.voice-pill.is-${s}`), state, `${p.tag} mic ${state}`)
  const look = (yaw) => inVr((y) => window.__headset.quaternion.set(0, Math.sin(y / 2), 0, Math.cos(y / 2)), yaw)
  const hears = (p, from) => p.page.evaluate((hz) => window.__tone.out(hz), from.hz)
  /** `to` hears (or stops hearing) `from`: speaker signal, speaking state and the panel row all agree. */
  const expectVoice = async (to, from, on) => {
    await waitFor(to.page, ({ id, hz, on, HEARD, SILENT }) => {
      const level = Math.max(...window.__tone.out(hz))
      const row = document.querySelector(`.voice-panel [data-peer-id="${id}"]`)
      return (on ? level > HEARD : level < SILENT)
        && (window.__vrsnsDebug.voice.peers[id]?.speaking ?? false) === on
        && row?.dataset.speaking === String(on)
    }, { id: from.id, hz: from.hz, on, HEARD, SILENT }, `${to.tag} ${on ? 'hears' : 'stops hearing'} ${from.tag}`)
  }
  const selfSpeaking = (p, on) => waitFor(p.page, (on) =>
    document.querySelector('.voice-panel [data-self]')?.dataset.speaking === String(on), on, `${p.tag} own speaking ${on}`)
  /** The in-headset display shows exactly this, inside both eyes' view. */
  const expectHud = async (mic, selfSpeaking, speakers) => {
    const hud = await waitFor(vr.page, (want) => {
      const h = window.__vrsnsDebug.xr.voiceHud()
      const { view } = h ?? {}
      return view && JSON.stringify([view.mic, view.selfSpeaking, view.speakers.map((s) => s.name)]) === want && h
    }, JSON.stringify([mic, selfSpeaking, speakers]), `the headset shows mic ${mic}, self ${selfSpeaking}, talking: ${speakers}`)
    assert.equal(hud.eyes.length, 2, 'both eyes')
    for (const { x, y } of hud.eyes) assert.ok(Math.max(...x.map(Math.abs), ...y.map(Math.abs)) < 0.8, `the display is inside the view: ${JSON.stringify(hud.eyes)}`)
  }
  const shot = async (name) => { await sleep(300); await vr.page.screenshot({ path: `${shots}/headset-${name}.png` }) }
  /** One log line per step; every step up to the exit must still be in the same VR session. */
  const t0 = Date.now()
  const step = async (name, presenting = true) => {
    const now = await inVr(() => ({ presenting: window.__vrsnsDebug.xr.presenting, sessionsEnded: window.__ended ?? 0, posesSent: window.__vrsnsDebug.xr.sentPoses, headsetShows: window.__vrsnsDebug.xr.voiceHud()?.view ?? null }))
    const line = { step: name, ms: Date.now() - t0, ...now, vrHearsPc: await hears(vr, pc), pcHearsVr: await hears(pc, vr), vrHearsSelf: await hears(vr, vr), pcHearsSelf: await hears(pc, pc) }
    for (const k of ['vrHearsPc', 'pcHearsVr', 'vrHearsSelf', 'pcHearsSelf']) line[k] = line[k].map((v) => Math.round(v))
    appendFileSync(`${shots}/voice-vr.jsonl`, `${JSON.stringify(line)}\n`)
    log(JSON.stringify(line))
    assert.equal(now.presenting, presenting, `${name}: ${presenting ? 'still' : 'no longer'} in VR`)
    if (presenting) assert.equal(now.sessionsEnded, 0, `${name}: the VR session was never interrupted`)
    return line
  }

  // The panel is a page element: the emulator lets us read it, a headset wearer does not see it.
  for (const p of [vr, pc]) {
    await p.page.locator('.peer-pill').click()
    await p.page.locator('.voice-panel').waitFor()
  }
  await vr.page.locator('.xr-toggle').dispatchEvent('click')
  await waitFor(vr.page, () => window.__vrsnsDebug.xr.presenting, null, 'presenting')
  await inVr(() => window.__headset.activeSession.addEventListener('end', () => { window.__ended = (window.__ended ?? 0) + 1 }))
  await waitFor(pc.page, (id) => window.__vrsnsDebug.xr.remotePoses[id], vr.id, 'the PC receives the pose')
  await expectHud('off', false, [])
  await step('entered VR, mics off')
  await shot('1-mic-off')

  // --- the wearer can tell a request that hangs, and a refusal, from "off" ---
  await inVr(() => { window.__tone.answer = 'never' })
  await pressX()
  await expectHud('pending', false, [])
  await shot('2-mic-waiting')
  await pressX() // gives the request up
  await expectHud('off', false, [])
  await inVr(() => { window.__tone.answer = 'refuse' })
  await pressX()
  await expectHud('error', false, [])
  await step('mic refused')

  // --- VR to PC: the mic goes on with the controller, inside VR ---
  await pressX()
  await mic(vr, 'on')
  await sleep(1500)
  await expectHud('on', false, [])
  await expectVoice(pc, vr, false) // an open but quiet mic is not "speaking"
  await talk(vr, true)
  await expectVoice(pc, vr, true)
  await selfSpeaking(vr, true)
  await expectHud('on', true, [])
  await step('VR talks')
  await pc.page.screenshot({ path: `${shots}/pc-hears-vr.png` })
  await talk(vr, false)
  await expectVoice(pc, vr, false)
  await selfSpeaking(vr, false)

  // --- PC to VR ---
  await pc.page.locator('.voice-pill').dispatchEvent('click') // dispatched: a pointer press outside would close the panel
  await mic(pc, 'on')
  await talk(pc, true)
  await expectVoice(vr, pc, true)
  await expectHud('on', false, ['Paul'])
  await step('PC talks')
  await shot('3-pc-talks')

  // --- both at once; nobody hears themselves ---
  await talk(vr, true)
  await Promise.all([expectVoice(pc, vr, true), expectVoice(vr, pc, true)])
  await sleep(500)
  await expectHud('on', true, ['Paul'])
  const both = await step('both talk')
  assert.ok(Math.max(...both.vrHearsSelf, ...both.pcHearsSelf) < SILENT, 'nobody hears themselves')

  // --- in VR the voice stays where the PC stands while the head turns ---
  await look(Math.PI / 2) // left: the PC, straight ahead, is now on the right
  await sleep(800)
  const left = (await step('VR looks left')).vrHearsPc
  await look(-Math.PI / 2)
  await sleep(800)
  const right = (await step('VR looks right')).vrHearsPc
  await look(Math.PI) // the PC is behind: only the display says who is talking
  await sleep(500)
  await expectHud('on', true, ['Paul'])
  await shot('4-pc-behind-talks')
  await look(0)
  assert.ok(left[1] - left[0] > 3, `looking left puts the PC on the right: ${left}`)
  assert.ok(right[0] - right[1] > 3, `looking right puts the PC on the left: ${right}`)

  // --- the settings panel does not cover it ---
  const pressB = async () => {
    await inVr(() => window.__headset.controllers.right.updateButtonValue('b-button', 1))
    await sleep(200)
    await inVr(() => window.__headset.controllers.right.updateButtonValue('b-button', 0))
    await sleep(300)
  }
  await pressB()
  await expectHud('on', true, ['Paul'])
  await shot('5-settings-open')
  await pressB()

  // --- walking in VR moves the voice the PC hears ---
  const before = await localState(vr)
  await inVr(() => window.__headset.controllers.left.updateAxes('thumbstick', -1, 0))
  await sleep(800)
  await inVr(() => window.__headset.controllers.left.updateAxes('thumbstick', 0, 0))
  await sleep(800)
  const after = await localState(vr)
  assert.ok(distXZ(before, after) > 0.5, 'the stick moved the player')
  const at = await pc.page.evaluate((id) => window.__vrsnsDebug.voice.peers[id].position, vr.id)
  assert.ok(Math.hypot(at[0] - after.x, at[2] - after.z) < 0.15, `the voice is where the VR player is: ${at} / ${JSON.stringify(after)}`)
  await Promise.all([expectVoice(pc, vr, true), expectVoice(vr, pc, true)])
  await step('VR walked while both talk')

  // --- muting in VR silences only that direction, and comes back ---
  await pressX()
  await mic(vr, 'off')
  await expectVoice(pc, vr, false)
  await expectVoice(vr, pc, true)
  await expectHud('off', false, ['Paul'])
  await step('VR muted, PC talks')
  await pressX()
  await mic(vr, 'on')
  await expectVoice(pc, vr, true)
  await step('VR unmuted')
  await pc.page.locator('.voice-pill').dispatchEvent('click')
  await mic(pc, 'off')
  await expectVoice(vr, pc, false)
  await expectVoice(pc, vr, true)
  await expectHud('on', true, [])
  await step('PC muted, VR talks')
  await pc.page.locator('.voice-pill').dispatchEvent('click')
  await mic(pc, 'on')
  await expectVoice(vr, pc, true)
  const last = await step('PC unmuted, still in the same VR session')
  assert.ok(last.posesSent > both.posesSent, 'head and hands kept streaming')
  assert.deepEqual(await Promise.all([vr, pc].map((p) => p.page.evaluate(() => window.__tone.asked))), [3, 1], 'one request per mic, besides the two made to fail')

  // --- leaving and re-entering VR keeps the conversation going ---
  await inVr(() => window.__headset.activeSession.end())
  await waitFor(vr.page, () => !window.__vrsnsDebug.xr.presenting, null, 'the session ends')
  await sleep(1000)
  await Promise.all([expectVoice(pc, vr, true), expectVoice(vr, pc, true)])
  await step('left VR, both talk', false)
  assert.equal(await inVr(() => window.__vrsnsDebug.xr.voiceHud()), null, 'the display goes away with VR')
  await shot('6-after-vr')
  await inVr(() => { window.__ended = 0 })
  await vr.page.locator('.xr-toggle').dispatchEvent('click')
  await waitFor(vr.page, () => window.__vrsnsDebug.xr.presenting, null, 'presenting again')
  await sleep(1000)
  await Promise.all([expectVoice(pc, vr, true), expectVoice(vr, pc, true)])
  await expectHud('on', true, ['Paul'])
  await step('entered VR again with both mics on')
})
