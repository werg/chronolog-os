// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import { checkInventory, checkUpstreamRevisions, checkWorkflows } from '../scripts/verification-inventory.mjs'
import { tempDir } from './temp-dir.mjs'

test('verification rejects unregistered, deleted and multiply registered suites', () => {
  const files = ['tests/a.test.mjs', 'packages/nested/test.mjs', 'scripts/setup.mjs']
  const groups = { standard: files.slice(0, 2) }
  checkInventory(files, groups)
  assert.throws(() => checkInventory([...files, 'other/new.spec.ts'], groups), /drift/)
  assert.throws(() => checkInventory(files.slice(1), groups), /drift/)
  assert.throws(() => checkInventory(files, { ...groups, also: [files[0]] }), /duplicate/)
})

test('the strict runner requires real passes from every file and rejects skips and todos', t => {
  const dir = tempDir(t, 'os-runner-')
  const write = (name, source) => {
    const file = join(dir, name + '.test.mjs')
    writeFileSync(file, "import test from 'node:test'\n" + source)
    return file
  }
  // The WASI comparison runs before npm ci. Exercise the real launcher with
  // only its standard-library files visible, outside the project tree.
  for (const file of ['test-strict.mjs', 'verification-inventory.mjs']) {
    copyFileSync(resolve(import.meta.dirname, '../scripts', file), join(dir, file))
  }
  const check = (...files) => {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    return spawnSync(process.execPath, [join(dir, 'test-strict.mjs'), ...files],
      { env, encoding: 'utf8', timeout: 20_000 })
  }
  const pass = write('ok', "test('works', () => {})")
  const good = check(pass)
  assert.equal(good.status, 0, good.stderr)
  assert.equal(check().status, 1)
  for (const [name, source] of Object.entries({
    empty: '', skip: "test.skip('skipped', () => {})", todo: "test.todo('later')",
    mixed: "test('real', () => {}); test.skip('missing', () => {})",
    failure: "test('broken', () => { throw new Error('broken') })",
  })) {
    const result = check(pass, write(name, source))
    assert.equal(result.status, 1, name + ' passed unexpectedly')
    assert.match(result.stderr, /No passing tests|FAILED/)
  }
})

test('CI inventory rejects missing engines, push-only steps and incomplete PR triggers', () => {
  const load = name => parse(readFileSync(resolve(import.meta.dirname, '../.github/workflows/' + name + '.yml'), 'utf8'))
  const ci = ['os-verification', 'sandbox-and-replay', 'linux-wasm', 'linux-wasm-reentry', 'reproducible-wasi', 'python-image', 'engines'].map(load)
  checkWorkflows(ci)
  for (const change of /** @type {((workflows: any[]) => void)[]} */ ([
    ([os]) => { os.jobs.obligations.if = "github.event_name == 'push'" },
    ([os]) => { os.jobs.obligations.steps = os.jobs.obligations.steps.filter(step => step.run !== 'npm run typecheck') },
    ([os]) => { os.jobs.rust['continue-on-error'] = true },
    ([,,,,,, engines]) => { delete engines.jobs['arm64-differential'] },
    ([,,,,,, engines]) => { engines.jobs['riscv-replay'].if = '${{ false }}' },
    ([,, linux]) => { delete linux.on.pull_request },
    ([,,, reentry]) => { reentry.on.pull_request.paths = ['docs/**'] },
    ([,,,, builds]) => { builds.on.pull_request.paths = ['flake.nix'] },
  ])) {
    const modified = structuredClone(ci)
    change(modified)
    assert.throws(() => checkWorkflows(modified), /Missing required PR command/)
  }
})

test('the upstream comparison follows the shipping pin instead of a stale commit', () => {
  const load = name => parse(readFileSync(resolve(import.meta.dirname, '../.github/workflows/' + name + '.yml'), 'utf8'))
  const pin = JSON.parse(readFileSync(resolve(import.meta.dirname, '../vendor/chronolog/PIN.json'), 'utf8')).source
  const os = load('os-verification')
  checkUpstreamRevisions([os], pin)
  const step = os.jobs.compatibility.steps.find(s => s.with?.repository === 'werg/chronolog')
  const stale = '3472c762db58268176d3d28866aa4664c0293d34'
  assert.notEqual(stale, pin)
  for (const ref of [stale, "${{ github.event_name == 'schedule' && 'main' || '" + stale + "' }}"]) {
    const modified = structuredClone(os)
    modified.jobs.compatibility.steps.find(s => s.with?.repository === 'werg/chronolog').with.ref = ref
    assert.throws(() => checkUpstreamRevisions([modified], pin), /differs from vendor\/chronolog\/PIN\.json/)
  }
  assert.equal(step.with.ref, '${{ steps.upstream.outputs.ref }}')
  assert.throws(() => checkUpstreamRevisions([os], 'not-a-commit'), /no upstream source commit/)
})

test('the WASI comparison installs pinned dependencies before running the verifier tests', () => {
  const workflow = parse(readFileSync(resolve(import.meta.dirname, '../.github/workflows/reproducible-wasi.yml'), 'utf8'))
  const commands = workflow.jobs.verify.steps.flatMap(step => (step.run ?? '').split('\n').map(line => line.trim()))
  const install = commands.indexOf('npm ci --ignore-scripts')
  const verify = commands.indexOf('node scripts/test-strict.mjs tests/reproducible-wasi.test.mjs')
  assert.ok(install >= 0 && install < verify, 'Install the peer-session package before loading the WASI verifier')
})
