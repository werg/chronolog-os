// SPDX-License-Identifier: MIT
// The image's `make` is GNU make (packages/nix-autoport): its recipes run in the OS shell, it starts
// itself again with its jobs, and it rebuilds what a drive's modification times say is old. `touch` changes no time in this OS yet.
import assert from 'node:assert/strict'
import test from 'node:test'
import { copyDags } from '../packages/wasm-os/src/converge.mjs'
import { preinstalledPackages, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { openJobOs } from './job-helpers.mjs'
import { present } from './present.mjs'

test('make is GNU make 4: recipes in the OS shell, jobs, rebuilds by time and a failing recipe', async t => {
  const image = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const packages = { make: present((await preinstalledPackages(image)).make, 'no make in the image: preinstall gnumake') }
  const os = await openJobOs(t, async cas => { await copyDags(cas, Object.values(packages), image); return {} }, { os: { packages } })
  const run = async (/** @type {string} */ folder, /** @type {string} */ script) =>
    present((await runOnOs(os.app, { name: 'dev', cmd: `mkdir -p '/mnt/${folder}'; cd '/mnt/${folder}'\n${script}`, cwd: '/mnt' })).result)
  const out = async (/** @type {string} */ folder, /** @type {string} */ script) => (await run(folder, script)).stdout

  assert.match(await out('version', 'make --version'), /^GNU Make 4\./u)

  // Lines that GNU make would start itself: the shell has these commands built in
  assert.equal(await out('lines', String.raw`printf 'all:\n\tmkdir d\n\techo hi\n\tcp Makefile d/copy\n' > Makefile; make; echo rc=$?; test -f d/copy && echo copied`),
    'mkdir d\necho hi\nhi\ncp Makefile d/copy\nrc=0\ncopied\n')

  const env = await run('env', String.raw`mkdir sub; printf 'export V = exported\nall:\n\t@echo $$V; echo err >&2\n\t@cd sub && pwd\n\t@pwd\n' > Makefile; make`)
  assert.equal(env.stdout, 'exported\n/mnt/env/sub\n/mnt/env\n')
  assert.equal(env.stderr, 'err\n')

  const failed = await run('fails', String.raw`printf 'all:\n\t@exit 3\n' > Makefile; make`)
  assert.equal(failed.exitCode, 2)
  assert.match(failed.stderr, /^make: \*\*\* \[Makefile:2: all\] Error 3$/mu)

  const unknown = await run('unknown', String.raw`printf 'all:\n\tnosuchprog a\n' > Makefile; make`)
  assert.equal(unknown.exitCode, 2)
  assert.equal(unknown.stderr, 'sh: nosuchprog: command not found\nmake: *** [Makefile:2: all] Error 127\n')

  // A file's time is that of the command that wrote it, so an edit is a command of its own.
  assert.equal(await out('times', String.raw`printf 'out: src\n\t@echo built; cat src > out\n' > Makefile; echo one > src; make; make`),
    "built\nmake: 'out' is up to date.\n")
  await run('times', 'echo two > src')
  assert.equal(await out('times', 'make; make; cat out'), "built\nmake: 'out' is up to date.\ntwo\n")

  assert.equal(await out('functions', String.raw`echo 'X = included' > c.mk; touch b.c a.c; printf 'include c.mk\nall:\n\t@echo $(X) $(shell echo from-shell) $(wildcard *.c)\n' > Makefile; make; make -s -C . all`),
    'included from-shell a.c b.c\nincluded from-shell a.c b.c\n')

  // A make that the shell starts gets no job server: it says so on stderr and builds one at a time.
  assert.equal(await out('jobs', String.raw`mkdir sub; printf 'all: x y\nx:\n\t@$(MAKE) -C sub 1 2 3\ny:\n\t@$(MAKE) -C sub 4 5 6\n' > Makefile; printf '%%:\n\t@echo done > $@\n' > sub/Makefile; make -s -j4; echo rc=$?; echo sub/[1-6]`),
    'rc=0\nsub/1 sub/2 sub/3 sub/4 sub/5 sub/6\n')
})
