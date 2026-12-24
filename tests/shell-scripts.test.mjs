// SPDX-License-Identifier: MIT
// The OS shell on the drive: `test -r|-w|-x` follow a file's mode, `chmod` changes it, `sh` reads its
// options before the script it runs, an installed program answers where a builtin cannot, and scripts
// as agents write them print what bash prints. The language itself is covered in the shell crate's own tests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import binaryen from 'binaryen'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore, putTreeDag } from '@chronolog/peer-session/kernel'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { runProvenance } from '../packages/wasm-os/src/provenance.mjs'
import { quickSettlement } from './helpers.mjs'

/** @import { TestContext } from 'node:test' */

/** @param {TestContext} t @param {(app: LogApplicationSession) => Promise<Record<string, import('../packages/wasm-os/src/shapes.mjs').CasRef> | undefined>} [packages] the image's own, as in createOs */
async function openOs(t, packages = async () => ({})) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const store = new MemoryBytesStore()
  const open = async (/** @type {MemoryBytesStore} */ own) => {
    const app = await LogApplicationSession.open({ genesis, host, identity: creator, store: own, syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(store)
  await createOs(app, { name: 'dev', packages: await packages(app) })
  const put = async (/** @type {string} */ path, /** @type {string} */ text, /** @type {number} */ mode) => {
    const args = { path, text, mode }
    const written = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: args } }] })).materialized()
    assert.equal(written.outcome, 'accepted')
  }
  return { app, put, store, open }
}

/** @param {LogApplicationSession} app @param {string} cmd @param {string} [operationId] */
async function run(app, cmd, operationId) {
  const { exitCode, stdout, stderr } = /** @type {{ exitCode: number, stdout: string, stderr: string }} */
    ((await runOnOs(app, { name: 'dev', cmd, ...(operationId ? { operationId, ephemeral: 'never' } : {}) })).result)
  return { exitCode, stdout, stderr }
}

/**
 * Installs under any name a program that stands for a real one: it prints `package:` and its
 * arguments, each ended by NUL, then its input.
 * @param {LogApplicationSession} app
 */
async function marker(app) {
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 32) "package:")
    (func (export "_start")
      (drop (call $sizes (i32.const 0) (i32.const 4)))
      (drop (call $args (i32.const 1024) (i32.const 8192)))
      (i32.store (i32.const 8) (i32.const 32)) (i32.store (i32.const 12) (i32.const 8))
      (i32.store (i32.const 16) (i32.const 8192)) (i32.store (i32.const 20) (i32.load (i32.const 4)))
      (drop (call $write (i32.const 1) (i32.const 8) (i32.const 2) (i32.const 24)))
      (i32.store (i32.const 8) (i32.const 32768)) (i32.store (i32.const 12) (i32.const 4096))
      (drop (call $read (i32.const 0) (i32.const 8) (i32.const 1) (i32.const 24)))
      (i32.store (i32.const 12) (i32.load (i32.const 24)))
      (drop (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 24)))))`)
  const bytes = module.emitBinary()
  module.dispose()
  const program = { path: '/marker', base64: Buffer.from(bytes).toString('base64'), mode: 0o755 }
  await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: program } }] })).materialized()
  return (/** @type {string} */ pkgName) => installOsPackageFromVfs(app, { name: 'dev', pkgName, path: '/mnt/marker', sha256: createHash('sha256').update(bytes).digest('hex') })
}

test('test -r, -w and -x follow the mode on the drive, a command in /pkg is executable, and every replica agrees', async t => {
  const { app, put, store, open } = await openOs(t)
  await put('/program', 'x', 0o755)
  await put('/text', 'x', 0o644)
  await put('/locked', 'x', 0o500)
  const cmd = `for f in /mnt/program /mnt/text /mnt/locked /mnt/missing /mnt /pkg/sh; do
    for o in r w x; do if [ -$o $f ]; then printf $o; else printf .; fi; done; echo " $f"
  done > /mnt/bits; cat /mnt/bits; ls -A /tmp; test -x /mnt/text`
  const expected = {
    exitCode: 1,
    stdout: 'rwx /mnt/program\nrw. /mnt/text\nr.x /mnt/locked\n... /mnt/missing\nrwx /mnt\nr.x /pkg/sh\n',
    stderr: '',
  }
  assert.deepEqual(await run(app, cmd, 'bits'), expected)
  // A replica that runs it itself, and the writer again after reopening with a retry
  const query = { query: 'result', operationId: 'bits' }
  const { result } = /** @type {any} */ (await app.query('os/dev', query))
  const cold = await open(new MemoryBytesStore())
  assert.deepEqual(/** @type {any} */ (await cold.query('os/dev', query)).result, result)
  await app.close()
  assert.deepEqual(await run(await open(store), cmd, 'bits'), expected)
})

test('$RANDOM, $SECONDS and the time a command took are the same on every replica', async t => {
  const { app, store, open } = await openOs(t)
  const cmd = 'a="$RANDOM $RANDOM"; b="$RANDOM $RANDOM"; [ "$a" != "$b" ] && echo "$a $b"; sleep 2; echo $SECONDS; time -p for i in 1 2 3; do echo $i; done; echo $EPOCHREALTIME'
  const expected = await run(app, cmd, 'numbers')
  assert.match(expected.stdout, /^(\d+ ){3}\d+\n2\n1\n2\n3\n\d+\.\d{6}\n$/)
  assert.match(expected.stderr, /^real \d+\.\d\d\nuser \d+\.\d\d\nsys 0\.00\n$/)
  assert.notEqual((await run(app, cmd, 'others')).stdout.split('\n')[0], expected.stdout.split('\n')[0])

  const query = { query: 'result', operationId: 'numbers' }
  const { result } = /** @type {any} */ (await app.query('os/dev', query))
  const cold = await open(new MemoryBytesStore())
  assert.deepEqual(/** @type {any} */ (await cold.query('os/dev', query)).result, result)
  await app.close()
  assert.deepEqual(await run(await open(store), cmd, 'numbers'), expected)
})

test('a started sh takes options before its script, and refuses a missing script and an unknown option', async t => {
  const { app, put } = await openOs(t)
  await put('/s.sh', 'echo "$# $1"\nfalse\necho after\n', 0o755)
  // `/pkg/sh` starts the shell as its own program, as `system()` does; `sh` runs in the same one
  for (const sh of ['/pkg/sh', 'sh']) {
    assert.deepEqual(await run(app, `echo 'echo from stdin' | ${sh} -e /mnt/s.sh a b`), { exitCode: 1, stdout: '2 a\n', stderr: '' })
    assert.deepEqual(await run(app, `${sh} -- /mnt/s.sh a`), { exitCode: 0, stdout: '1 a\nafter\n', stderr: '' })
    assert.deepEqual(await run(app, `${sh} -eu -c 'echo $0 $1; echo $UNSET; echo never' name a`),
      { exitCode: 1, stdout: 'name a\n', stderr: (await run(app, 'set -u; echo $UNSET')).stderr })
    assert.deepEqual(await run(app, `${sh} -e /mnt/none`), { exitCode: 127, stdout: '', stderr: 'sh: /mnt/none: No such file or directory\n' })
    assert.deepEqual(await run(app, `${sh} -Z /mnt/s.sh`), { exitCode: 2, stdout: '', stderr: 'sh: -Z: invalid option\n' })
  }
})

test('chmod changes the mode on the drive for later runs, ./script follows it, and every replica agrees', async t => {
  const { app, put, store, open } = await openOs(t)
  await put('/build.sh', '#!/bin/sh -e\necho "built $1"\nfalse\necho never\n', 0o644)
  await put('/old', 'x', 0o755)
  const mode = async (/** @type {string} */ path, on = app) => /** @type {any} */ (await on.query('vfs', { query: 'stat', arguments: { path } })).mode
  // Without the bit it is refused, by name and through a path
  const refused = { exitCode: 126, stdout: '', stderr: 'sh: ./build.sh: Permission denied (chmod +x makes it executable)\n' }
  assert.deepEqual(await run(app, './build.sh a'), refused)
  const cmd = 'chmod +x build.sh && test -x build.sh && ./build.sh now; echo $?; chmod 600 old; mv old new; echo more >> build.sh; stat -c "%a %n" build.sh new'
  const expected = { exitCode: 0, stdout: 'built now\n1\n755 build.sh\n600 new\n', stderr: '' }
  assert.deepEqual(await run(app, cmd, 'modes'), expected)
  assert.deepEqual([await mode('/build.sh'), await mode('/new')], [0o755, 0o600])
  assert.deepEqual(await run(app, './build.sh later; ls -l build.sh | cut -c1-10; cp build.sh copy; ./copy too'),
    { exitCode: 1, stdout: 'built later\n-rwxr-xr-x\nbuilt too\n', stderr: '' })
  // A file that is gone again, a directory, and a scratch file; the last is this run's alone
  assert.deepEqual(await run(app, 'echo x > t; chmod +x t; rm t; echo y > t; test -x t || echo plain; mkdir d; chmod 700 d; echo "echo hi" > /tmp/s; chmod +x /tmp/s; /tmp/s'),
    { exitCode: 0, stdout: 'plain\nhi\n', stderr: '' })
  assert.deepEqual([await mode('/t'), await mode('/d')], [0o644, 0o700])
  assert.deepEqual(await run(app, 'chmod u-x,go= build.sh; ./build.sh'), refused)
  assert.equal(await mode('/build.sh'), 0o600)
  const missing = await run(app, 'chmod +x none; chmod 9 build.sh; chmod +x /pkg/sh')
  assert.deepEqual([missing.exitCode, missing.stderr], [1, `chmod: cannot access 'none': No such file or directory
chmod: invalid mode: '9'
chmod: changing permissions of '/pkg/sh': Read-only file system
`])
  // A replica that runs it itself, and the writer again after reopening with a retry
  const query = { query: 'result', operationId: 'modes' }
  const { result } = /** @type {any} */ (await app.query('os/dev', query))
  const cold = await open(new MemoryBytesStore())
  assert.deepEqual(/** @type {any} */ (await cold.query('os/dev', query)).result, result)
  assert.deepEqual([await mode('/build.sh', cold), await mode('/new', cold), await mode('/copy', cold)], [0o600, 0o600, 0o755])
  await app.close()
  assert.deepEqual(await run(await open(store), cmd, 'modes'), expected)
})

/**
 * Writes a program that stages modes and then removes /mnt/gone: any program can stage one, and one
 * that is no shell does not look what became of the file.
 * @param {LogApplicationSession} app
 */
const stager = app => async (/** @type {string} */ path, /** @type {Array<{ path: string, mode: unknown }>} */ modes) => {
  const requests = modes.map(arguments_ => JSON.stringify({ command: 'chmod', arguments: arguments_ }))
  const wat = binaryen.parseText(`(module
    (import "chronolog_proc" "topic_write" (func $stage (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "path_unlink_file" (func $unlink (param i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 0) "/mnt/gone")
    ${requests.map((request, i) => `(data (i32.const ${256 * (i + 1)}) ${JSON.stringify(request).replaceAll('\\"', '\\22')})`).join('\n')}
    (func (export "_start")
      ${requests.map((request, i) => `(drop (call $stage (i32.const 0) (i32.const 4) (i32.const ${256 * (i + 1)}) (i32.const ${request.length})))`).join('\n')}
      (drop (call $unlink (i32.const 3) (i32.const 1) (i32.const 8)))))`)
  const bytes = wat.emitBinary()
  wat.dispose()
  await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path, base64: Buffer.from(bytes).toString('base64'), mode: 0o755 } } }] })).materialized()
}

test('every program of a run sees the mode the shell gave a file outside the drive, in the store too', async t => {
  const { app } = await openOs(t)
  // Ends with the owner's bits of /tmp/s, as the runtime has them
  const module = binaryen.parseText(`(module
    (import "wasi_ext" "path_stat" (func $stat (param i32 i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (data (i32.const 0) "tmp/s")
    (func (export "_start")
      (drop (call $stat (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 5) (i32.const 16)))
      (call $exit (i32.shr_u (i32.load (i32.const 80)) (i32.const 6)))))`)
  const bytes = module.emitBinary()
  module.dispose()
  const program = { path: '/owner', base64: Buffer.from(bytes).toString('base64'), mode: 0o755 }
  await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: program } }] })).materialized()
  assert.deepEqual(await run(app, 'echo "echo hi" > /tmp/s; ./owner; echo $?; chmod 755 /tmp/s; ./owner; echo $?; mv /tmp/s /tmp/r; cp -p /tmp/r /tmp/s; chmod u-w /tmp/r; ./owner; echo $?; stat -c %a /tmp/r'),
    { exitCode: 0, stdout: '6\n7\n7\n555\n', stderr: '' })
  assert.deepEqual(await run(app, 'd=/nix/store/x; mkdir -p $d; echo "echo built" > /tmp/s; install -m 755 /tmp/s $d/run; $d/run; stat -c %a $d/run; chmod 4755 $d/run; stat -c %a $d/run; chmod 644 /pkg/sh'), {
    exitCode: 1, stdout: 'built\n755\n755\n',
    stderr: "chmod: changing permissions of '/nix/store/x/run': Operation not supported\nchmod: changing permissions of '/pkg/sh': Read-only file system\n",
  })
})

test('a program is told the name it was called by, and can seek in the file it reads', async t => {
  const { app, put } = await openOs(t)
  // Prints its own name, ended by NUL, then its input from the third byte on; ends with 3 where it can not seek
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_seek" (func $seek (param i32 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (drop (call $sizes (i32.const 0) (i32.const 4)))
      (drop (call $args (i32.const 1024) (i32.const 8192)))
      (i32.store (i32.const 8) (i32.const 8192)) (i32.store (i32.const 12) (i32.load (i32.const 4)))
      (drop (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 24)))
      (if (call $seek (i32.const 0) (i64.const 2) (i32.const 0) (i32.const 40)) (then (call $exit (i32.const 3))))
      (i32.store (i32.const 8) (i32.const 32768)) (i32.store (i32.const 12) (i32.const 4096))
      (drop (call $read (i32.const 0) (i32.const 8) (i32.const 1) (i32.const 24)))
      (i32.store (i32.const 12) (i32.load (i32.const 24)))
      (drop (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 24)))))`)
  const bytes = module.emitBinary()
  module.dispose()
  const program = { path: '/bin/third', base64: Buffer.from(bytes).toString('base64'), mode: 0o755 }
  await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: program } }] })).materialized()
  await put('/bin/named', 'echo "$0"\n', 0o755)
  await put('/abc', 'abcde\n', 0o644)
  assert.deepEqual(await run(app, 'PATH=/mnt/bin:$PATH; third < abc; ./bin/third < abc; exec 3< abc; third <&3; named; cat abc | third; echo $?; third <<< abcde; echo $?'), {
    exitCode: 0, stdout: 'third\0cde\n./bin/third\0cde\nthird\0cde\n/mnt/bin/named\nthird\x003\nthird\x003\n', stderr: '',
  })
})

test('a mode staged for a file its run then removed is dropped, and one that is no mode refuses the run', async t => {
  const { app, put } = await openOs(t)
  await put('/kept', 'x', 0o644)
  const program = stager(app)
  const mode = async (/** @type {string} */ path) => /** @type {any} */ (await app.query('vfs', { query: 'stat', arguments: { path } }))?.mode
  await program('/stage', [{ path: '/gone', mode: 0o755 }, { path: '/kept', mode: 0o700 }])
  assert.deepEqual(await run(app, 'echo x > gone; ./stage'), { exitCode: 0, stdout: '', stderr: '' })
  assert.deepEqual([await mode('/gone'), await mode('/kept')], [undefined, 0o700])
  await put('/gone', 'x', 0o644)
  assert.deepEqual(await run(app, './stage'), { exitCode: 0, stdout: '', stderr: '' })
  assert.equal(await mode('/gone'), undefined)
  await program('/stage', [{ path: '/kept', mode: '755' }])
  const refused = await runOnOs(app, { name: 'dev', cmd: 'echo y > kept; ./stage' })
  assert.deepEqual([refused.code, refused.result], ['os:invalid_mode', null])
  assert.equal(await mode('/kept'), 0o700)
})

test('a run that looks up too much to say what keeps that fact, and its modes for the files it left', async t => {
  const { app, put, open } = await openOs(t)
  await put('/kept', 'x', 0o644)
  const many = 'i=0; while [ $i -lt 1100 ]; do test -e no$i; i=$((i+1)); done'
  const cmd = `${many}; chmod 700 kept; echo x > made; chmod 750 made; echo x > gone; ./stage`
  await stager(app)('/stage', [{ path: '/gone', mode: 0o755 }])
  assert.deepEqual(await run(app, cmd, 'many'), { exitCode: 0, stdout: '', stderr: '' })
  for (const device of [app, await open(new MemoryBytesStore())]) {
    const mode = async (/** @type {string} */ path) => /** @type {any} */ (await device.query('vfs', { query: 'stat', arguments: { path } }))?.mode
    assert.deepEqual([await mode('/kept'), await mode('/made'), await mode('/gone')], [0o700, 0o750, undefined])
    const kept = /** @type {any} */ (await device.query('os/dev', { query: 'result', operationId: 'many' }))
    assert.deepEqual([kept.result.reads, kept.result.readsOver], [undefined, true])
    assert.equal(runProvenance(kept)?.readsOver, true)
  }
  await run(app, 'cat kept', 'few')
  const few = runProvenance(await app.query('os/dev', { query: 'result', operationId: 'few' }))
  assert.deepEqual([Object.keys(few?.reads ?? {}).includes('/mnt/kept'), few?.readsOver], [true, null])
})

test('bash, dash and sh are the installed package of that name by every spelling, and this shell without one', async t => {
  const { app, put } = await openOs(t)
  const install = await marker(app)
  await put('/s', 'echo "ours $1"\n', 0o644)
  const shells = ['sh', 'bash', 'dash']
  for (const shell of shells) {
    await put(`/${shell}-path`, `#!/bin/${shell}\necho "ours $1"\n`, 0o755)
    await put(`/${shell}-env`, `#!/usr/bin/env ${shell}\necho "ours $1"\n`, 0o755)
  }
  /** Each spelling and the name the program is given: a path of the system as it was written. @param {string} shell @returns {[cmd: string, name: string][]} */
  const spellings = shell => [...[shell, `/bin/${shell}`, `/usr/bin/${shell}`].map(name => /** @type {[string, string]} */ ([`${name} s a`, name])),
    [`/pkg/${shell} s a`, shell], [`env ${shell} s a`, shell], [`echo a | xargs ${shell} s`, shell]]
  /** What each spelling runs: this shell, or the package with these arguments. @param {string} shell @param {boolean} packaged */
  const check = async (shell, packaged) => {
    for (const [cmd, name] of spellings(shell)) {
      const ran = await run(app, cmd)
      assert.deepEqual(ran, { exitCode: 0, stdout: packaged ? `package:${name}\0s\0a\0` : 'ours a\n', stderr: '' }, cmd)
    }
    for (const script of [`${shell}-path`, `${shell}-env`]) {
      assert.deepEqual(await run(app, `./${script} a`), { exitCode: 0, stdout: packaged ? `package:${shell}\0./${script}\0a\0` : 'ours a\n', stderr: '' }, script)
    }
    // Started by its name rather than from a command line, and with a script on its input
    if (shell !== 'sh') {
      const direct = await runOnOs(app, { name: 'dev', argv: [shell, 's', 'a'] })
      assert.equal(direct.result?.stdout, packaged ? `package:${shell}\0s\0a\0` : 'ours a\n')
    }
    assert.equal((await run(app, `echo echo in | ${shell}`)).stdout, packaged ? `package:${shell}\0echo in\n` : 'in\n')
  }
  for (const shell of shells) await check(shell, false)
  await install('bash')
  await check('bash', true)
  await check('sh', false)
  await check('dash', false)
  assert.equal((await run(app, 'command -v bash')).stdout, '/pkg/bash\n')
  await install('dash')
  await install('sh')
  await check('dash', true)
  await check('sh', true)
  // The terminal's own command line stays this shell's
  assert.deepEqual(await run(app, 'x=1; echo "$x"'), { exitCode: 0, stdout: '1\n', stderr: '' })
})

test('a copy of bash runs its own arguments under any name, a copy of a command is that command, and a file that is no program is refused', async t => {
  // With the image's own packages, /bin/bash among them
  const { app, put } = await openOs(t, async () => undefined)
  await put('/tools/greet', '#!/mnt/tools/shell -e\necho "$0 $1"; false; echo unreached\n', 0o755)
  await put('/tools/linked', '#!/mnt/store/bash -e\necho "$0 $1"; false; echo unreached\n', 0o755)
  await put('/tools/build.sh', 'echo "built $1"\n', 0o755)
  await put('/tools/not-a-program', '\0\u0001\u0002', 0o755)
  // Copies and links
  const made = await run(app, 'cp /bin/bash /mnt/tools/shell && chmod +x /mnt/tools/shell && ln -s /bin/bash /mnt/tools/bash && ' +
    'mkdir /mnt/store && ln -s /bin/bash /bin/xargs /bin/mkdir /mnt/store')
  assert.deepEqual(made, { exitCode: 0, stdout: '', stderr: '' })
  for (const [cmd, stdout, exitCode] of /** @type {Array<[string, string, number]>} */ ([
    [`/mnt/tools/shell -c 'echo "$0 $1"; exit 3' me one`, 'me one\n', 3],
    [`/mnt/tools/bash -c 'echo "[$CHRONOLOG_STARTED_AS]"'`, '[]\n', 0],
    [`cd /mnt/tools && ./shell -c './shell -c "echo nested"'`, 'nested\n', 0],
    ['cd /mnt/tools && ./shell build.sh two', 'built two\n', 0],
    ['PATH=/mnt/tools:$PATH; shell -c "echo found"', 'found\n', 0],
    ['echo "echo read" | /mnt/tools/shell', 'read\n', 0],
    // As a recipe finds its tools: in a directory of its own, first on the PATH
    ['/mnt/store/mkdir /mnt/made && ls -d /mnt/made', '/mnt/made\n', 0],
    ['PATH=/mnt/store; mkdir /mnt/more && echo /mnt/more | xargs /bin/ls -d; command -v mkdir', '/mnt/more\n/mnt/store/mkdir\n', 0],
    ['/mnt/tools/linked four', '/mnt/tools/linked four\n', 1],
    ['/mnt/tools/greet three', '/mnt/tools/greet three\n', 1],
  ])) assert.deepEqual(await run(app, cmd), { exitCode, stdout, stderr: '' }, cmd)

  // The host names a file to run, a script or a program
  for (const [argv, stdout] of /** @type {Array<[string[], string]>} */ ([
    [['/mnt/tools/build.sh', 'four'], 'built four\n'],
    [['/mnt/tools/shell', '-c', 'echo five'], 'five\n'],
  ])) {
    const { result } = await runOnOs(app, { name: 'dev', argv })
    assert.deepEqual([result?.exitCode, result?.stdout, result?.stderr], [0, stdout, ''], argv.join(' '))
  }
  assert.deepEqual(await run(app, '/mnt/tools/shell -c /mnt/tools/not-a-program'),
    { exitCode: 126, stdout: '', stderr: 'sh: /mnt/tools/not-a-program: cannot execute binary file\n' })
})

test('a builtin leaves what it does not support to the installed program, and says what is missing without one', async t => {
  const command = (/** @type {string} */ name) => ({ name, ref: 'cas:sha256-' + '0'.repeat(64) })
  const list = { format: 'chronolog-nix-catalogue/v1', root: null, packages: [
    { attr: 'busybox', version: '1', description: 'Many', commands: ['diff', 'cmp', 'sort', 'ls', 'awk'].map(command) },
    { attr: 'diffutils', version: '3', description: 'Compares files', commands: ['cmp', 'diff', 'diff3', 'sdiff'].map(command) },
  ] }
  const { app, put } = await openOs(t, async ({ cas }) => ({ catalogue: (await putTreeDag(cas, { 'packages.json': JSON.stringify(list) }, 'public')).ref }))
  const install = await marker(app)
  await put('/a', 'b\na\n', 0o644)
  await put('/b', 'b\nc\n', 0o644)
  const builtin = { exitCode: 1, stdout: '2c2\n< a\n---\n> c\n', stderr: '' }
  const args = '--horizon-lines=100 a b'

  // Without the program: the supported call works by every spelling but the package's own
  for (const cmd of ['diff a b', '/bin/diff a b', '/usr/bin/diff a b']) assert.deepEqual(await run(app, cmd), builtin, cmd)
  assert.deepEqual(await run(app, '/pkg/diff a b'), { exitCode: 127, stdout: '', stderr: 'sh: /pkg/diff: command not found\n' })
  const hint = "diff: unsupported option --horizon-lines=100\ndiff: the shell's own diff is a short one; for the full one: pkg add diffutils\n"
  for (const cmd of [`diff ${args}`, `/bin/diff ${args}`, `sh -c 'diff ${args}'`]) assert.deepEqual(await run(app, cmd), { exitCode: 2, stdout: '', stderr: hint }, cmd)
  // No package has it: only the message. What the option would have changed did not happen
  assert.deepEqual(await run(app, 'mv --backup a b; cat b'), { exitCode: 0, stdout: 'b\nc\n', stderr: 'mv: unsupported option --backup\n' })
  assert.deepEqual((await run(app, 'cat a | sort -R')).stdout, '')

  // With it, only what the builtin lacks goes there, with its input; a path always does
  await install('diff')
  await install('sort')
  assert.deepEqual(await run(app, 'diff a b'), builtin)
  assert.deepEqual(await run(app, 'sort a; sort --reverse < a'), { exitCode: 0, stdout: 'a\nb\nb\na\n', stderr: '' })
  const passed = (/** @type {string} */ name) => ({ exitCode: 0, stdout: `package:${name}\0--horizon-lines=100\0a\0b\0`, stderr: '' })
  for (const cmd of [`diff ${args}`, `sh -c 'diff ${args}'`, `/pkg/sh -c 'diff ${args}'`, `echo ${args} | xargs diff`]) assert.deepEqual(await run(app, cmd), passed('diff'), cmd)
  for (const [cmd, name] of [['/bin/diff', '/bin/diff'], ['/usr/bin/diff', '/usr/bin/diff'], ['/pkg/diff', 'diff']]) {
    assert.deepEqual(await run(app, `${cmd} ${args}`), passed(name))
    assert.equal((await run(app, `${cmd} a b`)).stdout, `package:${name}\0a\0b\0`)
  }
  assert.deepEqual(await run(app, 'cat a | sort -R'), { exitCode: 0, stdout: 'package:sort\0-R\0b\na\n', stderr: '' })
  // A function of that name is neither
  assert.equal((await run(app, 'sort() { echo "mine $1"; }; sort -R')).stdout, 'mine -R\n')
})

// Each prints on this shell what GNU bash 5.3 printed for it, which expected.json records.
test('scripts as agents write them print what bash prints', async t => {
  const { app, put } = await openOs(t)
  const file = (/** @type {string} */ name) => readFileSync(new URL(`fixtures/agent-scripts/${name}`, import.meta.url), 'utf8')
  const scripts = /** @type {Record<string, { exitCode: number, stdout: string }>} */ (JSON.parse(file('expected.json')))
  for (const [name, expected] of Object.entries(scripts)) {
    await t.test(name, async () => {
      await put(`/scripts/${name}.sh`, file(`${name}.sh`), 0o755)
      const { exitCode, stdout, stderr } = await run(app, `mkdir -p /mnt/work/${name} && cd /mnt/work/${name} && ../../scripts/${name}.sh`)
      assert.deepEqual({ exitCode, stdout }, expected, stderr)
    })
  }
})
