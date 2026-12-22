// SPDX-License-Identifier: MIT
// Shared lifecycle for the bounded Linux qualification gates.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Both stages resolve these paths relative to the reentry scripts. Any change
// to the page producer or its runtime inputs requires fresh qualification.
export const checkpointEvidenceFiles = Object.freeze(['../linux-wasm/gate-evidence.mjs', 'kernel-checkpoint-pages.mjs', 'kernel-checkpoint-cas.mjs', 'kernel-snapshot-admission.mjs',
  'kernel-auto-host.mjs', 'kernel-auto-transform.mjs', 'kernel-auto-config.mjs',
  '../../vendor/chronolog/PIN.json', '../../package-lock.json', '../../package.json'])

export function checkPageEvidence(recorded, current) {
  for (const path of checkpointEvidenceFiles) {
    assert.ok(typeof current[path] === 'string' && recorded?.[path] === current[path],
      'Rerun page qualification after changing ' + path)
  }
}

// The source-build gates run on POSIX. Keep the child, its provenance checker
// and any running git invocations in one process group owned by this deadline.
export async function runGate(args, timeout = 1_200_000, /** @type {{ preparedMessage?: any }} */ { preparedMessage } = {}) {
  const grouped = process.platform !== 'win32'
  /** @type {import('node:child_process').StdioOptions} */
  const stdio = preparedMessage ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit'
  const child = spawn(process.execPath, args, { detached: grouped, stdio })
  let expired = false
  let prepared = false
  let cleanupTimer, reaped = false
  const stop = () => {
    try {
      if (grouped && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH') throw error }
  }
  const timer = setTimeout(() => { expired = true; stop() }, timeout)
  // The offline compiler can stall during Node worker teardown after it has
  // flushed and validated both artifacts. Allow normal exit first. Execution
  // still has to reopen and verify the cache in a separate process.
  const acknowledge = message => {
    prepared = message === preparedMessage
    if (prepared) cleanupTimer = setTimeout(() => { reaped = true; stop() }, 1_000)
  }
  if (preparedMessage) child.once('message', acknowledge)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    const [status, signal] = await once(child, 'exit')
    if (expired) throw new Error('Native Linux qualification watchdog expired')
    if (preparedMessage && !prepared) throw new Error('Missing native preparation acknowledgement')
    if (reaped && signal === 'SIGKILL') return 0
    return status ?? 1
  } finally {
    clearTimeout(timer)
    clearTimeout(cleanupTimer)
    child.off('message', acknowledge)
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}

export async function checkedCompiler(options, work) {
  const root = resolve(options['--chronolog'])
  assert.equal(resolve(options['--compiler']), join(root, 'tools/prototypes/compile-native-wasm-continuation.ts'))
  assert.equal(resolve(options['--binaryen']), join(root, 'node_modules/binaryen/index.js'))
  const path = join(work, 'kernel-auto-compiler-provenance-result.json')
  const expected = JSON.parse(await readFile(path, 'utf8'))
  assert.match(expected.revision, /^[0-9a-f]{40}$/)
  const verify = () => {
    const output = execFileSync(process.execPath, [fileURLToPath(new URL('compiler-provenance.mjs', import.meta.url)),
      '--root', root, '--expected-rev', expected.revision, '--output', path, '--mode', 'checked-json'],
    { encoding: 'utf8', timeout: 60_000 })
    const checked = JSON.parse(output)
    assert.deepEqual(checked, expected, 'Compiler provenance changed during qualification')
    return checked
  }
  const compilerProvenance = verify()
  const meter = 'tools/prototypes/continuation-work.mjs'
  const implementationSha256 = compilerProvenance.files[meter].sha256
  // The pinned meter is a standalone ES module. Execute the exact bytes
  // checked against the verified record, without a second load by pathname.
  const bytes = await readFile(join(root, meter))
  assert.equal(hash(bytes), implementationSha256, 'Work meter changed before import')
  const module = await import('data:text/javascript;base64,' + bytes.toString('base64'))
  return { compilerProvenance, implementationSha256, module, verify }
}

export async function checkedContextKernel(work, fixture) {
  const bytes = await readFile(join(work, 'context-kernel-result.json'))
  assert.equal(hash(bytes), fixture.buildSha256, 'Context kernel record changed after preparation')
  return JSON.parse(bytes.toString('utf8'))
}

export async function publishObservation(output, text) {
  const temporary = output + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, text, { flag: 'wx' })
    await rename(temporary, output)
  } finally {
    await rm(temporary, { force: true })
  }
}
