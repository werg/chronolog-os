//! The canonical machine, stepped synchronously: the RISC-V core's WebAssembly reactor build
//! (`reactor/`, `wasm32-unknown-unknown`), loaded from this checkout. The machine itself is
//! `reactor-machine.mjs` (no Node imports, so a browser runs the same class).

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytesToHex, sha256Sync } from '../../wasm-os/src/bytes.mjs'
import { ReactorMachine as PortableReactorMachine } from './reactor-machine.mjs'

export { preloadRamTree, withPreloaded } from './reactor-machine.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REACTOR_WASM_PATH = resolve(__dirname, '../reactor/target/wasm32-unknown-unknown/release/chronolog_riscv_reactor.wasm')

/** @typedef {import('./reactor-machine.mjs').ReactorModule} ReactorModule */
/** @type {ReactorModule | null} */
let defaultModule = null
export function loadReactorModule(/** @type {Uint8Array<ArrayBuffer> | null} */ bytes = null) {
  if (bytes === null && defaultModule) return defaultModule
  const wasm = bytes ?? new Uint8Array(readFileSync(REACTOR_WASM_PATH))
  const loaded = { module: new WebAssembly.Module(wasm), hash: bytesToHex(sha256Sync(wasm)) }
  if (bytes === null) defaultModule = loaded
  return loaded
}

/** A `ReactorMachine` whose module defaults to the one built in this checkout. */
export class ReactorMachine extends PortableReactorMachine {
  /** @param {Omit<ConstructorParameters<typeof PortableReactorMachine>[0], 'module'> & { module?: ReactorModule | null }} options */
  constructor(options) {
    super({ ...options, module: options.module ?? loadReactorModule() })
  }
}
