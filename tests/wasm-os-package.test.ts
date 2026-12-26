// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { assertCleanWasm } from '../scripts/check-wasm-os-package.ts'

// A valid empty Wasm module with a custom section. The fixture contains no real secrets.
function wasmWithMarker(text: string) {
  const marker = Buffer.from(text)
  assert.ok(marker.length < 126)
  return Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, marker.length + 2, 1, 120]), marker])
}

test('artifact verification rejects builder env and credential-shaped bytes without printing them', () => {
  const name = 'fixture.wasm'
  assert.doesNotThrow(() => assertCleanWasm(wasmWithMarker('safe'), name))
  for (const marker of ['CHRONOLOG_BUILD_ENV_SENTINEL', 'sk-' + 'fake'.repeat(10)]) {
    assert.throws(() => assertCleanWasm(wasmWithMarker(marker), name), {
      message: `PACKAGED_WASM_BUILD_ENV_OR_CREDENTIAL:${name}`,
    }, 'credential-bearing artifact must be rejected without disclosing the marker')
  }
  assert.throws(() => assertCleanWasm(Buffer.from('not wasm'), name), /INVALID_PACKAGED_WASM/)
})
