#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run nixpkgs tools built against libchronolog-posix as wasi-proc-v3 batch commands with real I/O.
//   node scripts/wasi-posix-packages.mjs <dir>
// <dir> holds <name>.wasm for each built tool (gawk, ed, xz, diff, sqlite3, lua, bc, file, ...), and
// optionally <name>.lib/ with files mounted at /pkg/<name>/lib (file's magic.mgc).
// Each case runs only when its binaries are present and prints one result line per case.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  ContentAddressedStore, MemoryBytesStore, casRef, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.mjs'

const dir = process.argv[2]
if (!dir) throw new Error('usage: wasi-posix-packages.mjs <dir>')

const sh = (script, stdin = '') => ({ argv: ['sh', '-c', script], stdin })
export const cases = [
  { name: 'gawk popen/system', needs: ['gawk'],
    run: { argv: ['gawk', 'BEGIN { print "c" | "sort"; print "a" | "sort"; print "b" | "sort"; close("sort")\n' +
      '  while (("echo x y" | getline line) > 0) print "got", line\n  print "system:", system("exit 3") }'] },
    stdout: 'a\nb\nc\ngot x y\nsystem: 3\n' },
  { name: 'ed script', needs: ['ed'],
    run: sh('printf "a\\nhello\\nworld\\n.\\n1d\\n,p\\nw\\n!echo shell-escape\\nq\\n" | ed -s /tmp/f; cat /tmp/f'),
    stdout: 'world\nshell-escape\nworld\n' },
  { name: 'xz -c | xz -d', needs: ['xz'],
    run: sh('printf "compress me %s\\n" one two three | xz -c | xz -d'),
    stdout: 'compress me one\ncompress me two\ncompress me three\n' },
  { name: 'less (not a terminal: copies)', needs: ['less'],
    run: sh('printf "page one\\npage two\\n" > /tmp/p; less /tmp/p'), stdout: 'page one\npage two\n' },
  { name: 'diff', needs: ['diff'],
    run: sh('printf "a\\nb\\n" > /tmp/x; printf "a\\nc\\n" > /tmp/y; /pkg/diff /tmp/x /tmp/y; echo rc=$?'),
    stdout: '2c2\n< b\n---\n> c\nrc=1\n' },
  { name: 'sqlite .system', needs: ['sqlite3'],
    run: { argv: ['sqlite3', ':memory:'], stdin: "select 6*7;\n.system echo from-system\n.shell exit 4\nselect 'after';\n" },
    stdout: '42\nfrom-system\nafter\n', stderr: 'System command returns 1024\n' },
  { name: 'lua os.execute/io.popen', needs: ['lua'],
    run: { argv: ['lua', '-e', 'print(os.execute("exit 3")) local f = io.popen("echo hi") io.write(f:read("a")) print(f:close())'] },
    stdout: 'nil\texit\t3\nhi\ntrue\texit\t0\n' },
  { name: 'bc', needs: ['bc'], run: { argv: ['bc', '-lq'], stdin: '2^64\nscale=5; 4*a(1)\n' }, stdout: '18446744073709551616\n3.14156\n' },
  { name: 'file', needs: ['file'],
    run: sh('printf "#!/bin/sh\\necho\\n" > /tmp/s; printf "\\037\\213\\010\\000" > /tmp/z; file -m /pkg/file/lib/magic.mgc -b /tmp/s /tmp/z'),
    stdout: 'POSIX shell script, ASCII text executable\ngzip compressed data\n' },
]

const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const packages = { sh: casRef(await cas.put(new Uint8Array(readFileSync(SHELL_WASM_PATH)), [], 'public')) }
for (const c of cases) {
  for (const name of c.needs) {
    const path = join(dir, name + '.wasm')
    const lib = join(dir, name + '.lib')
    if (!existsSync(path) || packages[name]) continue
    packages[name] = existsSync(lib)
      ? (await putWasiToolPackage(cas, { name, wasmBytes: readFileSync(path),
          libFiles: Object.fromEntries(readdirSync(lib).map(f => [f, readFileSync(join(lib, f))])) })).ref
      : casRef(await cas.put(new Uint8Array(readFileSync(path)), [], 'public'))
  }
}
for (const c of cases) {
  if (!c.needs.every(name => packages[name])) { console.log(`SKIP ${c.name}: not built`); continue }
  const program = packages[c.run.argv[0]]
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, packages,
    maxMemoryBytes: 256 << 20, maxFuel: 20_000_000_000, exceptions: /** @type {const} */ ('wasm-eh-v1') }
  const { output } = /** @type {{ output: any }} */ (await executeWasiProcV3({ cas, descriptor, partition: 'public', context: {},
    inputs: { args: c.run.argv, stdin: c.run.stdin ?? '', env: { PATH: '/pkg', HOME: '/tmp' }, cwd: '/tmp' } }))
  const ok = output.rejected === undefined && (c.stdout === undefined ? output.exitCode === 0 : output.stdout === c.stdout) &&
    (c.stderr === undefined || output.stderr === c.stderr)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${c.name}: exit=${output.exitCode ?? output.rejected} stdout=${JSON.stringify(output.stdout)}` +
    (output.stderr ? ` stderr=${JSON.stringify(output.stderr.slice(0, 300))}` : ''))
}

// Terminal programs run as proc-tree processes with a tty; keys are delivered while they wait.
/** @template T @param {T | null} proc @returns {T} */
const present = proc => {
  if (proc === null) throw new Error('PROC_READBACK_MISSING')
  return proc
}
const terminalCases = [
  { name: 'nano edits and saves a file', needs: 'nano', args: ['nano', '/mnt/note.txt'],
    keys: ['hello from nano', '\x0f', '\r', '\x18'], screen: /Wrote 1 line/u, exitCode: 0 },
]
if (terminalCases.some(c => existsSync(join(dir, c.needs + '.wasm')))) {
  const { LogApplicationSession, LogService, createLog, createLogIdentity } = await import('@chronolog/peer-session')
  const { putWasiProcV3Descriptor, putWasmContinuationProgram, seedStandardModules } = await import('@chronolog/peer-session/kernel')
  const { compileWasmContinuation } = await import('@chronolog/peer-session/kernel')
  const { deliverToProc, spawnProc, stepProc } = await import('../packages/wasm-os/src/proc-tree.mjs')
  const { osSettlement } = await import('../packages/wasm-os/src/os-browser.mjs')
  for (const c of terminalCases) {
    const path = join(dir, c.needs + '.wasm')
    if (!existsSync(path)) { console.log(`SKIP ${c.name}: not built`); continue }
    const identity = createLogIdentity()
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
    const genesis = await createLog(host, { creator: identity, creatorAccountId: 'posix-packages', finality: osSettlement(host.info()),
      domains: [{ domain: 'os', isDefaultDomain: true, topics: ['procs'] }] })
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: false } })
    await app.sync()
    const std = await seedStandardModules(app.cas)
    const program = await putWasmContinuationProgram(app.cas,
      await compileWasmContinuation(new Uint8Array(readFileSync(path)), { maxMemoryBytes: 64 << 20, allowWasi: true }), 'public')
    const descriptorRef = await putWasiProcV3Descriptor(app.cas, { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE,
      program, maxMemoryBytes: 64 << 20, maxFuel: 4_000_000_000 })
    await app.session.bindTopic({ domain: 'os', topic: 'procs', module: std['chronolog/proc-tree'], imports: std,
      config: { derive: { descriptors: [descriptorRef] } } })
    await app.sync()
    const halt = /** @type {import('../packages/wasm-os/src/shapes.mjs').ProcHalt} */ ({ mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 4_000_000_000, quantumFuel: 400_000_000 })
    const permissions = /** @type {import('../packages/wasm-os/src/shapes.mjs').ProcPermissions} */ ({ compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' })
    let proc = present(await spawnProc(app, { pid: 'p', descriptorRef, tty: { cols: 80, rows: 24 }, halt, permissions,
      argv: c.args, env: { TERM: 'xterm-256color', HOME: '/mnt' }, cwd: '/mnt' }))
    let screen = proc.stdoutDelta ?? ''
    const settle = async () => {
      while (proc.status === 'yielded') { proc = present(await stepProc(app, { pid: 'p', proc })); screen += proc.stdoutDelta ?? '' }
    }
    await settle()
    for (const data of c.keys) {
      if (proc.status === 'exited') break
      proc = present(await deliverToProc(app, { pid: 'p', kind: 'stdin', data, step: true }))
      screen += proc.stdoutDelta ?? ''
      await settle()
    }
    const ok = proc.status === 'exited' && proc.exitCode === c.exitCode && c.screen.test(screen)
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.name}: status=${proc.status} exit=${proc.exitCode} wait=${proc.waitReason ?? ''}` +
      ` screen head=${JSON.stringify(screen.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\(B/gu, ' ').replace(/ +/gu, ' ').slice(0, 300))} tail=${JSON.stringify(screen.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\(B/gu, ' ').replace(/ +/gu, ' ').slice(-200))}`)
    await app.close()
  }
}
