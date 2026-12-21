// SPDX-License-Identifier: MIT
// Test runs leave nothing in the system's temporary directory: scripts/owned-temp-dir.mjs removes a
// process's directories however it ends (and sweeps those of processes killed outright),
// tests/temp-dir.mjs builds a test's directories on it, scripts/private-tmp.mjs gives a run its own
// TMPDIR, removed with the run, and scripts/check-temp-dirs.mjs fails on a raw one.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { rawTempDirCalls, rawTempDirs } from '../scripts/check-temp-dirs.mjs'
import { sweepStale } from '../scripts/owned-temp-dir.mjs'
import { tempDir } from './temp-dir.mjs'

const wrapper = fileURLToPath(new URL('../scripts/private-tmp.mjs', import.meta.url))
const ownedModule = new URL('../scripts/owned-temp-dir.mjs', import.meta.url).href
const helperModule = new URL('./temp-dir.mjs', import.meta.url).href

/** Runs `node <args>` with TMPDIR set to `tmp` (and no run around it); resolves its exit code, signal and output. */
function run(tmp, args, /** @type {{ onOutput?: any }} */ { onOutput } = {}) {
  return new Promise((resolveRun, reject) => {
    const env = { ...process.env, TMPDIR: tmp }
    for (const name of ['NODE_COMPILE_CACHE', 'OUTER_TMPDIR', 'NODE_TEST_CONTEXT']) delete env[name]
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk; onOutput?.(child, stdout) })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('exit', (code, signal) => resolveRun({ code, signal, stdout, stderr }))
  })
}
const script = body => ['--input-type=module', '-e', body]
/** What is in `tmp`, but Node's compile cache, which a run turns on there for every process it starts. */
const entries = tmp => readdirSync(tmp).filter(name => name !== 'node-compile-cache')
// (spelled out at run time, so this file holds no raw call itself)
const make = (name, args) => name + '(' + args + ')'
const rawDir = prefix => `import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'
  const raw = ${make('mkdtempSync', 'join(tmpdir(), ' + JSON.stringify(prefix) + ')')};`

test('an owned directory goes on a normal exit, on an uncaught error and on SIGTERM; a killed one is swept by the next owner', async t => {
  const tmp = tempDir(t, 'owned-temp-test-')
  const owning = tail => script(`import { ownedTempDir } from ${JSON.stringify(ownedModule)}
    const dir = ownedTempDir('owned-'); console.log(dir); ${tail}`)
  // (each checked before the next run, which would sweep what a gone process left)
  const gone = outcome => assert.equal(existsSync(outcome.stdout.trim()), false, outcome.stdout.trim() + ' is removed')
  const normal = await run(tmp, owning(''))
  assert.equal(normal.code, 0)
  gone(normal)
  const thrown = await run(tmp, owning(`setTimeout(() => { throw Error('boom') })`))
  assert.equal(thrown.code, 1)
  gone(thrown)
  const signalled = await run(tmp, owning('setInterval(() => {}, 1000)'), { onOutput: child => child.kill('SIGTERM') })
  assert.equal(signalled.code, 143)
  gone(signalled)
  const killed = await run(tmp, owning('setInterval(() => {}, 1000)'), { onOutput: child => child.kill('SIGKILL') })
  assert.equal(killed.signal, 'SIGKILL')
  // SIGKILL leaves its directory; the next owner of the prefix removes it, and keeps a live process's
  const left = killed.stdout.trim()
  assert.equal(existsSync(left), true)
  mkdirSync(join(tmp, 'owned-' + process.pid + '-alive'))
  assert.deepEqual(sweepStale('owned-', { base: tmp }), [left.slice(tmp.length + 1)])
  assert.deepEqual(entries(tmp), ['owned-' + process.pid + '-alive'])
})

test('many owned directories share one set of handlers; a kept one is named for no process and outlives it', async t => {
  const tmp = tempDir(t, 'owned-temp-test-')
  const many = await run(tmp, script(`import { ownedTempDir } from ${JSON.stringify(ownedModule)}
    for (let i = 0; i < 40; i++) ownedTempDir('many-')
    console.log(ownedTempDir('kept-', { keep: true }))`))
  assert.equal(many.code, 0)
  assert.equal(many.stderr, '', 'no MaxListenersExceededWarning')
  const kept = many.stdout.trim()
  assert.match(kept, /\/kept-\w{6}$/)
  assert.deepEqual(entries(tmp), [kept.slice(tmp.length + 1)])
  assert.deepEqual(sweepStale('kept-', { base: tmp, isAlive: () => false }), [])
})

test("a test's directory goes when the test ends, and with its process on SIGTERM", async t => {
  const tmp = tempDir(t, 'owned-temp-test-')
  const testing = body => script(`import { test } from 'node:test'; import { tempDir } from ${JSON.stringify(helperModule)}
    test('uses a directory', t => { const dir = tempDir(t, 'case-'); console.log(dir); ${body} })`)
  const passed = await run(tmp, testing(''))
  assert.equal(passed.code, 0, passed.stdout + passed.stderr)
  assert.deepEqual(entries(tmp), [])
  const stopped = await run(tmp, testing('return new Promise(() => setInterval(() => {}, 1000))'), { onOutput: (child, stdout) => { if (/case-/.test(stdout)) child.kill('SIGTERM') } })
  assert.notEqual(stopped.code, 0)
  assert.deepEqual(entries(tmp), [])
})

test('a run keeps its exit code; what a killed command left in its TMPDIR goes with it; a run killed outright is swept by the next', async t => {
  const tmp = tempDir(t, 'private-tmp-test-')
  const failing = await run(tmp, [wrapper, process.execPath, ...script(`import { tmpdir } from 'node:os'
    if (!tmpdir().startsWith(${JSON.stringify(tmp)} + '/chronolog-os-run-')) throw Error('not a private TMPDIR: ' + tmpdir())
    process.exit(3)`)])
  assert.equal(failing.code, 3, failing.stderr)
  const killed = await run(tmp, [wrapper, process.execPath, ...script(rawDir('mutation-') + " process.kill(process.pid, 'SIGKILL')")])
  assert.equal(killed.code, 128)
  assert.deepEqual(entries(tmp), [])
  // The runner itself killed outright (with its command): its directory stays until the next run
  let commandPid
  const gone = await run(tmp, [wrapper, process.execPath, ...script(rawDir('cargo-') + ' console.log(process.pid); setInterval(() => {}, 1000)')], {
    onOutput: (child, stdout) => { if (commandPid || !stdout.includes('\n')) return; commandPid = Number(stdout); process.kill(commandPid, 'SIGKILL'); child.kill('SIGKILL') },
  })
  assert.equal(gone.signal, 'SIGKILL')
  const [left] = entries(tmp)
  assert.match(left, /^chronolog-os-run-\d+-\w{6}$/)
  assert.match(readdirSync(join(tmp, left))[0], /^cargo-/)
  const next = await run(tmp, [wrapper, process.execPath, ...script('')])
  assert.equal(next.code, 0, next.stderr)
  assert.deepEqual(entries(tmp), [])
})

test("a strict run fails on what it leaves; Node's compile cache stays outside the run", async t => {
  const tmp = tempDir(t, 'private-tmp-test-')
  const leaky = await run(tmp, [wrapper, '--strict', process.execPath, ...script(rawDir('templates-') + `
    if (process.env.OUTER_TMPDIR !== ${JSON.stringify(tmp)} || process.env.NODE_COMPILE_CACHE !== ${JSON.stringify(join(tmp, 'node-compile-cache'))}) throw Error('cache inside the run')`)])
  assert.equal(leaky.code, 1, leaky.stderr)
  assert.match(leaky.stderr, /left 1 entry in its temporary directory/)
  assert.match(leaky.stderr, /^ {2}templates-\w{6}$/m)
  assert.deepEqual(entries(tmp), [])
})

test('a raw mkdtemp under the temporary directory is found, in each of its spellings, and not in comments', () => {
  const sources = [
    `const dir = await ${make('mkdtemp', "join(tmpdir(), 'core-')")}`,
    `const dir = ${make('mkdtempSync', "resolve(tmpdir(), 'wasi-repro-')")}`,
    `const dir = fs.${make('mkdtempSync', "path.join(os.tmpdir(), 'x-')")}`,
    `const etc = ${make('mkdtempSync', "join(process.env.TMPDIR ?? '/tmp', 'execd-etc-')")}`,
    `const { ${'mkdtemp'}: temp } = await import('node:fs/promises')\nconst dir = await ${make('temp', "join(tmp(), 'x-'), tmpdir()")}`,
    `const scratch = tmpdir()\nconst root = ${make('mkdtempSync', "join(scratch, 'x-')")}`,
  ]
  for (const source of sources) assert.equal(rawTempDirCalls(source).length, 1, source)
  assert.equal(rawTempDirCalls(`// ${make('mkdtemp', 'tmpdir()')}\n\n${sources[5]}`)[0].line, 4)
  for (const source of [
    `// a raw \`${make('mkdtemp', 'join(tmpdir(), …)')}\``,
    "const dir = ownedTempDir('core-')",
    "const dir = tempDir(t, 'core-')",
    `const cwd = ${make('mkdtempSync', "join(root, '.os-mutations-')")}`,
  ]) assert.deepEqual(rawTempDirCalls(source), [], source)
  assert.deepEqual(rawTempDirs(resolve(import.meta.dirname, '..')), [])
})
