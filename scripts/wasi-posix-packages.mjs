#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run nixpkgs tools built against libchronolog-posix as wasi-proc-v3 batch commands with real I/O.
//   node scripts/wasi-posix-packages.mjs <dir>
// <dir> holds <name>.wasm for each built tool (gawk, ed, xz, diff, sqlite3, lua, bc, file, ...).
// Each case runs only when its binaries are present and prints one result line per case.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ContentAddressedStore, MemoryBytesStore, casRef, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'

const dir = process.argv[2]
if (!dir) throw new Error('usage: wasi-posix-packages.mjs <dir>')

const sh = (script, stdin = '') => ({ argv: ['sh', '-c', script], stdin })
export const cases = [
  { name: 'gawk popen/system', needs: ['gawk'],
    run: { argv: ['gawk', 'BEGIN { print "c" | "sort"; print "a" | "sort"; print "b" | "sort"; close("sort")\n' +
      '  while (("echo x y" | getline line) > 0) print "got", line\n  print "system:", system("exit 3") }'] },
    stdout: 'a\nb\nc\ngot x y\nsystem: 3\n' },
  { name: 'ed script', needs: ['ed'],
    run: { argv: ['ed', '-s', '/tmp/f'], stdin: 'a\nhello\nworld\n.\n1d\n,p\nw\n!echo shell-escape\nq\n' },
    stdout: 'world\n6\nshell-escape\n!\n' },
  { name: 'xz -c | xz -d', needs: ['xz'],
    run: sh('printf "compress me %s\\n" one two three | xz -c | xz -d') },
  { name: 'diff', needs: ['diff'],
    run: sh('printf "a\\nb\\n" > /tmp/x; printf "a\\nc\\n" > /tmp/y; diff /tmp/x /tmp/y; echo rc=$?'),
    stdout: '2c2\n< b\n---\n> c\nrc=1\n' },
  { name: 'sqlite .system', needs: ['sqlite3'],
    run: { argv: ['sqlite3', ':memory:'], stdin: "select 6*7;\n.system echo from-system\n.shell exit 4\nselect 'after';\n" },
    stdout: '42\nfrom-system\nafter\n', stderr: 'System command returns 1024\n' },
  { name: 'lua os.execute/io.popen', needs: ['lua'],
    run: { argv: ['lua', '-e', 'print(os.execute("exit 3")) local f = io.popen("echo hi") io.write(f:read("a")) print(f:close())'] },
    stdout: 'nil\texit\t3\nhi\ntrue\texit\t0\n' },
  { name: 'bc', needs: ['bc'], run: { argv: ['bc', '-q'], stdin: '2^64\nscale=5; 4*a(1)\n' }, stdout: '18446744073709551616\n3.14156\n' },
  { name: 'file', needs: ['file'], run: sh('printf "#!/bin/sh\\necho\\n" > /tmp/s; file -b /tmp/s') },
]

const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const packages = { sh: casRef(await cas.put(new Uint8Array(readFileSync(SHELL_WASM_PATH)), [], 'public')) }
for (const c of cases) {
  for (const name of c.needs) {
    const path = join(dir, name + '.wasm')
    if (existsSync(path) && !packages[name]) packages[name] = casRef(await cas.put(new Uint8Array(readFileSync(path)), [], 'public'))
  }
}
for (const c of cases) {
  if (!c.needs.every(name => packages[name])) { console.log(`SKIP ${c.name}: not built`); continue }
  const program = packages[c.run.argv[0]]
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, packages,
    maxMemoryBytes: 256 << 20, maxFuel: 20_000_000_000, exceptions: 'wasm-eh-v1' }
  const { output } = await executeWasiProcV3({ cas, descriptor, partition: 'public', context: {},
    inputs: { args: c.run.argv, stdin: c.run.stdin ?? '', env: { PATH: '/pkg', HOME: '/tmp' }, cwd: '/tmp' } })
  const ok = output.rejected === undefined && (c.stdout === undefined ? output.exitCode === 0 : output.stdout === c.stdout) &&
    (c.stderr === undefined || output.stderr === c.stderr)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${c.name}: exit=${output.exitCode ?? output.rejected} stdout=${JSON.stringify(output.stdout)}` +
    (output.stderr ? ` stderr=${JSON.stringify(output.stderr.slice(0, 300))}` : ''))
}
