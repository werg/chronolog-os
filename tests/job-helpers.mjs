// SPDX-License-Identifier: MIT
// A log with an OS `os/dev`, its drive and a process tree, for foreground job tests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { MemoryBytesStore } from '@chronolog/records'
import { ContentAddressedStore, parseCasRef, readWasiProcV3Descriptor } from '@chronolog/peer-session/kernel'
import { osBuiltins } from '../packages/wasm-os/src/sql.mjs'
import { bindOsTopic } from '../packages/wasm-os/src/os-browser.mjs'
import { createOs, jobDescriptors, PREINSTALLED_DIR, preinstalledPython, requireImageFiles } from '../packages/wasm-os/src/os.mjs'
import { execOnOs } from '../packages/wasm-os/src/jobs.mjs'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.mjs'
import { readContinuationFile } from '../packages/wasm-os/src/continuation-file.mjs'
import { buildJobProgram, PYTHON_JOB_LIMITS } from '../scripts/build-job-programs.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

/** @typedef {import('./helpers.mjs').OsApp} OsApp */
/** @typedef {OsApp['cas']} Cas */

export const TTY = Object.freeze({ cols: 80, rows: 24 })
/** Terminal output as plain words: escape sequences and carriage returns become spaces. */
export const plain = (/** @type {unknown} */ text) => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\x1b[=>M]/gu, ' ').replace(/[ \r]+/gu, ' ')

requireImageFiles()
/** The image's CPython (packages/nix-autoport/python.json): the one Python of the OS. */
export const PYTHON_IMAGE_INDEX = join(PREINSTALLED_DIR, 'python.json')
/** The image's CPython job program (scripts/build-job-programs.mjs). */
export const PYTHON_JOB_PROGRAM = join(PREINSTALLED_DIR, 'jobs/cpython-python3.continuation')

/** The config of the `os/dev` binding (JSON: its `jobs`, its `derive` descriptors), as a log session reads it. */
export const osDevConfig = (/** @type {OsApp} */ app) => /** @type {any} */ (present(present(app.session.authority).latest().registers.bindings.get('os/dev')).config)

/** /pkg/python3, py, python and the image's libraries (IPython's and pip), from the image. */
export async function imagePythonPackages(/** @type {Parameters<typeof preinstalledPython>[0]} */ cas) {
  return (await preinstalledPython(cas)).packages
}

/** The image's CPython job program, as putJobProgram takes it. */
export const pythonJobProgram = () => continuationProgram(PYTHON_JOB_PROGRAM)

/** The program of `<path>.wasm` and `<path>.json`, as putJobProgram takes it. */
export const continuationProgram = (/** @type {string} */ path) =>
  readContinuationFile(JSON.parse(readFileSync(path + '.json', 'utf8')), new Uint8Array(readFileSync(path + '.wasm')), path)

/** The job program of the interpreter `wasm`: the image's when it was built from these bytes, or built here in minutes. */
export async function interpreterJobProgram(/** @type {Uint8Array} */ wasm) {
  const { source } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'jobs.json'), 'utf8')).programs.python3
  return createHash('sha256').update(wasm).digest('hex') === source ? pythonJobProgram() : buildJobProgram(wasm, PYTHON_JOB_LIMITS)
}

/**
 * What a host that holds an OS image in `store` holds for every page (`openJobOs` `shared`): all that
 * `roots` (images, builds) and `descriptors` reach, with the image each descriptor names, which it
 * does not link. A host answers only for content it holds whole, so one node missing is refused
 * here (SHARED_IMAGE_INCOMPLETE) and not in some later write that names it.
 * @param {import('@chronolog/records').BytesStore} store
 * @param {{ roots?: readonly string[], descriptors?: readonly string[] }} content refs or hashes
 */
export async function sharedImageContent(store, { roots = [], descriptors = [] }) {
  const cas = new ContentAddressedStore({ store })
  const images = await Promise.all(descriptors.map(async ref => (await readWasiProcV3Descriptor(cas, ref)).image ?? []))
  const held = await cas.reachable([...roots, ...descriptors, ...images.flat()].map(ref => ref.startsWith('cas:') ? parseCasRef(ref) : ref))
  const missing = []
  for (const hash of held) if (!await cas.get(hash, 'any', { cache: false })) missing.push(hash)
  if (missing.length > 0) throw new Error(`SHARED_IMAGE_INCOMPLETE:${missing.length} of ${held.size} nodes are not in the store, such as ${missing[0]}`)
  return contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
}

/**
 * `jobs(cas)` returns the OS `jobs` map (command -> descriptor ref or launcher entry); the process
 * tree admits their descriptors. `os` is the rest of createOs's options: by default a bare image
 * (`packages: {}`); `{}` binds the preinstalled image with its job builds. `shared` is what the host holds for every page
 * (`LogService` `content`), as it holds the OS image and the builds the image pins.
 */
export async function openJobOs(/** @type {{ after(run: () => unknown): void }} */ t, /** @type {(cas: Cas) => any} */ jobs, /** @type {{ os?: Record<string, any>, factFuel?: any, shared?: import('@chronolog/peer-session/log-service').ContentHost }} */ { os: osOptions = { packages: {} }, factFuel, shared } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), ...(shared === undefined ? {} : { content: [shared] }) })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity, creatorAccountId: 'alice',
    domains: [{ domain: 'os', ...(factFuel === undefined ? {} : { factFuel }), isDefaultDomain: true, topics: ['vfs', 'os/dev', 'procs', 'db'] }] })
  const open = (/** @type {import('./helpers.mjs').DeriveOptions} */ derive) => LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(),
    syncIntervalMs: 0, builtins: osBuiltins(), derive })
  const app = await open({ policy: { mode: 'execute' }, attest: true })
  assert.ok(app.session.authority)
  t.after(() => app.close())
  await app.sync()
  await bindOsTopic(app, 'vfs', { accountsTopic: 'os/dev' })
  const os = await createOs(app, { name: 'dev', ...osOptions, jobs: await jobs(app.cas) })
  const config = present(app.session.authority.latest().registers.bindings.get('os/dev')).config
  const descriptors = jobDescriptors(/** @type {import('../packages/wasm-os/src/shapes.mjs').OsConfig} */ (config))
  // An OS without terminal programs needs no process tree
  if (descriptors.length) await bindProcTree(app, { descriptors })
  const proc = (/** @type {string} */ pid, session = app) => session.query('procs', { query: 'get', arguments: { pid } })
  const deliver = (/** @type {string} */ pid, /** @type {unknown} */ data) => [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid, kind: 'stdin', data, step: true } } }]
  // Each input is one signed operation, with the files its step writes.
  const send = (/** @type {string} */ pid, /** @type {unknown} */ data, { operationId = `key.${globalThis.crypto.randomUUID()}` } = {}) =>
    submitStep(pid, deliver(pid, data), operationId)
  /**
   * Run the next slice of a yielded job (os-topic JOB_SLICE_FUEL), or wake a job sleeping until a
   * deadline once it is due, fenced to the continuation it resumes, as the Desktop's process
   * scheduler (proc-tree runQuantum) does. The id names that continuation, so a retry is the same
   * operation. Returns null when the process has nothing due: it waits for input or a receipt.
   */
  const step = async (/** @type {string} */ pid) => {
    const cur = await proc(pid)
    const c = cur?.pendingContinuation
    if (!c?.stepId) return null
    const sleeping = cur.status === 'waiting' && !String(cur.waitReason).startsWith('http:') && Number.isSafeInteger(cur.nextDeadlineMs)
    if (cur.status !== 'yielded' && cur.status !== 'ready' && !sleeping) return null
    // A timer may end a millisecond before the clock says so
    while (sleeping && Date.now() < cur.nextDeadlineMs) await new Promise(resolve => setTimeout(resolve, cur.nextDeadlineMs - Date.now()))
    const fence = { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId }
    const deadline = sleeping ? { deadlineMs: cur.nextDeadlineMs } : {}
    const operationId = 'wake.' + createHash('sha256').update(JSON.stringify([pid, fence, cur.stateRoot ?? null, deadline])).digest('hex')
    return submitStep(pid, [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: { pid, fence, ...deadline } } }], operationId)
  }
  /**
   * Run a job's slices until it waits or exits (at most `slices`), as the device that shows it
   * does. `stdoutDelta` is what all of them wrote, from `first` (an input's or exec's state) on.
   */
  const settle = async (/** @type {string} */ pid, first = /** @type {Awaited<ReturnType<typeof proc>> | null} */ (null), { slices = 64 } = {}) => {
    let cur = first ?? await proc(pid)
    let delta = cur?.stdoutDelta ?? ''
    for (let i = 0; i < slices && (cur?.status === 'yielded' || cur?.status === 'ready'); i++) {
      cur = await step(pid)
      delta += cur?.stdoutDelta ?? ''
    }
    return cur && { ...cur, stdoutDelta: delta }
  }
  const submitStep = async (/** @type {string} */ pid, /** @type {any[]} open JSON commands */ updates, /** @type {string} */ operationId) => {
    const preview = await app.simulate({ updates, operationId })
    assert.ok(preview.outcomes.every(o => o.outcome === 'accepted'), JSON.stringify(preview.outcomes))
    const done = await (await app.submit({ operationId, attest: true, updates, from: preview })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await app.sync()
    return proc(pid)
  }
  /** The outcome of an input that is only previewed: refused inputs are never signed. */
  const preview = async (/** @type {string} */ pid, /** @type {unknown} */ data) => (await app.simulate({ updates: deliver(pid, data) })).outcomes
  const exec = (/** @type {string[]} */ argv, /** @type {string} */ pid, extra = {}) => execOnOs(app, { name: 'dev', argv, pid, tty: TTY, cwd: '/mnt', ...extra })
  const file = (/** @type {string} */ path, session = app) => session.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  const writeFile = async (/** @type {string} */ path, /** @type {string} */ text) => {
    const done = await (await app.submit({ attest: true, updates: [{ topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, text } } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await app.sync()
  }
  return { app, os, host, genesis, identity, open, proc, send, step, settle, preview, exec, file, writeFile }
}
