// SPDX-License-Identifier: MIT
//! Runs a stranger's work in a process of its own, one for each work, which is killed when it has answered.
//!
//! What stands between the program and this device, from the inside out:
//!
//! 1. **WebAssembly.** The program reaches only its own memory and the calls of Chronolog's runtime, which has no files, no
//!    network and no clock of the device to give. It is metered, so it ends. This alone is what a program has to break first.
//! 2. **The process.** It has none of the keys, the session, the environment or the arguments of this one: it is sent the work,
//!    and may ask for content that `known` has. Node's permission model lets it read the runtime's own files, and neither
//!    write, start processes or threads, nor load native code. **Node 24 doesn't close the network that way, and the permission
//!    model is no wall against native code:** who breaks out of V8 has what the user has.
//! 3. **Bubblewrap,** on Linux where it works (`isolation: 'bubblewrap'`): namespaces of its own, so no network, no other
//!    process and no file system but the runtime, read-only. It holds for native code too, as far as the Linux kernel does,
//!    whose calls are not filtered.
//! 4. **Limits** on time, processor time, memory and the size of each message. Memory is measured from outside every 100 ms, so
//!    a program with many processes can be over for that long.
//!
//! What comes back is checked as far as it can be without running it again. A program that breaks out of V8 can also lie about
//! its own result, and then this executor claims something false.

import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join, parse } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import type { RunWork } from '@chronolog/derivations/runs'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { COMMAND_MEMORY_BYTES } from './program-limits.ts'
import { outputRootOf } from './run-record.ts'
import type { RunContent, RunFailure, RunOutcome } from './run-work.ts'
import { frameOf, framesOf, type FromSandbox, type SandboxJob, type SandboxNode } from './run-sandbox-child.ts'

export interface SandboxRun {
  readonly maxFuel: number
  /** What the work may leave out: the OS image, by `publicContent`. A program can name any hash and show what it gets. */
  readonly known?: RunContent
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface RunSandbox {
  readonly isolation: 'bubblewrap' | 'process' | 'none'
  /** What came of the work, or why it can't be run. Throws where this device is at fault, and on `signal`. */
  run(work: RunWork, options: SandboxRun): Promise<RunOutcome | RunFailure>
}

export interface RunSandboxOptions {
  /** The most memory a program may ask for. 1 GiB unless said otherwise. */
  readonly memoryBytes?: number
  /** Without it: bubblewrap where it works, else the process alone. With it: that, or an error. */
  readonly isolation?: 'bubblewrap' | 'process'
  /** The Node that runs the child (24.5 or later): this one, unless this is no plain Node, as in Electron. */
  readonly node?: string
  /** Tests: a script in the place of the child, which tries what a program could that got out of V8. */
  readonly child?: string
  /** Tests: files that this script may read. */
  readonly reads?: readonly string[]
}

/** A fault of this device or of the sandbox. It says nothing about the work. */
export class RunSandboxError extends Error {
  readonly code: 'RUN_SANDBOX_FAILED' | 'RUN_SANDBOX_UNAVAILABLE'
  constructor(code: RunSandboxError['code'], detail: string, options?: ErrorOptions) {
    super(`${code}: ${detail}`, options)
    this.name = 'RunSandboxError'
    this.code = code
  }
}

const TIMEOUT_MS = 10 * 60_000
/** What the engine and the content take beside the program's memory. */
const ENGINE_BYTES = 512 * 1024 * 1024
const WATCH_MS = 100
/** How many nodes one run may ask for. */
const MAX_NEEDS = 65_536
const HASH = /^[0-9a-f]{64}$/u

export function runSandbox(options: RunSandboxOptions = {}): Promise<RunSandbox> {
  return openSandbox(options, options.node ?? realpathSync(process.execPath))
}

async function openSandbox({ memoryBytes = COMMAND_MEMORY_BYTES, isolation, child: script = CHILD, reads: more = [] }: RunSandboxOptions, node: string): Promise<RunSandbox> {
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 65_536) throw new RangeError('memoryBytes')
  const reads = [...readsOfChild(), ...(script === CHILD ? [] : [script, ...more]).map(path => ({ path, real: path }))]
  const child = [
    node, '--permission', ...reads.flatMap(({ path, real }) => [...new Set([path, real])]).map(path => `--allow-fs-read=${path}`),
    '--disallow-code-generation-from-strings', `--max-old-space-size=${Math.ceil((memoryBytes + ENGINE_BYTES) / 2 ** 20)}`, script,
  ]
  const jail = isolation === 'process' ? null : await jailFor(node, reads)
  if (jail === null && isolation === 'bubblewrap') throw new RunSandboxError('RUN_SANDBOX_UNAVAILABLE', 'bubblewrap does not work here')
  const command = jail === null ? child : [...jail, ...child]
  return {
    isolation: jail === null ? 'process' : 'bubblewrap',
    run: (work, run) => runInChild(command, memoryBytes, work, run),
  }
}

// --- What the child may read ---------------------------------------------------------------------

const CHILD = join(import.meta.dirname, `run-sandbox-child${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`)

/** A file or folder, where it is looked for and where it lies: pnpm links packages from a store of its own. */
interface Read { readonly path: string, readonly real: string }

/** The child's own code: this package's, and the packages that it loads, each with those it needs. */
function readsOfChild(): Read[] {
  const own = import.meta.dirname, reads = new Map<string, Read>()
  for (const path of [own, join(own, '..', 'package.json')]) reads.set(path, { path, real: path })
  const add = (name: string, from: string): void => {
    for (let dir = from; ; dir = dirname(dir)) {
      const path = join(dir, 'node_modules', name)
      if (existsSync(join(path, 'package.json'))) {
        if (reads.has(path)) return
        const real = realpathSync(path)
        reads.set(path, { path, real })
        const { dependencies } = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
        for (const needed of Object.keys(dependencies ?? {})) add(needed, real)
        return
      }
      // One that isn't installed shows when the child loads it
      if (dirname(dir) === dir) return
    }
  }
  add('@chronolog/peer-session', own)
  return [...reads.values()]
}

// --- The jail ------------------------------------------------------------------------------------

/** Where the libraries lie that Node is linked with. No programs: nothing in there can start one but Node. */
const LIBRARIES = ['/usr/lib', '/usr/lib64', '/usr/local/lib', '/lib', '/lib64']

/** The command that shuts in what stands after it, or null where there is none or it doesn't work. */
async function jailFor(node: string, reads: readonly Read[]): Promise<string[] | null> {
  if (process.platform !== 'linux') return null
  const bwrap = (process.env.PATH ?? '').split(delimiter).filter(dir => dir.startsWith('/')).map(dir => join(dir, 'bwrap')).find(isProgram)
  if (bwrap === undefined) return null
  const bind = (path: string) => ['--ro-bind', path, path]
  const inside = [
    '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    ...[...LIBRARIES, ...(node.startsWith('/nix/') ? ['/nix/store'] : [])].filter(existsSync)
      .flatMap(path => lstatSync(path).isSymbolicLink() ? ['--symlink', readlinkSync(path), path] : bind(path)),
    '--proc', '/proc', '--dev', '/dev', ...bind(node),
    ...reads.flatMap(({ path, real }) => [...bind(real), ...(path === real ? [] : ['--symlink', real, path])]),
    '--chdir', '/', '--remount-ro', '/dev', '--remount-ro', '/', '--',
  ]
  // Older ones can't forbid further namespaces, which only matters to who is already out of V8
  for (const more of [['--unshare-user', '--disable-userns'], []]) {
    const jail = [bwrap, ...more, ...inside]
    if (await works([...jail, node, '-e', '0'])) return jail
  }
  return null
}

function isProgram(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

const works = (command: readonly string[]): Promise<boolean> => new Promise(resolve => {
  const child = spawn(command[0]!, command.slice(1), { env: {}, cwd: '/', stdio: 'ignore', timeout: 10_000, killSignal: 'SIGKILL' })
  child.once('error', () => { resolve(false) })
  child.once('close', code => { resolve(code === 0) })
})

// --- One run -------------------------------------------------------------------------------------

/** Those that run now: they end with this process, however it ends by itself. Who is killed leaves them to their processor time, and to bubblewrap. */
const running = new Set<ChildProcess>()
let watchesExit = false

function start(command: readonly string[], timeoutMs: number): ChildProcess {
  if (!watchesExit) {
    watchesExit = true
    process.on('exit', () => { for (const child of running) child.kill('SIGKILL') })
  }
  // No core dump, which would leave the input on the disk; no file; and an end, also where nobody is left to kill it
  const limits = `ulimit -c 0; ulimit -f 0; ulimit -t ${Math.ceil(timeoutMs / 1000) * 4 + 10}; exec "$@"`
  const [program, ...args] = process.platform === 'win32' ? command : ['/bin/sh', '-c', limits, 'sh', ...command]
  const child = spawn(program!, args, { env: {}, cwd: parse(process.execPath).root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  running.add(child)
  child.once('close', () => { running.delete(child) })
  return child
}

async function runInChild(command: readonly string[], memoryBytes: number, work: RunWork, { maxFuel, known, timeoutMs = TIMEOUT_MS, signal }: SandboxRun): Promise<RunOutcome | RunFailure> {
  signal?.throwIfAborted()
  const limitMs = Math.max(1, Math.min(timeoutMs, 2 ** 31 - 1))
  const job = frameOf({ work, maxFuel, maxMemoryBytes: memoryBytes, known: known !== undefined } satisfies SandboxJob)
  const child = start(command, limitMs), { stdin, stdout, stderr } = child
  if (stdin === null || stdout === null || stderr === null) throw new RunSandboxError('RUN_SANDBOX_FAILED', 'no pipes')
  const end: { stopped: RunFailure | null, last: string } = { stopped: null, last: '' }
  const stop = (detail: string) => { end.stopped ??= { failed: 'too_much', detail }; child.kill('SIGKILL') }
  const ended = new Promise<string>(resolve => {
    child.once('error', error => { resolve(error.message) })
    child.once('close', (code, sign) => { resolve(sign ?? String(code)) })
  })
  // It may end before it has read all
  stdin.on('error', () => undefined)
  stderr.on('data', (part: Buffer) => { end.last = (end.last + part.toString('utf8')).slice(-2000) })
  const abort = () => { child.kill('SIGKILL') }
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => { stop('time') }, limitMs)
  const watch = watchMemory(child, memoryBytes + ENGINE_BYTES, () => { stop('memory') })
  try {
    stdin.write(job)
    let needs = 0
    for await (const message of framesOf(stdout as AsyncIterable<Uint8Array>)) {
      const said = message as Partial<Record<'need' | 'done' | 'fault', unknown>> | null
      if (typeof said?.need === 'string' && HASH.test(said.need) && known !== undefined && ++needs <= MAX_NEEDS) {
        const node = await known(said.need)
        const sent = stdin.write(frameOf({ node: node === null ? null : { links: [...node.links], base64: bytesToBase64(node.bytes) } } satisfies SandboxNode))
        // One that asks and never reads must not fill the memory of this process
        if (!sent) await Promise.race([new Promise(resolve => { stdin.once('drain', resolve) }), ended])
      } else if (said?.done !== undefined) {
        return await checked(said as Extract<FromSandbox, { done: unknown }>)
      } else {
        throw new RunSandboxError('RUN_SANDBOX_FAILED', typeof said?.fault === 'string' ? said.fault.slice(0, 500) : 'it said something else')
      }
    }
    const how = await ended
    // Killed because nobody waits for it: that is no finding about the program
    signal?.throwIfAborted()
    // V8 aborts where its heap is full, and the system kills who uses too much processor time or the last memory
    if (end.stopped === null && /^(?:SIGABRT|134|SIGKILL|137|SIGXCPU|152)$/u.test(how)) stop(`ended by ${how}`)
    if (end.stopped === null) throw new RunSandboxError('RUN_SANDBOX_FAILED', `it ended without an answer (${how}) ${end.last}`)
    return end.stopped
  } catch (error) {
    signal?.throwIfAborted()
    // What was cut off when it was stopped
    if (end.stopped !== null) return end.stopped
    throw error instanceof RunSandboxError ? error : new RunSandboxError('RUN_SANDBOX_FAILED', String(error), { cause: error })
  } finally {
    clearTimeout(timer)
    watch()
    signal?.removeEventListener('abort', abort)
    child.kill('SIGKILL')
  }
}

/** What the child said came of it: a failure that there is, or an outcome whose names fit its content. Else it is no answer. */
async function checked({ done }: Extract<FromSandbox, { done: unknown }>): Promise<RunOutcome | RunFailure> {
  const bad = (what: string) => new RunSandboxError('RUN_SANDBOX_FAILED', `its answer is malformed: ${what}`)
  if (done === null || typeof done !== 'object') throw bad('form')
  if ('failed' in done) {
    if (done.failed !== 'unreadable' && done.failed !== 'incomplete' && done.failed !== 'too_much') throw bad('failure')
    return { failed: done.failed, detail: String(done.detail).slice(0, 500) }
  }
  const { output, outputRoot, nodes } = done, cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  if (output === undefined || !Array.isArray(nodes) || await outputRootOf(cas, output) !== outputRoot) throw bad('output')
  const held: RunOutcome['nodes'][number][] = []
  for (const { hash, links, base64 } of nodes as RunOutcome['nodes']) {
    if (await cas.put(base64ToBytes(base64), [...links], 'public') !== hash) throw bad('node')
    held.push({ hash, links: [...links], base64 })
  }
  return { output, outputRoot, nodes: held }
}

/** Calls `over` once the process and all below it hold more than `most` in memory. Not on Windows, where only the limits of the descriptor and of V8 hold. */
function watchMemory(child: ChildProcess, most: number, over: () => void): () => void {
  const { pid } = child
  if (pid === undefined || process.platform === 'win32') return () => undefined
  let asking = false
  const timer = setInterval(() => {
    if (process.platform === 'linux') {
      if (residentBytes(pid) > most) over()
      return
    }
    if (asking) return
    asking = true
    let text = ''
    const ps = spawn('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] })
    ps.stdout.on('data', (part: Buffer) => { text += part.toString('utf8') })
    ps.once('error', () => { asking = false })
    ps.once('close', () => { asking = false; if (Number(text) * 1024 > most) over() })
  }, WATCH_MS)
  return () => { clearInterval(timer) }
}

function residentBytes(pid: number): number {
  try {
    const own = Number(/^VmRSS:\s+(\d+) kB$/mu.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean).reduce((sum, below) => sum + residentBytes(Number(below)), own)
  } catch {
    // It ended meanwhile
    return 0
  }
}
