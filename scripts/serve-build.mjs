import { readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'

/** Serves a build; every build gets its own origin. */
export async function serveBuild(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml' }
  const server = createServer((req, res) => {
    let file = path.join(dir, path.normalize(new URL(req.url, 'http://x').pathname))
    try { if (statSync(file).isDirectory()) file = path.join(file, 'index.html') } catch { res.writeHead(404).end(); return }
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}
