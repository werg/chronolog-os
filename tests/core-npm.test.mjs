// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkNpmRelease } from '../scripts/check-npm-release.mjs'

test('allow new npm versions and byte-identical retries before publishing to Core and GHCR', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'core-npm-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const archive = join(cwd, 'candidate.tgz')
  const pkg = { name: '@chronolog/wasm-os', version: '0.2.1-rc.1' }
  mkdirSync(join(cwd, 'package'))
  writeFileSync(join(cwd, 'package/package.json'), JSON.stringify(pkg))
  execFileSync('tar', ['-czf', archive, 'package/package.json'], { cwd })
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
  const expected = { ...pkg, integrity }
  const check = (status, body) => checkNpmRelease(archive, async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/@chronolog%2fwasm-os/0.2.1-rc.1')
    assert.equal(options.redirect, 'error')
    return Response.json(body ?? {}, { status })
  })
  assert.deepEqual(await check(404), { ...expected, published: false })
  assert.deepEqual(await check(200, { ...pkg, dist: { integrity } }), { ...expected, published: true })
  for (const dist of [undefined, {}, { integrity: 'sha512-other' }]) {
    await assert.rejects(check(200, { ...pkg, dist }), /Different archive/)
  }
  await assert.rejects(check(200, { ...pkg, version: '0.2.0', dist: { integrity } }), /Different archive/)
  await assert.rejects(check(503), /registry status 503/)
})
