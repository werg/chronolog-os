// SPDX-License-Identifier: MIT
// The programs that the image and the packages ship in the form that can be stopped are made by the compiler of
// the Chronolog that runs them. It takes no other's, and converts such a program again on every device: that
// works, so nothing else would tell, but each first start is slower.
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { WASI_SP1_REFERENCE_VK, WASM_CONTINUATION_COMPILER } from '@chronolog/materializer'
import { requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { madeForAnother } from '../scripts/chronolog-pin.ts'

test('every shipped program that can be stopped is made by the compiler that runs it', () => {
  requireImageFiles()
  const cwd = resolve(import.meta.dirname, '../packages')
  const manifests = globSync(['*/artifacts/*.continuation.json', 'nix-autoport/jobs/*.continuation.json'], { cwd })
  for (const place of ['nix-autoport/jobs', 'wasm-os-tools', 'wasm-os-apps']) assert.ok(manifests.some(file => file.startsWith(place)), place)
  const others = manifests.filter(file => JSON.parse(readFileSync(join(cwd, file), 'utf8')).profile.compiler !== WASM_CONTINUATION_COMPILER)
  assert.deepEqual(others, [], `made for another Chronolog than ${WASM_CONTINUATION_COMPILER}: run scripts/build-job-programs.ts, build-tools-job.ts, build-interactive-apps.ts or build-live-apps.ts`)
})

test('the pin check names each committed program and example proof that another Chronolog made', () => {
  const pinned = { compiler: WASM_CONTINUATION_COMPILER, guest: WASI_SP1_REFERENCE_VK }
  assert.deepEqual(madeForAnother(pinned), [])
  const programs = madeForAnother({ ...pinned, compiler: 'chronolog-pausing-compiler/v0' })
  assert.ok(programs.some(line => line.startsWith('packages/wasm-os-apps/artifacts/pi.continuation.json: made by another compiler')), programs.join('\n'))
  const proofs = madeForAnother({ ...pinned, guest: '0'.repeat(64) }).map(line => line.split(':')[0])
  // The proof by an earlier guest, of another profile, is there to be refused
  assert.deepEqual(proofs, ['tests/fixtures/zk/base64.reference.bundle.json', 'tests/fixtures/zk/cxx.reference.bundle.json'])
})

test('a Python module that changed since the image was made is named', async () => {
  const { checkPythonDrivers } = await import('../scripts/check-image-consistency.ts')
  const path = 'python3.13/chronolog_hot.py', bytes = new TextEncoder().encode('# another')
  assert.throws(() => checkPythonDrivers({ [path]: bytes }), /the image has another python3\.13\/chronolog_hot\.py: run scripts\/build-python-image\.ts --drivers/u)
})

test('a package that the catalogue has in another build than the image is named', async () => {
  const { checkNixCatalogue } = await import('../scripts/check-image-consistency.ts')
  const image = [{ attr: 'gnused', narHash: 'sha256-a' }, { attr: 'jq', narHash: 'sha256-b' }]
  assert.deepEqual(checkNixCatalogue([...image, { attr: 'only-here', narHash: 'sha256-c' }], image), { cataloguedImagePackages: 2 })
  assert.throws(() => checkNixCatalogue([{ attr: 'gnused', narHash: 'sha256-old' }], image), /another build than the image of gnused: run scripts\/build-nix-catalogue\.ts/u)
})
