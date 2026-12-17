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

test('the OS release workflow qualifies the complete four-package set before distribution', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish-wasm-os.yml', import.meta.url), 'utf8')
  for (const dir of ['wasm-os', 'wasm-os-tools', 'wasm-os-apps', 'nix-autoport']) {
    assert.ok(workflow.includes('packages/' + dir + '/package.json'), 'missing trigger for ' + dir)
  }
  assert.match(workflow, /test "\$\{#archives\[@\]\}" -eq 4/u)
  assert.doesNotMatch(workflow, /repository: werg\/tendriller/u)
  assert.match(workflow, /node scripts\/check-wasm-os-package.mjs --release/u)
  assert.doesNotMatch(workflow, /npm run pack:wasm-os/u)
  assert.match(workflow, /node scripts\/record-release.mjs catalog dist "\$GITHUB_SHA" > os\.json/u)
  assert.match(workflow, /node scripts\/record-release.mjs record os\.json/u)
  assert.match(workflow, /vars\.RELEASE_CHANNELS/u)
  assert.doesNotMatch(workflow, /RELEASE_EXECUTOR|stage-os|promote-os/u)
  assert.match(workflow, /checkInstalled\(process.argv\[1\]\)/u)
  assert.match(workflow, /cmp "\$archive" "\$consumer\/download.tgz"/u)
  assert.match(workflow, /publish-npm:\n    needs: \[release-plan, build-and-verify\]/u)
  assert.match(workflow, /record-os:\n    needs: \[release-plan, verify-registry, publish-archives\]/u)
})

test('distribution retains only the consumer-tested bytes and rejects a partial or changed set', async t => {
  const { retainArchives } = await import('../scripts/check-wasm-os-package.mjs')
  const cwd = mkdtempSync(join(tmpdir(), 'os-distribution-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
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
