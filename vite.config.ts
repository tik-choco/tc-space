import path from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import preact from '@preact/preset-vite'

// js-aruco2 writes to top-level `this`, which Node binds to module.exports.
// Make the exports explicit so Rolldown recognizes both files as CommonJS.
const arucoCommonJs = {
  name: 'aruco-commonjs',
  transform(code: string, id: string) {
    if (!/\/js-aruco2\/src\/(aruco|cv)\.js$/.test(id)) return
    return code.replace(/^this\.(AR|CV) =/m, 'module.exports.$1 =').replace('this.CV || require(', 'require(')
  },
}

// GitHub Pages cannot send headers, so the policy travels in the page. Only in
// the build: the dev server relies on inline scripts. connect-src is left open
// because relays and AI endpoints are chosen at run time.
const contentSecurityPolicy = [
  "script-src 'self' 'wasm-unsafe-eval'", // mistlib and the splat sorter are WebAssembly
  'worker-src blob:', // both start their workers from blob URLs
  "object-src 'none'",
  "base-uri 'none'",
].join('; ')
const csp: Plugin = {
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: () => [
    { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy }, injectTo: 'head-prepend' },
  ],
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // The mist engine normally comes from npm (@tik-choco/mistlib). Point
  // MISTLIB_LOCAL at a local `wasm-pack build` output (mistlib-dev's
  // mistlib-wasm/pkg) in .env to run against an engine you're editing.
  //
  // An alias rather than an npm install so switching leaves package.json and
  // the lockfile untouched — there's nothing to remember to revert. The
  // trade-off: this only redirects Vite (dev, build, and vitest, which reads
  // this same config). `tsc` keeps reading types from node_modules, so if the
  // engine's API itself changed, install the local build instead:
  //   npm i "@tik-choco/mistlib@file:../mistlib-dev/mistlib-wasm/pkg"
  //
  // '' as the prefix: loadEnv only exposes VITE_-prefixed keys by default, and
  // MISTLIB_LOCAL is build-time config that must never reach client code.
  const localEngine = loadEnv(mode, process.cwd(), '').MISTLIB_LOCAL
  const alias: Record<string, string> = {}
  let localEnginePath: string | undefined
  if (localEngine) {
    localEnginePath = path.resolve(process.cwd(), localEngine)
    alias['@tik-choco/mistlib'] = localEnginePath
    console.log(`vite: using local mist engine at ${localEnginePath}`)
  }

  return {
  base: process.env.VITE_BASE_PATH || '/',
  plugins: [preact(), { ...arucoCommonJs, enforce: 'pre' }, csp],
  resolve: { alias },
  optimizeDeps: {
    exclude: ['@tik-choco/mistlib', '@tik-choco/mistlib-web'],
    rolldownOptions: { plugins: [arucoCommonJs] },
  },
  // The dev server refuses to serve files outside the project root
  // (server.fs.allow) — and the local engine lives outside it. Widen the
  // allow list to exactly the aliased pkg dir (plus the project root) only
  // while MISTLIB_LOCAL is active; the production build is unaffected.
  server: {
    fs: {
      allow: localEnginePath ? [process.cwd(), localEnginePath] : undefined,
    },
  },
  }
})
