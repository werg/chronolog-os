// SPDX-License-Identifier: MIT
// A log with an OS `os/dev`, its drive and a process tree, for foreground job tests.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { connectLogService, contentInStore } from '@chronolog/peer-session/log-service'
import { MemoryBytesStore } from '@chronolog/records'
import { ContentAddressedStore, parseCasRef, readWasiProcV3Descriptor } from '@chronolog/peer-session/kernel'
import { osBuiltins } from '../packages/wasm-os/src/sql.ts'
import { bindOsVfs } from '../packages/wasm-os/src/os-browser.ts'
import { createOs, jobDescriptors, PREINSTALLED_DIR, preinstalledPython } from '../packages/wasm-os/src/os.ts'
import { execOnOs } from '../packages/wasm-os/src/jobs.ts'
import { bindProcTree, stepFence } from '../packages/wasm-os/src/proc-tree.ts'
import { readContinuationFile } from '../packages/wasm-os/src/continuation-file.ts'
import { jobProgram } from '../packages/image/program.ts'
import { PYTHON_LIMITS } from '../packages/wasm-os/src/program-forms.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'

export type OsApp = import('./helpers.ts').OsApp
export type Cas = OsApp['cas']

export const TTY = Object.freeze({ cols: 80, rows: 24 })
/** Terminal output as plain words: escape sequences and carriage returns become spaces. */
export const plain = (text: unknown) => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\x1b[=>M]/gu, ' ').replace(/[ \r]+/gu, ' ')

/** The image's CPython (packages/nix-autoport/python.json): the one Python of the OS. */
export const PYTHON_IMAGE_INDEX = join(PREINSTALLED_DIR, 'python.json')
/** The image's CPython job program. */
export const PYTHON_JOB_PROGRAM = join(PREINSTALLED_DIR, 'jobs/cpython-python3.continuation')

/** The config of the `os/dev` binding (JSON: its `jobs`, its `derive` descriptors), as a log session reads it. */
export const osDevConfig = (app: OsApp) => present(present(app.session.authority).latest().registers.bindings.get('os/dev')).config as import('../packages/wasm-os/src/shapes.ts').OsConfig

/** /pkg/python3, py, python and the image's libraries (IPython's and pip), from the image. */
export async function imagePythonPackages(cas: Parameters<typeof preinstalledPython>[0]) {
  return (await preinstalledPython(cas)).packages
}

/** The image's CPython job program, as putJobProgram takes it. */
export const pythonJobProgram = () => continuationProgram(PYTHON_JOB_PROGRAM)

/** The program of `<path>.wasm` and `<path>.json`, as putJobProgram takes it. */
export const continuationProgram = (path: string) =>
  readContinuationFile(JSON.parse(readFileSync(path + '.json', 'utf8')), new Uint8Array(readFileSync(path + '.wasm')), path)

/** The job program of the interpreter `wasm`: the image's when it was built from these bytes, or built here in minutes. */
export async function interpreterJobProgram(wasm: Uint8Array) {
  const { source } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'jobs.json'), 'utf8')).programs.python3
  return createHash('sha256').update(wasm).digest('hex') === source ? pythonJobProgram() : jobProgram(wasm, { maxMemoryBytes: PYTHON_LIMITS.maxMemoryBytes })
}

// A program that exports libc `raise` gets its signals where it waits: the read is interrupted
// (EINTR), and `raise` ran first. This one prints the signal number it caught, and what it read.
export const signalProgram = async ({ raise }: { raise?: boolean }) => {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.parseText(`(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 96) "caught ")
  (data (i32.const 112) "got ")
  (global $caught (mut i32) (i32.const 0))
  (func $raise ${raise ? '(export "raise")' : ''} (param $sig i32) (result i32)
    (global.set $caught (local.get $sig)) (i32.const 0))
  (func $out (param $ptr i32) (param $len i32)
    (i32.store (i32.const 24) (local.get $ptr)) (i32.store (i32.const 28) (local.get $len))
    (drop (call $fd_write (i32.const 1) (i32.const 24) (i32.const 1) (i32.const 32))))
  (func (export "_start") (local $r i32)
    (i32.store (i32.const 16) (i32.const 64)) (i32.store (i32.const 20) (i32.const 32))
    (loop $next
      (local.set $r (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 8)))
      (if (i32.eq (local.get $r) (i32.const 27)) (then
        (i32.store8 (i32.const 103) (i32.add (i32.const 48) (i32.div_u (global.get $caught) (i32.const 10))))
        (i32.store8 (i32.const 104) (i32.add (i32.const 48) (i32.rem_u (global.get $caught) (i32.const 10))))
        (i32.store8 (i32.const 105) (i32.const 10))
        (call $out (i32.const 96) (i32.const 10))
        (br $next)))
      (br_if $next (i32.eq (local.get $r) (i32.const 6)))
      (if (i32.or (local.get $r) (i32.eqz (i32.load (i32.const 8)))) (then (return)))
      (call $out (i32.const 112) (i32.const 4))
      (call $out (i32.const 64) (i32.load (i32.const 8)))
      (br $next))))`)
  try {
    module.setFeatures(binaryen.Features.All)
    return await jobProgram(module.emitBinary())
  } finally {
    module.dispose()
  }
}

/**
 * What a host that holds an OS image in `store` holds for every page (`openJobOs` `shared`): all that
 * `roots` (images, builds) and `descriptors` reach, with the image each descriptor names, which it
 * does not link. A host answers only for content it holds whole, so one node missing is refused
 * here (SHARED_IMAGE_INCOMPLETE) and not in some later write that names it.
 */
export async function sharedImageContent(store: import('@chronolog/records').BytesStore, { roots = [], descriptors = [] }: { roots?: readonly string[], descriptors?: readonly string[] }) {
  const cas = new ContentAddressedStore({ store })
  const images = await Promise.all(descriptors.map(async ref => (await readWasiProcV3Descriptor(cas, ref)).image ?? []))
  const held = await cas.reachable([...roots, ...descriptors, ...images.flat()].map(ref => ref.startsWith('cas:') ? parseCasRef(ref) : ref))
  const missing: string[] = []
  for (const hash of held) if (!await cas.get(hash, 'any', { cache: false })) missing.push(hash)
  if (missing.length > 0) throw new Error(`SHARED_IMAGE_INCOMPLETE:${missing.length} of ${held.size} nodes are not in the store, such as ${missing[0]}`)
  return contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
}

class PackingStore extends MemoryBytesStore { readonly packsValues = true }
async function logServer(t: { after(run: () => unknown): void }) {
  const child = fork(new URL('./log-server.ts', import.meta.url), { execArgv: [] })
  t.after(() => { child.disconnect() })
  const { url, info } = await new Promise<{ url: string, info: ReturnType<LogService['info']> }>((resolve, reject) => {
    child.once('message', message => { resolve(message as { url: string, info: ReturnType<LogService['info']> }) }).once('exit', code => { reject(new Error(`LOG_SERVER_ENDED:${code}`)) })
  })
  return { host: connectLogService(url, { signals: false }), info: () => info }
}

/**
 * `jobs(cas)` returns the OS `jobs` map (command -> descriptor ref or launcher entry); the process
 * tree admits their descriptors. `os` is the rest of createOs's options: by default a bare image
 * (`packages: {}`); `{}` binds the preinstalled image with its job builds. `shared` is what the host holds for every page
 * (`LogService` `content`), as it holds the OS image and the builds the image pins.
 */
export async function openJobOs(
  t: { after(run: () => unknown): void },
  jobs: (cas: Cas) => Promise<import('../packages/wasm-os/src/shapes.ts').JobMap> | import('../packages/wasm-os/src/shapes.ts').JobMap,
  {
    os: osOptions = { packages: {} },
    factFuel,
    shared,
    apart = false,
    drivePolicy,
  }: {
    os?: Partial<Parameters<typeof createOs>[1]>
    /** The most fuel that one write may use. */
    factFuel?: number
    shared?: import('@chronolog/peer-session/log-service').ContentHost
    /** The log's service in a process of its own, and a store that packs what it sends, as a page has them: for measuring. */
    apart?: boolean
    /** The rules of the drive `vfs`, which is bound before the OS. */
    drivePolicy?: import('../packages/wasm-os/src/os.ts').OsVfsPolicyOptions
  } = {},
) {
  const far = apart ? await logServer(t) : null
  const host = far?.host ?? new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), ...(shared === undefined ? {} : { content: [shared] }) })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(far ?? host as LogService), creator: identity, creatorAccountId: 'alice',
    ...(factFuel === undefined ? {} : { settings: { '/': { limits: { fuel: factFuel } } } }) })
  /** `reducerHost`: the session makes its steps in this host's workers. */
  const open = (derive: import('./helpers.ts').DeriveOptions, { reducerHost }: { reducerHost?: ReturnType<typeof import('@chronolog/peer-session/native').createNodeReducerHostAt> } = {}) =>
    LogApplicationSession.open({ genesis, identity, host, store: apart ? new PackingStore() : new MemoryBytesStore(), syncIntervalMs: 0, builtins: osBuiltins(), derive, ...(reducerHost === undefined ? {} : { reducerHost }) })
  const app = await open({ policy: { mode: 'execute' } })
  assert.ok(app.session.authority)
  t.after(() => app.close())
  await app.sync()
  await bindOsVfs(app, { accountsTopic: 'os/dev', ...(drivePolicy === undefined ? {} : { policy: drivePolicy }) })
  const os = await createOs(app, { name: 'dev', ...osOptions, jobs: await jobs(app.cas) })
  const config = present(app.session.authority.latest().registers.bindings.get('os/dev')).config
  const descriptors = jobDescriptors((config as import('../packages/wasm-os/src/shapes.ts').OsConfig))
  // An OS without terminal programs needs no process tree
  if (descriptors.length) await bindProcTree(app, { descriptors })
  const proc = (pid: string, session = app) => session.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid } })
  const deliver = (pid: string, data: unknown) => [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid, kind: 'stdin', data, step: true } } }]
  // Each input is one signed operation, with the files its step writes.
  const send = (pid: string, data: unknown, { operationId = `key.${globalThis.crypto.randomUUID()}` } = {}) =>
    submitStep(pid, deliver(pid, data), operationId)
  /**
   * Run the next slice of a yielded job (os-topic JOB_SLICE_FUEL), or wake a job sleeping until a
   * deadline once it is due, fenced to the continuation it resumes, as the Desktop's process
   * scheduler (proc-tree runQuantum) does. The id names that continuation, so a retry is the same
   * operation. Returns null when the process has nothing due: it waits for input or a receipt.
   */
  const step = async (pid: string) => {
    const cur = await proc(pid)
    const c = cur?.pendingContinuation
    if (!c?.stepId) return null
    const sleeping = cur.status === 'waiting' && !String(cur.waitReason).startsWith('http:') && Number.isSafeInteger(cur.nextDeadlineMs)
    if (cur.status !== 'yielded' && cur.status !== 'ready' && !sleeping) return null
    const deadlineMs = sleeping ? cur.nextDeadlineMs as number : undefined
    // A timer may end a millisecond before the clock says so
    while (deadlineMs !== undefined && Date.now() < deadlineMs) await new Promise(resolve => setTimeout(resolve, deadlineMs - Date.now()))
    const fence = stepFence(c)
    const deadline = deadlineMs !== undefined ? { deadlineMs } : {}
    const operationId = 'wake.' + createHash('sha256').update(JSON.stringify([pid, fence, cur.stateRoot ?? null, deadline])).digest('hex')
    return submitStep(pid, [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: { pid, fence, ...deadline } } }], operationId)
  }
  /**
   * Run a job's slices until it waits or exits (at most `slices`), as the device that shows it
   * does. `stdoutDelta` is what all of them wrote, from `first` (an input's or exec's state) on.
   */
  const settle = async (pid: string, first = (null as Awaited<ReturnType<typeof proc>> | null), { slices = 64 } = {}) => {
    let cur: Awaited<ReturnType<typeof proc>> | null = first ?? await proc(pid)
    let delta = cur?.stdoutDelta ?? ''
    for (let i = 0; i < slices && (cur?.status === 'yielded' || cur?.status === 'ready'); i++) {
      cur = await step(pid)
      delta += cur?.stdoutDelta ?? ''
    }
    return cur && { ...cur, stdoutDelta: delta }
  }
  const submitStep = async (pid: string, updates: import('../packages/wasm-os/src/shapes.ts').LogTopicUpdate[], operationId: string) => {
    const preview = await app.simulate({ updates, operationId })
    assert.ok(preview.outcomes.every(o => o.outcome === 'accepted'), JSON.stringify(preview.outcomes))
    const done = await (await app.submit({ operationId, updates })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await app.sync()
    return proc(pid)
  }
  /** The outcome of an input that is only previewed: refused inputs are never signed. */
  const preview = async (pid: string, data: unknown) => (await app.simulate({ updates: deliver(pid, data) })).outcomes
  const exec = (argv: string[], pid: string, extra = {}) => execOnOs(app, { name: 'dev', argv, pid, tty: TTY, cwd: '/mnt', ...extra })
  const file = (path: string, session = app) => session.query<import('../packages/wasm-os/src/shapes.ts').VfsRange>('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  const writeFile = async (path: string, text: string) => {
    const done = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, text } } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await app.sync()
  }
  /** Another device, which finds all that was written here. */
  const another: typeof open = async (...options) => { await app.sync(); return open(...options) }
  return { app, os, host, genesis, identity, open: another, proc, send, step, settle, preview, exec, file, writeFile }
}
