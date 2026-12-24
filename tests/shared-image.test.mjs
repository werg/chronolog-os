// SPDX-License-Identifier: MIT
// What a test's host vouches for (`sharedImageContent`). A list that left out a descriptor's image
// once made the host refuse every write that linked a file of it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef, putWasiImage } from '@chronolog/peer-session/kernel'
import { putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.mjs'
import { sharedImageContent } from './job-helpers.mjs'

test('a host that holds a descriptor vouches for the files of the image it names, and never for an image with a file missing', async () => {
  const store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })
  const program = join(PREINSTALLED_DIR, 'jobs/bc-dc.continuation')
  const stored = { ...JSON.parse(readFileSync(program + '.json', 'utf8')), bytes: new Uint8Array(readFileSync(program + '.wasm')) }
  const file = await cas.put(new TextEncoder().encode('a file of the image'), [], 'public')
  const describe = async (/** @type {string[]} */ links) => {
    const tree = `cas:sha256-${await cas.put(new TextEncoder().encode(`a package of ${links.length}`), links, 'public')}`
    return putJobProgram(cas, stored, { image: await putWasiImage(cas, { tool: tree }) })
  }
  const descriptor = await describe([file])
  const { holdsWhole } = await sharedImageContent(store, { descriptors: [descriptor] })
  assert.deepEqual([await holdsWhole(file), await holdsWhole(parseCasRef(descriptor)), await holdsWhole('0'.repeat(64))], [true, true, false])
  const absent = 'e'.repeat(64)
  await assert.rejects(sharedImageContent(store, { descriptors: [await describe([file, absent])] }), new RegExp(`SHARED_IMAGE_INCOMPLETE:1 of \\d+ nodes are not in the store, such as ${absent}`, 'u'))
})
