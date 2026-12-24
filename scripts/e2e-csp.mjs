// The Content-Security-Policy of the built page (vite.config.ts): the features that
// need more than plain scripts still work, nothing they do is reported as a violation,
// and what the policy is there to stop is stopped.
//
//   npm run build && npm run test:e2e:csp   # previews dist/ on :4482
// Always isolated (see e2e-room.mjs): the relays are local, nothing leaves this machine.
import assert from 'node:assert/strict'
import process from 'node:process'
import { chat, log, runRoomCheck, waitFor, waitMutual } from './e2e-room.mjs'

if (!process.argv.includes('--isolated')) process.argv.push('--isolated')

/** Runs before the app: notes violations, and every blob worker that answered. */
function watch() {
  window.__violations = []
  document.addEventListener('securitypolicyviolation', (e) =>
    window.__violations.push(`${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`))
  window.__workers = []
  const Original = window.Worker
  window.Worker = class extends Original {
    constructor(url, options) {
      super(url, options)
      const entry = { url: String(url).slice(0, 5), answers: 0 }
      window.__workers.push(entry)
      this.addEventListener('message', () => { entry.answers += 1 })
    }
  }
}

/** A ball of coloured points in the .splat layout: position, scale, rgba, rotation (32 bytes each). */
function makeSplat(count = 2000) {
  const out = Buffer.alloc(count * 32)
  for (let i = 0; i < count; i++) {
    const at = i * 32, y = 1 - (2 * i) / count, r = Math.sqrt(1 - y * y), a = i * 2.4
    for (const [n, v] of [r * Math.cos(a), y + 1, r * Math.sin(a) - 3, 0.03, 0.03, 0.03].entries()) out.writeFloatLE(v, at + n * 4)
    out.set([200, i % 255, 80, 255, 255, 128, 128, 128], at + 24)
  }
  return out
}

await runRoomCheck({
  name: 'csp',
  port: 4482,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
}, async ({ newPlayer }) => {
  const reported = [] // the console also covers violations inside workers
  const open = async (tag) => {
    const player = await newPlayer(tag, { viewport: { width: 1280, height: 720 }, permissions: ['microphone'] }, [watch])
    player.page.setDefaultTimeout(10_000)
    player.page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) reported.push(`[${tag}] ${m.text().slice(0, 300)}`) })
    return player
  }
  const a = await open('Paul')
  const b = await open('Fumi')
  const room = `csp-${Date.now().toString(36)}`
  a.id = await a.join(room)
  const policy = await a.page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null)
  assert.ok(policy, 'the built page carries a policy')
  for (const directive of ['script-src', 'object-src', 'base-uri', 'worker-src']) assert.match(policy, new RegExp(`(^|; )${directive} `))
  assert.doesNotMatch(policy, /'unsafe-inline'|'unsafe-eval'/)
  log('policy:', policy)

  b.id = await b.join(room)
  await waitMutual([a, b])
  await chat(a, [b], 'hello')
  await chat(b, [a], 'hi')
  log('ok - the engine runs, two players meet and chat')

  await a.page.locator('.voice-pill').click()
  await waitFor(b.page, (id) => window.__vrsnsDebug.voice?.peers?.[id]?.speaking, a.id, 'a voice from the other player')
  log('ok - voice')

  await a.page.locator('.hud-menu-btn').click()
  await a.page.getByRole('button', { name: 'World', exact: true }).click()
  await a.page.locator('input[type=file][accept*=".splat"]').setInputFiles({ name: 'ball.splat', mimeType: 'application/octet-stream', buffer: makeSplat() })
  await a.page.locator('.catalog').getByText('ball', { exact: false }).first().click()
  await a.page.getByRole('button', { name: 'Apply for everyone', exact: true }).click()
  // Both get the file through the content store and sort it in a WebAssembly worker.
  for (const p of [a, b]) {
    await waitFor(p.page, () => window.__workers.some((w) => w.url === 'blob:' && w.answers > 1), null, `${p.tag}'s splat sorter`, 20_000)
  }
  log('ok - a splat world: storage, blob workers, WebAssembly', JSON.stringify(await a.page.evaluate(() => window.__workers)))

  const tabletop = await open('Tabletop')
  await tabletop.page.goto(tabletop.url.replace('?debug', '?mode=real-space&debug'))
  await tabletop.page.getByTestId('rs-start-camera').waitFor()
  log('ok - real-space mode')

  for (const p of [a, b, tabletop]) assert.deepEqual(await p.page.evaluate(() => window.__violations), [], `${p.tag}: no violations`)
  assert.deepEqual(reported, [])
  log('ok - no violation was reported')

  const stopped = await a.page.evaluate(async () => {
    window.__ran = []
    const add = (tag, props) => document.body.appendChild(Object.assign(document.createElement(tag), props))
    add('script', { textContent: 'window.__ran.push("inline script")' })
    add('script', { src: URL.createObjectURL(new Blob(['window.__ran.push("blob script")'])) })
    add('script', { src: 'https://elsewhere.test/x.js' })
    add('div', { innerHTML: '<img src="data:," onerror="window.__ran.push(\'inline handler\')">' })
    add('object', { data: 'data:text/html,x' })
    const button = document.createElement('button')
    button.setAttribute('onclick', 'window.__ran.push("onclick")')
    button.click()
    const before = document.baseURI
    document.head.appendChild(Object.assign(document.createElement('base'), { href: 'https://elsewhere.test/' }))
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return { ran: window.__ran, base: document.baseURI === before, directives: [...new Set(window.__violations.map((v) => v.split(' ')[0]))].sort() }
  })
  assert.deepEqual(stopped.ran, [])
  assert.equal(stopped.base, true, '<base> must not move relative URLs')
  assert.deepEqual(stopped.directives, ['base-uri', 'object-src', 'script-src-attr', 'script-src-elem'])
  log('ok - injected scripts, handlers, plugins and <base> are stopped')
})
