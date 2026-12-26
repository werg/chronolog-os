// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { buffer } from 'node:stream/consumers'
import { gzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { checkNpmRelease } from '../scripts/check-npm-release.ts'
import { tempDir } from './temp-dir.ts'

test('allow new npm versions and byte-identical retries before publishing to Core and GHCR', async t => {
  const cwd = tempDir(t, 'core-npm-')
  const archive = join(cwd, 'candidate.tgz')
  const pkg = { name: '@chronolog/wasm-os', version: '0.2.1-rc.1' }
  const tar = pack()
  tar.entry({ name: 'package/package.json' }, JSON.stringify(pkg))
  tar.finalize()
  writeFileSync(archive, gzipSync(await buffer(tar)))
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
  const expected = { ...pkg, integrity }
  const check = (status: number, body?: Record<string, unknown>) => checkNpmRelease(archive, async () => Response.json(body ?? {}, { status }))
  assert.deepEqual(await check(404), { ...expected, published: false })
  assert.deepEqual(await check(200, { ...pkg, dist: { integrity } }), { ...expected, published: true })
  await assert.rejects(check(200, { ...pkg, dist: { integrity: 'sha512-other' } }), /Different archive/)
  await assert.rejects(check(503), /registry status 503/)
})

test('distribution retains only the consumer-tested bytes and rejects a partial or changed set', async t => {
  const { retainArchives } = await import('../scripts/check-wasm-os-package.ts')
  const cwd = tempDir(t, 'os-distribution-')
  const packs = ['core.tgz', 'image.tgz'].map(filename => {
    writeFileSync(join(cwd, filename), filename)
    return { filename, integrity: 'sha512-' + createHash('sha512').update(filename).digest('base64') }
  })
  const destination = join(cwd, 'qualified')
  writeFileSync(join(cwd, 'image.tgz'), 'different')
  assert.throws(() => retainArchives(cwd, packs, destination), /image.tgz changed after packing/, 'refuse a changed archive')
  writeFileSync(join(cwd, 'image.tgz'), 'image.tgz')
  retainArchives(cwd, packs, destination)
  assert.throws(() => retainArchives(cwd, packs, destination), /EEXIST/)
  for (const { filename } of packs) assert.equal(readFileSync(join(destination, filename), 'utf8'), filename)
})
