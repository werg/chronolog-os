#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run nixpkgs tools built against libchronolog-posix as wasi-proc-v3 batch commands with real I/O.
//   node scripts/wasi-posix-packages.mjs <converted output>...
// Each argument is what `nix build .#autoport.wasi-posix.<attr>` made (bin/, share/, autoport.json).
// Prints one line per case. A case whose tools are not among them is a SKIP, which checks nothing; a
// FAIL makes the exit status 1.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  ContentAddressedStore, MemoryBytesStore, casRef, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.mjs'

const outputs = process.argv.slice(2)
if (!outputs.length) throw new Error('usage: wasi-posix-packages.mjs <converted output>...')

const sh = (script, stdin = '') => ({ argv: ['sh', '-c', script], stdin })
// The shell has builtins named like many of these tools, so the scripts name `/bin/<tool>`.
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
    run: sh('printf "a\\nb\\n" > /tmp/x; printf "a\\nc\\n" > /tmp/y; /bin/diff /tmp/x /tmp/y; echo rc=$?'),
    stdout: '2c2\n< b\n---\n> c\nrc=1\n' },
  { name: 'sqlite .system', needs: ['sqlite3'],
    run: { argv: ['sqlite3', ':memory:'], stdin: "select 6*7;\n.system echo from-system\n.shell exit 4\nselect 'after';\n" },
    stdout: '42\nfrom-system\nafter\n', stderr: 'System command returns 1024\n' },
  { name: 'lua os.execute/io.popen', needs: ['lua'],
    run: { argv: ['lua', '-e', 'print(os.execute("exit 3")) local f = io.popen("echo hi") io.write(f:read("a")) print(f:close())'] },
    stdout: 'nil\texit\t3\nhi\ntrue\texit\t0\n' },
  { name: 'bc', needs: ['bc'], run: { argv: ['bc', '-lq'], stdin: '2^64\nscale=5; 4*a(1)\n' }, stdout: '18446744073709551616\n3.14156\n' },
  { name: 'file', needs: ['file'],
    run: sh('printf "#!/bin/sh\\necho\\n" > /tmp/s; printf "\\037\\213\\010\\000" > /tmp/z; file -b /tmp/s /tmp/z'),
    stdout: 'POSIX shell script, ASCII text executable\ngzip compressed data\n' },
  { name: 'make builds a two-rule Makefile, and only what changed', needs: ['make'],
    run: sh(`printf 'out: part\\n\\t@echo link; cat part > out\\npart: src\\n\\t@echo compile; cat src > part\\n' > Makefile
echo one > src; make; make; echo two > src; make; cat out`),
    stdout: "compile\nlink\nmake: 'out' is up to date.\ncompile\nlink\ntwo\n" },
  { name: 'make stops at a failing recipe', needs: ['make'],
    run: sh("printf 'all: bad\\n\\t@echo not reached\\nbad:\\n\\t@exit 3\\n' > Makefile; /bin/make 2>/dev/null; echo rc=$?"), stdout: 'rc=2\n' },
  { name: 'bmake expands BSD modifiers and builds in order', needs: ['bmake', 'echo'],
    run: sh(`printf 'SRCS=a.c b.c\\nall: \${SRCS:.c=.o}\\n\\t@echo linked \${.ALLSRC}\\n.for f in a b\\n\${f}.o:\\n\\t@echo cc \${f}.c\\n.endfor\\n' > Makefile; /bin/bmake -r`),
    stdout: 'cc a.c\ncc b.c\nlinked a.o b.o\n' },
  { name: 'gunzip and zcat', needs: ['gunzip', 'zcat', 'gzip'],
    run: sh("echo squeeze > f; /bin/gzip f; /bin/zcat f.gz; /bin/gunzip f.gz; cat f; test -e f.gz || echo gone"), stdout: 'squeeze\nsqueeze\ngone\n' },
  { name: 'fd finds by name and extension and honours .ignore', needs: ['fd'],
    run: sh("mkdir -p d/e; echo x > d/e/a.txt; echo y > d/b.c; echo '*.c' > d/.ignore; /bin/fd . d; /bin/fd -e txt -E a.txt; /bin/fd -I b"), stdout: 'd/e/\nd/e/a.txt\nd/b.c\n' },
  { name: 'tar round-trips a tree', needs: ['tar'],
    run: sh(`mkdir -p a/b; echo one > a/f; echo two > a/b/g; printf '#!/bin/sh\\n' > a/run; cp a/run a/plain
/bin/tar --mode=a+x -cf t.tar a/run; mkdir out; /bin/tar -C out -xf t.tar; /bin/tar -C out -cf again.tar a/run; /bin/tar -tvf again.tar > list; read mode rest < list; echo $mode
/bin/tar -cf t.tar a; /bin/tar -tf t.tar | sort; rm -r out; mkdir out; /bin/tar -C out -xf t.tar; cat out/a/f out/a/b/g`),
    stdout: '-rwxr-xr-x\na/\na/b/\na/b/g\na/f\na/plain\na/run\none\ntwo\n' },
  { name: 'gzip round trip, and a corrupt file is refused', needs: ['gzip'],
    run: sh("echo squeeze > f; /bin/gzip f; test -e f || echo replaced; /bin/gzip -dc f.gz; echo junk > g.gz; /bin/gzip -t g.gz 2>/dev/null; echo rc=$?"),
    stdout: 'replaced\nsqueeze\nrc=1\n' },
  { name: 'patch applies a diff and refuses one that does not match', needs: ['patch'],
    run: sh(`printf 'a\\nb\\nc\\n' > f; printf '%s\\n' '--- f' '+++ f' '@@ -1,3 +1,3 @@' ' a' '-b' '+B' ' c' > p
/bin/patch < p; cat f; /bin/patch -N --dry-run < p > /dev/null; echo rc=$?`), stdout: 'patching file f\na\nB\nc\nrc=1\n' },
  { name: 'find walks, tests and runs commands', needs: ['find'],
    run: sh("mkdir -p d/e; echo x > d/a.c; echo y > d/e/b.c; echo z > d/n.h; /bin/find d -name '*.c' | sort; /bin/find d -name '*.h' -exec sh -c 'echo ran on $0' {} ';'; /bin/find d -name '*.c' -delete; /bin/find d -type f"),
    stdout: 'd/a.c\nd/e/b.c\nran on d/n.h\nd/n.h\n' },
  { name: 'xargs batches arguments', needs: ['xargs'], run: { argv: ['xargs', '-n', '2', 'sh', '-c', 'echo $0 $1'], stdin: 'a b c' }, stdout: 'a b\nc \n' },
  { name: 'tar compresses through gzip', needs: ['tar', 'gzip'],
    run: sh("mkdir d; echo inside > d/f; /bin/tar czf d.tgz d; rm -r d; /bin/gzip -t d.tgz && echo gzipped; /bin/tar xzf d.tgz; cat d/f"),
    stdout: 'gzipped\ninside\n' },
  { name: 'bash runs arrays, a pipeline into a loop and a subshell', needs: ['bash'],
    run: { argv: ['bash', '-c', 'a=(x y z); echo ${#a[@]} ${a[1]^^}; printf "1\\n2\\n" | while read n; do echo "n=$n"; done; (exit 4); echo rc=$?; echo $(echo sub)'] },
    stdout: '3 Y\nn=1\nn=2\nrc=4\nsub\n' },
  { name: 'dash runs a script with a here-document and a trap', needs: ['dash'],
    run: { argv: ['dash', '-c', 'trap "echo bye" EXIT; f() { while read l; do echo "[$l]"; done; }; f <<E\none\nE\necho a | f; (exit 2); echo $?'] },
    stdout: '[one]\n[a]\n2\nbye\n' },
  { name: 'ripgrep searches a tree by type', needs: ['rg'],
    run: sh("mkdir -p a/b; echo 'hello one' > a/x.txt; echo '// hello two' > a/b/y.rs; /bin/rg --sort path -n hello a; /bin/rg -t rust -l hello a; /bin/rg absent a; echo rc=$?; echo 'from hello' | /bin/rg -o 'h\\w+' -"),
    stdout: 'a/b/y.rs:1:// hello two\na/x.txt:1:hello one\na/b/y.rs\nrc=1\nhello\n' },
  { name: 'tokei counts code and comments', needs: ['tokei'],
    run: sh("mkdir a; printf '// note\\nfn main() {}\\n' > a/y.rs; /bin/tokei -o json a | grep -oE '\"(code|comments)\":[0-9]+' | sort -u"), stdout: '"code":1\n"comments":1\n' },
  { name: 'grep with context and exit status', needs: ['grep'],
    run: sh("printf 'one\\ntwo\\nthree\\n' > f; /bin/grep -n -A1 'tw[o]' f; /bin/grep -c zero f; echo rc=$?; /bin/grep -oE '(o|e)+$' f; cat f | /bin/grep -v e"),
    stdout: '2:two\n3-three\n0\nrc=1\ne\no\nee\ntwo\n' },
  { name: 'sed edits in place', needs: ['sed'],
    run: sh("printf 'a=1\\nb=2\\n' > f; /bin/sed -i -E 's/([a-z])=(.)/\\2=\\1/; $a end' f; cat f"), stdout: '1=a\n2=b\nend\n' },
  { name: 'm4 expands macros and runs commands', needs: ['m4'],
    run: { argv: ['m4'], stdin: "define(`twice', `$1$1')twice(ab) eval(6*7) esyscmd(`echo shell')" }, stdout: 'abab 42 shell\n' },
  { name: 'flex writes a scanner through its m4 child', needs: ['flex', 'm4'],
    run: sh("printf '%%%%\\n[0-9]+ return 1;\\n%%%%\\n' > s.l; /bin/flex -o s.c s.l; echo rc=$?; grep -q 'int yylex' s.c && echo scanner"),
    stdout: 'rc=0\nscanner\n' },
  { name: 'bison writes a parser and reports a conflict', needs: ['bison', 'm4'],
    run: sh("printf '%%token N\\n%%%%\\ne: e e | N;\\n' > g.y; /bin/bison -d g.y 2> err; echo rc=$?; test -s g.tab.c && test -s g.tab.h && echo parser; grep -o '1 shift/reduce conflict' err"),
    stdout: 'rc=0\nparser\n1 shift/reduce conflict\n' },
  { name: 'pkgconf resolves a dependency', needs: ['pkgconf'],
    run: sh(`mkdir pc; printf 'Name: a\\nDescription: a\\nVersion: 1.2\\nRequires: b\\nLibs: -la\\n' > pc/a.pc
printf 'Name: b\\nDescription: b\\nVersion: 3\\nLibs: -lb\\n' > pc/b.pc; export PKG_CONFIG_PATH=/tmp/pc
/bin/pkgconf --libs a; /bin/pkgconf --modversion a; /bin/pkgconf --exists 'a > 2' ; echo rc=$?`), stdout: '-la -lb\n1.2\nrc=1\n' },
  { name: 'ninja builds, then has nothing to do', needs: ['ninja'],
    run: sh("printf 'rule c\\n  command = cat $in > $out\\nbuild out: c part\\nbuild part: c src\\n' > build.ninja; echo hi > src; /bin/ninja --quiet; cat out; ninja"),
    stdout: 'hi\nninja: no work to do.\n' },
  { name: 'zip and unzip round-trip a tree', needs: ['zip', 'unzip'],
    run: sh("mkdir -p t/u; echo one > t/a; echo two > t/u/b; /bin/zip -qr z.zip t; rm -r t; /bin/unzip -q z.zip; cat t/a t/u/b; /bin/unzip -tq z.zip"),
    stdout: 'one\ntwo\nNo errors detected in compressed data of z.zip.\n' },
  { name: 'install sets a mode, cp -p keeps the time', needs: ['install', 'cp', 'stat', 'touch'],
    run: sh("echo x > f; /bin/install -m 755 f g; /bin/stat -c %a g; /bin/touch -d @1000 f; /bin/cp -p f h; /bin/stat -c %Y h"), stdout: '755\n1000\n' },
  { name: 'coreutils sort, uniq, tr and sha256sum', needs: ['sort', 'uniq', 'tr', 'sha256sum'],
    run: sh("printf 'b\\na\\nb\\n' | /bin/sort | /bin/uniq -c | /bin/tr -s ' '; printf abc | /bin/sha256sum"),
    stdout: ' 1 a\n 2 b\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n' },
]

const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const packages = { sh: casRef(await cas.put(new Uint8Array(readFileSync(SHELL_WASM_PATH)), [], 'public')) }
/** Every file under `dir`, by its path from `base`. */
function filesUnder(/** @type {string} */ dir, base = dir) {
  /** @type {Record<string, Uint8Array>} */
  const files = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) Object.assign(files, filesUnder(path, base))
    else files[relative(base, path)] = new Uint8Array(readFileSync(path))
  }
  return files
}
/** @type {Map<string, string>} the module file of each command */
const programs = new Map()
for (const output of outputs) {
  /** @type {import('../packages/nix-autoport/postprocess.mjs').OutputManifest} */
  const manifest = JSON.parse(readFileSync(join(output, 'autoport.json'), 'utf8'))
  for (const binary of manifest.binaries) {
    const path = join(output, 'bin', binary.aliasOf ?? binary.name)
    programs.set(binary.name, path)
    const share = join(output, 'share')
    packages[binary.name] = (await putWasiToolPackage(cas, { name: binary.name, wasmBytes: new Uint8Array(readFileSync(path)),
      // Programs look for the package's data under its primary command.
      libFiles: binary.name === manifest.primary && existsSync(share) ? filesUnder(share, output) : {} })).ref
  }
}
for (const c of cases) {
  if (!c.needs.every(name => packages[name])) { console.log(`SKIP ${c.name}: not built`); continue }
  const program = packages[c.run.argv[0]]
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, packages,
    maxMemoryBytes: 256 << 20, maxFuel: 20_000_000_000, exceptions: /** @type {const} */ ('wasm-eh-v1'),
    processes: /** @type {const} */ ('posix-processes-v1') }
  const { output } = /** @type {{ output: any }} */ (await executeWasiProcV3({ cas, descriptor, partition: 'public', context: {},
    inputs: { args: c.run.argv, stdin: c.run.stdin ?? '', env: { PATH: '/bin', HOME: '/tmp' }, cwd: '/tmp' } }))
  const ok = output.rejected === undefined && (c.stdout === undefined ? output.exitCode === 0 : output.stdout === c.stdout) &&
    (c.stderr === undefined || output.stderr === c.stderr)
  if (!ok) process.exitCode = 1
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
if (terminalCases.some(c => programs.has(c.needs))) {
  const { LogApplicationSession, LogService, createLog, createLogIdentity } = await import('@chronolog/peer-session')
  const { putWasiProcV3Descriptor, putWasmContinuationProgram, seedStandardModules } = await import('@chronolog/peer-session/kernel')
  const { compileWasmContinuation } = await import('@chronolog/peer-session/kernel')
  const { deliverToProc, spawnProc, stepProc } = await import('../packages/wasm-os/src/proc-tree.mjs')
  const { osSettlement } = await import('../packages/wasm-os/src/os-browser.mjs')
  for (const c of terminalCases) {
    const path = programs.get(c.needs)
    if (!path) { console.log(`SKIP ${c.name}: not built`); continue }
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
    if (!ok) process.exitCode = 1
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.name}: status=${proc.status} exit=${proc.exitCode} wait=${proc.waitReason ?? ''}` +
      ` screen head=${JSON.stringify(screen.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\(B/gu, ' ').replace(/ +/gu, ' ').slice(0, 300))} tail=${JSON.stringify(screen.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\(B/gu, ' ').replace(/ +/gu, ' ').slice(-200))}`)
    await app.close()
  }
}
