// SPDX-License-Identifier: MIT
// The programs that the image and the packages ship in the form that can be stopped are made by the compiler of
// the Chronolog that runs them. It takes no other's, and converts such a program again on every device: that
// works, so nothing else would tell, but each first start is slower.
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { WASM_CONTINUATION_COMPILER } from '@chronolog/materializer'
import { requireImageFiles } from '../packages/wasm-os/src/os.mjs'

test('every shipped program that can be stopped is made by the compiler that runs it', () => {
  requireImageFiles()
  const cwd = resolve(import.meta.dirname, '../packages')
  const manifests = globSync(['*/artifacts/*.continuation.json', 'nix-autoport/jobs/*.continuation.json'], { cwd })
  for (const place of ['nix-autoport/jobs', 'wasm-os-tools', 'wasm-os-apps']) assert.ok(manifests.some(file => file.startsWith(place)), place)
  const others = manifests.filter(file => JSON.parse(readFileSync(join(cwd, file), 'utf8')).profile.compiler !== WASM_CONTINUATION_COMPILER)
  assert.deepEqual(others, [], `made for another Chronolog than ${WASM_CONTINUATION_COMPILER}: run scripts/build-job-programs.mjs, build-tools-job.mjs or build-interactive-apps.mjs`)
})
