// SPDX-License-Identifier: MIT
// libchronolog-posix (packages/wasi-posix): C programs using pipes, posix_spawn, wait, popen,
// system, exec, signals and termios, run by wasi-proc-v3 batch processes and proc-tree terminals.
// The programs come from `nix build .#wasi-posix-tests` (packages/wasi-posix/artifacts).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import {
  ContentAddressedStore, MemoryBytesStore, casRef, executeWasiProcV3, putWasiProcV3Descriptor, putWasmContinuationProgram,
  seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import * as kernel from '@chronolog/peer-session/kernel'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { deliverToProc, resizeProc, signalProc, spawnProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.ts'
import type { OsApp, ProcHalt, ProcPermissions, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'

const artifacts = new URL('../packages/wasi-posix/artifacts/', import.meta.url)
const artifact = (name: string) => new Uint8Array(readFileSync(new URL(name, artifacts)))
const posixTest = artifact('posix-test.wasm')
const ttyTest = artifact('tty-test.wasm')
const cursesDemo = artifact('curses-demo.wasm')

async function batch() {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef(await cas.put(posixTest, [], 'public'))
  const sh = casRef(await cas.put(new Uint8Array(readFileSync(SHELL_WASM_PATH)), [], 'public'))
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program,
    packages: { child: program, sh }, maxMemoryBytes: 64 << 20, maxFuel: 2_000_000_000 }
  return async (name: string, { shell = true, processes = false } = {}) => {
    const result = await executeWasiProcV3({ cas, descriptor: { ...descriptor, ...(shell ? {} : { packages: { child: program } }), ...(processes ? { processes: 'posix-processes-v1' } : {}) },
      partition: 'public', context: {}, inputs: { args: ['posix-test', name], env: { PATH: '/pkg', PWD: '/tmp' } } })
    const output = (result.output as import('./helpers.ts').WasiRunOutput)
    assert.equal(output.rejected, undefined, `${name} ran`)
    return output
  }
}

const expected = {
  modes: '644 644 644 444 555\n',
  pipe: "fifo=1 nonblock=0 read 'round trip' then 0\n",
  dup2: 'pipe had 14 bytes: captured line\nF_DUPFD -> 10, dup3 same fd -> -1 errno=EINVAL\n',
  spawn: [
    'exit: WIFEXITED=1 WEXITSTATUS=7', 'upper: HELLO CHILD', 'parent pid=1 ppid=0', 'child pid=4 ppid=1',
    'POSIX_TEST=passed', 'POSIX_TEST=(unset)', 'cwd=/tmp', 'fd 6 open', 'fd 7 closed', '',
  ].join('\n'),
  big: 'last line 19999\nlines=20000 status=0\n',
  popen: 'popen r: from-shell\npclose r: WEXITSTATUS=3\nWRITTEN THROUGH POPEN\npclose w: WEXITSTATUS=0\n',
  waits: '300000\nput=300000 status=0\nempty: -1 EAGAIN\n',
  system: 'via system\nsystem: WIFEXITED=1 WEXITSTATUS=5\nsystem(NULL)=1\n',
  // pipe2(O_CLOEXEC) ends stay out of a child; closing a descriptor the child lacks succeeds.
  cloexec: 'FD_CLOEXEC: 1 1, 0 0\nfd 5 closed\nfd 7 open\nfd 7 open\ncloses: rc=0 exit=0\n',
  signals: 'handler saw 10\nblocked: got=0 pending=1\nunblocked: got=10\nwrite to closed pipe: -1 EPIPE, SIGPIPE handler=13\n',
  // An addopen after an adddup2 onto the slot the parent's open lands on; a close-on-exec slot 0;
  // popen and pclose whose pipe end already sits on the standard slot; tmpnam names whole within
  // L_tmpnam; a full child table refuses with EAGAIN and loses no child.
  regress: new RegExp('^' + [
    'FROM FILE', 'fd \\d+ open', 'fd 0 closed', 'popen with stdout closed: through slot one status=0',
    'VIA THE STDIN SLOT', 'pclose with stdin closed: 0', 'tmpnam: /tmp/t1\\.0 /tmp/t1\\.1 \\(L_tmpnam=20\\)', '',
  ].join('\n') + '$', 'u'),
  children: 'children: 128 spawned, then EAGAIN; reaped 128\n',
  script: './script: an argument\nexit 6\n',
  // What Linux prints: a name without a slash is looked for in PATH's directories, in their order
  found: '/tmp/two/say: after the commands\ninstead of sh: -c exit 1\nsh itself\nby a link\nclosed: Permission denied\nnowhere: No such file or directory\n' +
    'two/say: No such file or directory\n: No such file or directory\nin the working directory\n/tmp/two/say: exec\n',
  // Paths go through descriptor 3, which a program may have closed or given to a file
  root: "open works, wrote 3, fopen reads 'new', opendir works\n".repeat(3),
  // The one account, from USER and HOME; file calls the runtime cannot honour fail and say so.
  account: 'before: none\nann uid=1001 home=/home/ann\ngroup ann, bob unknown\nhome owned by 1001:1000\nsetuid(self)=0 setuid(0)=-1 EPERM\n',
  files: 'chown: self=0 other=-1 EPERM\nlock: 0, holder=none\nseek: stdin ESPIPE, pipe ESPIPE, closed EBADF\nrusage: self=0 maxrss=384 nivcsw=0 child=0,1,3 maxrss=0 nivcsw=0\nmkdtemp ok\nempty name: ENOENT\n',
  input: '2 3 4 left\nno\n2 3 4 left\n2\n3 4 left\n2\n3 4 left\n3\n4 left\ngot one\ntwo is left\n',
  directories: "before main: /tmp\nback: '', openat: /a/b, opendir: /c, copy: /a\nchdir: /c, through a link: /a/b, to nothing: -1 ENOENT\nfile: -1 ENOTDIR, closed: -1 EBADF, still in /a/b\n" +
    "real: 'link/b/../../c/./far/file': /a/b/file, 'c//far/': /a/b, 'c/far/file/': ENOTDIR, 'c/far/file/.': ENOTDIR, 'c/far/file/..': ENOTDIR, " +
    "'nothing': ENOENT, 'a/nothing/..': ENOENT, 'loop': ELOOP, '': ENOENT, '../../..//.': /\n",
  // As Linux has it: a directory keeps its processes when it is renamed; a new program has the umask, the blocked and the ignored signals
  inherits: [
    'renamed: /new, made 640',
    '/tmp/state/new, umask 027, USR1 blocked, USR2 ignored, HUP default, 40 closed, 41 open',
    '/tmp/state/new, umask 027, USR1 open, USR2 default, HUP default, 40 closed, 41 open',
    'ppoll lets it through: -1 EINTR got=10',
    '/tmp/state/new, umask 027, USR1 blocked and waits, USR2 ignored, HUP default, 40 closed, 41 open', '',
  ].join('\n'),
  zone: '2025-06-15 15:06:40 = 2025-06-15 17:06:40 CEST +0200, back 1 1\n2025-10-26 00:59:59 = 2025-10-26 02:59:59 CEST +0200, back 1 1\n' +
    '2025-10-26 01:00:00 = 2025-10-26 02:00:00 CET +0100, back 1 1\n',
  control: "type 1 of 4\ntype 77 of 3\ndata 42 ab\nsent 3, received 3 'hi', with it nothing\n",
  semaphore: 'init 0, wait 0, trywait -1 EAGAIN, timedwait -1 ETIMEDOUT\nposted by a handler: 0, left 0\npost 0, then 1, destroy 0\n',
  suspend: 'blocked: got=0\nsigsuspend: -1 EINTR got=10\nsigwait: 0 signal 10, handler ran 0\nnothing to wait for: -1 EDEADLK\nposix-test: cannot open it: No such file or directory\n',
}
/** What needs neither links nor signals nor a umask, which a run without processes does not have. */
const PLAIN = new Set(['pipe', 'dup2', 'spawn', 'big', 'popen', 'waits', 'system', 'cloexec', 'children', 'files', 'input', 'root', 'account', 'zone', 'control'])
const exits: Record<string, number> = { signals: 128 + 15, suspend: 4 }

test('pipes, dup2, posix_spawn with file actions, popen, system and signals give exact results', async () => {
  const run = await batch()
  for (const [name, stdout] of Object.entries(expected)) {
    const output = await run(name, { processes: !PLAIN.has(name) })
    if (stdout instanceof RegExp) assert.match(present(output.stdout, `${name} has no stdout`), stdout, name)
    else assert.equal(output.stdout, stdout, name)
    assert.equal(output.exitCode, exits[name] ?? 0, `${name} exit status`)
  }
  // exec replaces the program: the caller's later output never appears, the exit status is the child's.
  assert.deepEqual((await run('exec')).stdout, 'before exec\n')
  assert.equal((await run('exec')).exitCode, 9)
  const [before, after] = present((await run('exec-pid', { processes: true })).stdout).trim().split('\n')
  assert.equal(after, before, 'the new program has the PID of the old one')
  const [held, free] = ['asked=held flock-sh=-1 read=-1 write=-1', 'asked=free flock-sh=0 read=0 write=0']
  assert.equal((await run('locks', { processes: true })).stdout,
    [held, held, 'asked=held flock-sh=0 read=0 write=-1', free, free, held, 'waited: 0', ''].join('\n'))
  // A shared map and its file are the same to every program and every call. The three letters are bytes 0, 5000 and 9000 of it.
  assert.equal((await run('map', { processes: true })).stdout, [
    'aligned 0, private at 4096: a, past the end: 0', 'written: abc', 'msync: abc', 'child sees d b', 'child sees e b', 'children: fbc', 'in the map: f', 'munmap: fec',
    'grown: fe 0', 'last byte: f, 70000 bytes', held, 'writing through a descriptor that reads: Permission denied', 'a pipe: No such device',
    'no length: Invalid argument', 'half a page in: Invalid argument', 'at an address: Not supported', 'mprotect: -1 Permission denied',
    'shared with a child: 42', 'by name: n File exists', 'twice: xxyn 0 xy', 'to run: 1 0', 'shm_unlink: 0 -1 No such file or directory', 'shm_open: -1 Invalid argument',
    'memfd: 3 3 1 -1 Invalid argument', '',
  ].join('\n'))
  // SIGTERM and SIGKILL end a child that waits; one with a handler runs it, and ignores what it ignores.
  assert.equal((await run('kill', { processes: true })).stdout, [
    'upper: alive=0 signal=15 exit=-1, then ESRCH', 'upper: alive=0 signal=9 exit=-1, then ESRCH',
    'wait-for-signal: alive=0 signal=0 exit=15, then ESRCH', 'wait-for-signal: alive=0 signal=9 exit=-1, then ESRCH',
    'sleep: alive=0 signal=0 exit=4, then ESRCH', '',
  ].join('\n'))
})

test('modes and times are kept by a runtime that has them, and refused before the start by one that has not', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef(await cas.put(artifact('modes-test.wasm'), [], 'public'))
  const run = async (profile: object) => {
    const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxMemoryBytes: 64 << 20, maxFuel: 2_000_000_000, ...profile }
    const { output } = await executeWasiProcV3({ cas, descriptor, partition: 'public', context: {}, inputs: { args: ['modes-test'] } })
    return (output as import('./helpers.ts').WasiRunOutput)
  }
  if (!('WASI_PROC_V3_PROCESSES_V1' in kernel)) {
    assert.equal((await run({})).rejected, 'wasi:module_rejected')
    return
  }
  const output = await run({ processes: kernel.WASI_PROC_V3_PROCESSES_V1 })
  assert.equal(output.stdout, [
    'created 600, chmod 0 -> 755, setuid bit -1 ENOSYS', 'open 0777 under umask 027: 750, close-on-exec 1',
    'read-only file: 440, wrote 3', 'mtime: 0 -> 1000', '',
  ].join('\n'))
})

test('bad descriptors, non-children, missing programs and non-terminals are rejected', async () => {
  const run = await batch()
  const output = await run('rejected', { processes: true })
  assert.equal(output.stdout, [
    'read(99): -1 EBADF', 'dup2(99, 5): -1 EBADF', 'dup(99): -1 EBADF', 'pipe2(bad flags): -1 EINVAL',
    'waitpid(4242): -1 ECHILD', 'wait() no children: -1 ECHILD', 'spawn missing: ENOENT', 'spawn outside /pkg: ENOENT',
    'spawn a file that is no program: EACCES', 'spawn text file: ENOEXEC', 'spawn text file after chdir: ENOEXEC',
    'spawn chdir missing: ENOENT', 'spawn chdir file: ENOTDIR', 'addchdir NULL: EINVAL',
    'waitpid reaped twice: -1 ECHILD', 'system missing shell-free: 127', 'execvp missing: -1 ENOENT',
    'tcgetattr(pipe): -1 ENOTTY', 'isatty(pipe)=0', 'kill(4242): -1 ESRCH', 'sigaction(SIGKILL): -1 EINVAL', '',
  ].join('\n'))
  assert.equal(output.stderr, 'sh: no-such-command: command not found\n')
  // Without the shell package, system and popen report status 127 like a shell that cannot run.
  const noShell = await run('system', { shell: false })
  assert.equal(noShell.stdout, 'system: WIFEXITED=1 WEXITSTATUS=127\nsystem(NULL)=1\n')
})

async function terminalLog(t: test.TestContext) {
  const alice = createLogIdentity()
  const store = new MemoryBytesStore()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice, creatorAccountId: 'alice-posix',
  })
  const open = async () => {
    const app = await LogApplicationSession.open({
      genesis, identity: alice, host, store, syncIntervalMs: 0, derive: { policy: { mode: 'execute' } },
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open()
  const std = await seedStandardModules(app.cas)
  const descriptors: Record<string, string> = {}
  for (const [name, bytes] of Object.entries({ tty: ttyTest, curses: cursesDemo })) {
    const program = await putWasmContinuationProgram(app.cas,
      await compileWasmContinuation(bytes, { maxMemoryBytes: 16 << 20, allowWasi: true }), 'public')
    descriptors[name] = await putWasiProcV3Descriptor(app.cas, {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxMemoryBytes: 16 << 20, maxFuel: 400_000_000,
    })
  }
  const bound = await app.session.bindTopic({
    topic: 'procs', module: present(std['chronolog/proc-tree']), imports: std,
    config: { derive: { descriptors: Object.values(descriptors) } },
  })
  assert.equal(bound.ok, true)
  await app.sync()
  return { app, descriptors, open }
}

const halt = (quantumFuel: number): ProcHalt => ({ mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 400_000_000, quantumFuel })
const permissions: ProcPermissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }

/** Run the tty-test session; every step continues until the process waits for input or exits. */
async function ttySession(app: OsApp, descriptorRef: string, pid: string, quantumFuel: number) {
  let proc = present(await spawnProc(app, { pid, descriptorRef, tty: { cols: 80, rows: 24 }, halt: halt(quantumFuel), permissions })) as ProcRecord
  const settle = async () => {
    while (proc.status === 'yielded') proc = present(await stepProc(app, { pid, proc })) as ProcRecord
    return proc
  }
  const seen = [{ status: present((await settle())).status, wait: proc.waitReason, tty: proc.tty }]
  for (const [kind, data] of [['stdin', 'ab\x7fc\r'], ['stdin', '\x03'], ['stdin', 'x'], ['resize'], ['stdin', '\x03'],
    ['stdin', 'q'], ['stdin', 'bye\r']] as const) {
    if (kind === 'resize') proc = present(await resizeProc(app, { pid, cols: 100, rows: 30, step: true })) as ProcRecord
    else proc = present(await deliverToProc(app, { pid, kind, data, step: true })) as ProcRecord
    seen.push({ status: present((await settle())).status, wait: proc.waitReason, tty: proc.tty })
  }
  return { proc, seen }
}

const ttyTranscript = [
  'isatty: 1 1 1', 'ttyname: /dev/tty', 'cooked: ICANON=1 ECHO=1 ISIG=1', 'size: 80x24',
  'ab\b \bc', 'line: [ac]', '^Cafter ^C: n=-1 errno=EINTR intr=1', 'raw: ICANON=0 ECHO=0 OPOST=0',
  'key 0: n=1 byte=0x78 winch=0', 'key 1: n=1 byte=0x03 winch=1', 'resized: 100x30\n\rkey 2: n=1 byte=0x71 winch=1',
  'resized: 100x30\n\rrestored: ICANON=1', 'bye', 'line: [bye]', '',
].join('\r\n')

test('termios modes change what the terminal delivers; size, SIGWINCH and SIGINT reach the program', { timeout: 300_000 }, async t => {
  const { app, descriptors, open } = await terminalLog(t)
  const retained = await ttySession(app, present(descriptors.tty), 'tty-retained', 50_000_000)
  assert.ok(retained.proc)
  assert.equal(retained.proc.status, 'exited')
  assert.equal(retained.proc.exitCode, 0)
  assert.equal(retained.proc.stdout, ttyTranscript)
  // The terminal publishes the mode the program set: cooked with echo, raw for the key reads, cooked again.
  assert.deepEqual(retained.seen.map(s => s.tty && { raw: s.tty.raw ?? false, echo: s.tty.echo ?? false }).slice(0, 4), [
    { raw: false, echo: true }, { raw: false, echo: true }, { raw: true, echo: false }, { raw: true, echo: false },
  ])
  // Restored: quanta so small that every few thousand instructions resume from a checkpoint.
  const restored = await ttySession(app, present(descriptors.tty), 'tty-restored', Math.max(1000, Math.floor(Number(retained.proc.fuelUsed) / 40)))
  assert.ok(restored.proc)
  assert.equal(restored.proc.stdout, retained.proc.stdout)
  assert.equal(restored.proc.exitCode, retained.proc.exitCode)
  assert.equal(restored.proc.fuelUsed, retained.proc.fuelUsed, 'same work across checkpoint restores')
  assert.ok(restored.proc.step > retained.proc.step * 4, `${restored.proc.step} restored quanta vs ${retained.proc.step}`)
  // A reopened replica reaches the same final process records.
  const reopened = await open()
  for (const pid of ['tty-retained', 'tty-restored']) {
    const again = await reopened.query('procs', { query: 'get', arguments: { pid } })
    assert.equal(again.stdout, ttyTranscript, pid)
    assert.equal(again.exitCode, 0, pid)
  }
})

test('SIGTERM from proc-tree ends a program waiting in cooked mode with status 143', { timeout: 300_000 }, async t => {
  const { app, descriptors } = await terminalLog(t)
  let proc = present(await spawnProc(app, { pid: 'term', descriptorRef: descriptors.tty, tty: { cols: 80, rows: 24 }, halt: halt(50_000_000), permissions }))
  assert.equal(proc.waitReason, 'stdin')
  proc = present(await signalProc(app, { pid: 'term', signal: 'SIGTERM', step: true }))
  assert.equal(proc.status, 'exited')
  assert.equal(proc.exitCode, 143)
})

test('an ncurses program renders, decodes keys and redraws on resize in the proc-tree terminal', { timeout: 300_000 }, async t => {
  const { app, descriptors } = await terminalLog(t)
  const pid = 'curses'
  let proc = present(await spawnProc(app, { pid, descriptorRef: descriptors.curses, tty: { cols: 80, rows: 24, raw: true }, halt: halt(50_000_000), permissions }))
  assert.equal(proc.waitReason, 'stdin')
  assert.match(proc.stdout, /\x1b\[\?1049h/u, 'alternate screen')
  assert.match(proc.stdout, /chronolog curses/u)
  assert.match(proc.stdout, /size 80x24/u)
  proc = present(await deliverToProc(app, { pid, kind: 'stdin', data: 'a', step: true }))
  assert.equal(proc.stdoutDelta, '\x1b[4;3Hkey a (1)\x1b[23;10H')
  proc = present(await deliverToProc(app, { pid, kind: 'stdin', data: '\x1bOA', step: true }))
  assert.equal(proc.stdoutDelta, '\x1b[4;7HKEY_UP (2)\x1b[23;10H')
  proc = present(await resizeProc(app, { pid, cols: 60, rows: 12, step: true }))
  assert.match(proc.stdoutDelta, /size 60x12/u)
  assert.match(proc.stdoutDelta, /KEY_RESIZE \(3\)/u)
  proc = present(await deliverToProc(app, { pid, kind: 'stdin', data: 'q', step: true }))
  assert.equal(proc.status, 'exited')
  assert.match(proc.stdoutDelta, /\x1b\[\?1049l/u, 'leaves the alternate screen')
  assert.match(proc.stdoutDelta, /curses done after 3 keys\n$/u, "endwin restores the raw mode it was spawned in")
})
