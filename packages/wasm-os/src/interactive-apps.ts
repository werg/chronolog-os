// SPDX-License-Identifier: MIT
// The live programs of @chronolog/wasm-os-apps, read from the installed package (Node).
import { readFileSync } from 'node:fs'
import type { WasmContinuationProgram } from '@chronolog/peer-session/kernel'
import { readContinuationFile } from './continuation-file.ts'
import { optionalArtifactPath, requireOptionalArtifact } from './optional-artifacts.ts'

const appArtifact = (file: string) => optionalArtifactPath('wasm-os-apps', file)

export const INTERACTIVE_APPS = Object.freeze({
  'pi': Object.freeze({
    name: 'pi',
    kind: 'tui',
    wasmPath: appArtifact('pi.continuation.wasm'),
    manifestPath: appArtifact('pi.continuation.json'),
    description: 'Minimalist POSIX coding agent TUI with virtual OpenAI LLM bridge',
  }),
  'freedoom': Object.freeze({
    name: 'freedoom',
    kind: 'canvas',
    wasmPath: appArtifact('freedoom.continuation.wasm'),
    manifestPath: appArtifact('freedoom.continuation.json'),
    description: 'Freedoom for up to four players, a live process (freedoom.lib.zip is its package)',
  }),
  'life': Object.freeze({
    name: 'life',
    kind: 'canvas',
    wasmPath: appArtifact('life.continuation.wasm'),
    manifestPath: appArtifact('life.continuation.json'),
    description: 'Conway\'s Game of Life on one board for everybody, a live process',
  }),
})

/** Load a continuation program made ahead (`pi`). */
export function readInteractiveAppProgram(name: string): WasmContinuationProgram | null {
  if (!Object.hasOwn(INTERACTIVE_APPS, name)) return null
  const spec = INTERACTIVE_APPS[(name as keyof typeof INTERACTIVE_APPS)]
  const manifest = JSON.parse(readFileSync(requireOptionalArtifact(spec.manifestPath, 'wasm-os-apps'), 'utf8'))
  const bytes = new Uint8Array(readFileSync(requireOptionalArtifact(spec.wasmPath, 'wasm-os-apps')))
  return readContinuationFile(manifest, bytes, name)
}
