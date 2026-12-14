// SPDX-License-Identifier: MIT
// A compile in the OS as a Chronolog build (packages/wasm-os/src/build-claims.mjs): its spec names
// the command, the image and the run's whole drive read set, so the same inputs give the same spec
// in any folder and any changed input, a header included, gives another. Without a read set, or
// for anything that is not one of the image's compilers, there is no spec, so nothing is claimed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildOutputRef, CC_BUILD_FORMAT, CC_DRIVER_DEFAULTS, ccBuildSpec } from '../packages/wasm-os/src/build-claims.mjs'
import { CLANG_LIMITS } from '../packages/wasm-os/src/clang-image.mjs'

const file = (hex, size = 10) => ({ kind: 'file', contentRef: `cas:sha256-${hex.repeat(64)}`, size })
const A = file('a'), B = file('b'), H = file('c')
const IMAGE = 'image-1'
const compile = (cwd, reads, extra = {}) => ccBuildSpec({ argv: ['cc', 'hello.c', '-o', 'hello'], cwd, image: IMAGE, reads, output: `${cwd}/hello`, ...extra })

test('the same inputs in another folder are the same build; the output is not an input', async () => {
  const ada = await compile('/mnt/home/ada/p', { '/mnt/home/ada/p/hello.c': A, '/mnt/home/ada/p/greet.h': H, '/mnt/home/ada/p/hello': B })
  const bob = await compile('/mnt/shared', { '/mnt/shared/greet.h': H, '/mnt/shared/hello.c': A })
  assert.deepEqual(ada, bob)
  assert.equal(ada.format, CC_BUILD_FORMAT)
  assert.match(ada.source, /^[0-9a-f]{64}$/u)
  assert.deepEqual(ada.limits, { ...CLANG_LIMITS })
  assert.deepEqual(ada.profile, { driver: 'chronolog-cc', defaults: [...CC_DRIVER_DEFAULTS] })
  assert.equal(buildOutputRef('b'.repeat(64)), `cas:sha256-${'b'.repeat(64)}`)
})

test('nearest refusals: any changed input, a header included, the image or the arguments make another build; no read set, no build', async () => {
  const base = await compile('/mnt/shared', { '/mnt/shared/hello.c': A, '/mnt/shared/greet.h': H })
  const others = [
    await compile('/mnt/shared', { '/mnt/shared/hello.c': A, '/mnt/shared/greet.h': B }),
    await compile('/mnt/shared', { '/mnt/shared/hello.c': A }),
    await compile('/mnt/shared', { '/mnt/shared/hello.c': A, '/mnt/shared/greet.h': H, '/mnt/include/x.h': null }),
    await compile('/mnt/shared', { '/mnt/shared/hello.c': A, '/mnt/shared/greet.h': H }, { image: 'image-2' }),
    await compile('/mnt/shared', { '/mnt/shared/hello.c': A, '/mnt/shared/greet.h': H }, { argv: ['cc', '-O2', 'hello.c', '-o', 'hello'] }),
  ]
  for (const other of others) assert.notEqual(other.source, base.source)
  assert.equal((await compile('/mnt/shared', { '/mnt/shared/hello.c': { ...A, size: 99, version: 7 }, '/mnt/shared/greet.h': H })).source, base.source,
    'the content reference names the input, not its version or other metadata')
  for (const extra of [{ reads: undefined }, { argv: ['ls', 'hello.c'] }, { argv: ['ld', 'x.o'] }, { image: '' },
    { reads: { '/mnt/shared/hello.c': 'a'.repeat(64) } }, { reads: { '/mnt/shared/hello.c': { kind: 'file', size: 3 } } }, { output: undefined }]) {
    assert.equal(await compile('/mnt/shared', { '/mnt/shared/hello.c': A }, extra), null, JSON.stringify(extra))
  }
})

test('the profile lists what the driver adds to every compile', () => {
  const driver = readFileSync(new URL('../packages/nix-autoport/clang/driver.c', import.meta.url), 'utf8')
  for (const flag of CC_DRIVER_DEFAULTS) {
    const literal = flag === '-ffile-prefix-map=<cwd>=.' ? '"-ffile-prefix-map="' : JSON.stringify(flag)
    assert.ok(driver.includes(literal), flag)
  }
})
