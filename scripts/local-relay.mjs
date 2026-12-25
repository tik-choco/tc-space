// A stand-in Nostr relay on 127.0.0.1, in a process of its own so that it does
// not share a thread with the test that drives the browsers. It does the part
// mistlib uses: live events only, nothing stored, nothing passed on.
//   node scripts/local-relay.mjs <delay ms>   (prints its port)
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'

// The WebSocket server Playwright already brings along.
const require = createRequire(import.meta.url)
const { wsServer: WebSocketServer } = require(path.join(path.dirname(require.resolve('playwright-core/package.json')), 'lib/utilsBundle.js'))

const delay = Number(process.argv[2] ?? 0)
const sockets = new Map()
const matches = (event, filter) =>
  (!filter.kinds || filter.kinds.includes(event.kind)) &&
  (!filter.authors || filter.authors.includes(event.pubkey)) &&
  (!filter.since || event.created_at >= filter.since) &&
  Object.entries(filter).filter(([key]) => key.startsWith('#')).every(([key, values]) =>
    event.tags.some((tag) => tag[0] === key.slice(1) && values.includes(tag[1])))

const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
server.on('listening', () => console.log(server.address().port))
server.on('connection', (ws) => {
  const subs = new Map()
  sockets.set(ws, subs)
  ws.on('close', () => sockets.delete(ws))
  ws.on('error', () => {})
  ws.on('message', (text) => {
    const [kind, a, ...rest] = JSON.parse(String(text))
    if (kind === 'REQ') { subs.set(a, rest); ws.send(JSON.stringify(['EOSE', a])) }
    if (kind === 'CLOSE') subs.delete(a)
    if (kind !== 'EVENT') return
    ws.send(JSON.stringify(['OK', a.id, true, '']))
    for (const [peer, theirs] of sockets) for (const [id, filters] of theirs) {
      if (filters.some((f) => matches(a, f))) setTimeout(() => { if (peer.readyState === 1) peer.send(JSON.stringify(['EVENT', id, a])) }, delay)
    }
  })
})
process.on('disconnect', () => process.exit())
