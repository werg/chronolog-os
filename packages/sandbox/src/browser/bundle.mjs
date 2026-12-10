//! The live machine for a browser, as one ES module and the reactor's WebAssembly: what a page puts
//! where its tab can load it (Commons keeps both on its drive). Built with the caller's esbuild
//! (chronolog-os has no bundler of its own); `nodePaths` resolves `@chronolog/*` and `@noble/hashes`
//! from the caller's install.
//!
//! The module exports `LiveMachine`, `toBridgeState`, `USERS_SCRIPT` and `CACHES_SCRIPT`.

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REACTOR_WASM_PATH } from '../../../riscv-core/ts/reactor.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const shim = name => resolve(here, 'shims', name)

/** `{ js, wasm }`: the bundled module's text and the reactor's bytes. */
export async function bundleLiveMachine({ esbuild, nodePaths = [], minify = true } = {}) {
  if (!esbuild?.build) throw new Error('bundleLiveMachine needs an esbuild')
  const redirect = {
    name: 'live-machine-browser',
    setup(build) {
      build.onResolve({ filter: /^(node:)?events$/ }, () => ({ path: shim('events.mjs') }))
      build.onResolve({ filter: /^(node:)?crypto$/ }, () => ({ path: shim('crypto.mjs') }))
      build.onResolve({ filter: /os-runtime\/src\/db\.mjs$/ }, () => ({ path: shim('db.mjs') }))
      build.onResolve({ filter: /os-runtime\/src\/effects\.mjs$/ }, () => ({ path: shim('effects.mjs') }))
      build.onResolve({ filter: /vm\/src\/machines\.mjs$/ }, () => ({ path: shim('machines.mjs') }))
      build.onResolve({ filter: /vm\/src\/services\.mjs$/ }, () => ({ path: shim('services.mjs') }))
    },
  }
  const out = await esbuild.build({
    entryPoints: [resolve(here, 'live-machine.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    minify,
    nodePaths,
    plugins: [redirect],
    logLevel: 'silent',
  })
  return { js: out.outputFiles[0].text, wasm: new Uint8Array(readFileSync(REACTOR_WASM_PATH)) }
}
