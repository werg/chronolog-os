// SPDX-License-Identifier: MIT
// pip builds a C extension from its source distribution inside the OS: mmh3 5.3.2 (PyPI's sdist,
// tests/fixtures/python-sdist, MIT; two C files and setuptools) installs from a folder on the drive
// with `pip install --no-index --find-links`. pip's build isolation installs setuptools and wheel
// from the image's wheelhouse, the build backend runs as a child process of the pip job, setuptools
// compiles with the image's cc against /pkg/python3/include/python3.13 and links a side module with
// `cc -shared`, and the wheel (cp313-cp313-wasi_0_0_0_wasm32) installs into the user site
// (/mnt/shared/.venv), where the next Python imports it. The same sdist builds the same wheel in
// another operation. A project whose C does not compile fails with Clang's diagnostic and cc's
// hint, and installs nothing. A trusting replica reads the same processes, and one that executes them in workers makes the same.
//
// Needs (group python-build; see .github/workflows/python-image.yml):
// - the image's Python built from the dynamic interpreter with the wheelhouse that has setuptools
//   and wheel: node scripts/build-python-image.ts --from <nix build .#autoport.python.image.dynamic>
//   --wheelhouse <nix build .#autoport.python.wheelhouse> (python.json with include/python3.13);
// - the image's clang (clang.json, scripts/build-clang-image.ts);
// - the Chronolog pin with demo-flagship eb5a0549 and abe05d85 (jobs of an interpreter with
//   exceptions, dlopen in resident processes) and the job builder ported to it.
import assert from 'node:assert/strict'
import { imagePython } from './image-python.ts'
import { present } from './present.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createNodeReducerHostAt } from '@chronolog/peer-session/native'
import { ContentAddressedStore, MemoryBytesStore, putWasiImage } from '@chronolog/peer-session/kernel'
import { PREINSTALLED_DIR, preinstalledPackages } from '../packages/wasm-os/src/os.ts'
import { PYTHON_FUEL, PYTHON_USER_BASE, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { pythonJobs } from '../scripts/build-job-programs.ts'
import { interpreterJobProgram, openJobOs, sharedImageContent } from './job-helpers.ts'

const index = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
assert.ok(index.python.files['include/python3.13/Python.h'], 'the image\'s Python has no C headers: build it from the dynamic interpreter')
assert.ok(Object.keys(index.wheelhouse?.files ?? {}).some(path => /^setuptools-.*-py3-none-any\.whl$/u.test(path)), 'the wheelhouse has no setuptools')
assert.ok(existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-clang-image.ts (or build it: scripts/build-clang-image.ts)')

const SDIST = new Uint8Array(readFileSync(new URL('./fixtures/python-sdist/mmh3-5.3.2.tar.gz', import.meta.url)))
const SO = 'mmh3.cpython-313-wasm32-wasi-threads.so'
const SITE = `${PYTHON_USER_BASE}/lib/python3.13/site-packages`
const BUILT = /Created wheel for mmh3: filename=mmh3-5\.3\.2-cp313-cp313-wasi_0_0_0_wasm32\.whl size=\d+ sha256=([0-9a-f]{64})/u

async function buildOs(t: test.TestContext) {
  // The host holds the image, which the descriptor names and no write carries, for every device.
  const store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })
  const packages = await preinstalledPackages(cas)
  assert.ok(packages.python3 && packages.cc && packages.pip && packages.wheels, Object.keys(packages).join(' '))
  const wasm = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', index.python.dir, 'bin/python3.wasm')))
  const program = await interpreterJobProgram(wasm)
  const descriptor = await putJobProgram(cas, program, { image: await putWasiImage(cas, packages), maxFuel: PYTHON_FUEL })
  const entries = pythonJobs('unused', 'unused') as Record<string, { argv: string[], env: Record<string, string>, maxFuel: number }>
  const entry = (name: string) => {
    const e = present(entries[name])
    return { descriptor, argv: e.argv, env: e.env, maxFuel: e.maxFuel }
  }
  const g = await openJobOs(t, () => ({ python: entry('python'), pip: entry('pip') }), { shared: await sharedImageContent(store, { descriptors: [descriptor] }) })
  const put = async (path: string, bytes: Uint8Array) => {
    const done = await (await g.app.submit({ attest: true, updates: [{ topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, base64: Buffer.from(bytes).toString('base64') } } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await g.app.sync()
  }
  /** Run argv as a job to its end; returns the process. */
  const run = async (argv: string[], pid: string) => {
    await g.exec(argv, pid, { operationId: `exec.${pid}` })
    const proc = await g.settle(pid)
    assert.equal(proc?.status, 'exited', JSON.stringify(proc)?.slice(-2000))
    t.diagnostic(`${pid}: ${JSON.stringify((proc as { usage?: unknown }).usage ?? null)}`)
    return proc as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  }
  return { ...g, put, run }
}

test('pip builds mmh3 from its sdist in the OS with the image\'s cc; the next Python imports it, and a rebuild gives the same wheel', { timeout: 3_600_000 }, async t => {
  const g = await buildOs(t)
  await g.put('/src/mmh3-5.3.2.tar.gz', SDIST)
  const pip = ['pip', 'install', '--no-index', '--find-links', '/mnt/src', '--find-links', '/pkg/wheels', 'mmh3']
  const built = await g.run(pip, 'pip-1')
  assert.equal(built.exitCode, 0, built.stdout + built.stderr)
  const [, wheelSha] = BUILT.exec(built.stdout) ?? assert.fail(built.stdout)
  assert.match(built.stdout, /^Successfully installed mmh3-5\.3\.2\r?$/mu)
  const so = await g.app.query<{ size: number }>('vfs', { query: 'readRange', arguments: { path: `${SITE.replace(/^\/mnt/u, '')}/${SO}`, encoding: 'base64' } })
  assert.ok(so.size > 8, 'the side module is in the user site on the shared drive')
  // Reference-backed files carry no inline base64. Read the actual bytes in a fresh guest.
  const imported = await g.run(['python', '-c', [
    'import mmh3',
    'assert open(mmh3.__file__, "rb").read(8).hex() == "0061736d01000000"',
    "print(mmh3.hash(b'foo'), mmh3.hash('foo', 42), mmh3.__file__)",
  ].join('\n')], 'py-1')
  assert.equal(imported.exitCode, 0, imported.stdout + imported.stderr)
  assert.match(imported.stdout, new RegExp(`^-156908512 -1322301282 ${SITE.replace(/\./gu, '\\.')}/${SO.replace(/\./gu, '\\.')}\\r?$`, 'mu'), 'mmh3\'s documented values')

  // Reproducible: the same sdist, built again in another operation, gives the same wheel bytes.
  const again = await g.run([...pip.slice(0, 2), '--force-reinstall', ...pip.slice(2)], 'pip-2')
  assert.equal(again.exitCode, 0, again.stdout + again.stderr)
  assert.equal(BUILT.exec(again.stdout)?.[1], wheelSha, 'the same wheel, bit for bit')

  // A trusting replica reads the same processes without building anything.
  const truster = await g.open({ policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } })
  t.after(() => truster.close())
  await truster.caughtUp()
  // An executing one makes every step itself, in workers, as a browser does: what a compiler's first start writes there is large.
  const reducerHost = createNodeReducerHostAt({ workerUrl: new URL(import.meta.resolve('@chronolog/peer-session/reducer-worker')) })
  const executor = await g.open({ policy: { mode: 'execute' }, attest: false }, { reducerHost })
  t.after(async () => { await executor.close(); await reducerHost.close() })
  await executor.caughtUp()
  for (const pid of ['pip-1', 'py-1', 'pip-2']) {
    const mine = await g.proc(pid)
    for (const [who, replica] of Object.entries({ truster, executor })) {
      const theirs = await g.proc(pid, replica)
      assert.equal(theirs.stateRoot, mine.stateRoot, `${pid}, ${who}`)
      assert.equal(theirs.stdout, mine.stdout, `${pid}, ${who}`)
    }
  }
})

test('nearest refusal: a project whose C does not compile fails with Clang\'s diagnostic and cc\'s hint, and installs nothing', { timeout: 1_800_000 }, async t => {
  const g = await buildOs(t)
  const project = '[build-system]\nrequires = ["setuptools>=74.1"]\nbuild-backend = "setuptools.build_meta"\n\n' +
    '[project]\nname = "broken"\nversion = "1.0"\n\n[tool.setuptools]\next-modules = [{name = "broken", sources = ["broken.c"]}]\n'
  const source = '#include <Python.h>\nstatic struct PyModuleDef m = {PyModuleDef_HEAD_INIT, "broken"};\n' +
    'PyMODINIT_FUNC PyInit_broken(void) { greet(); return PyModule_Create(&m); }\n'
  // Exercise the same sdist path as mmh3. Building a directory in place would
  // require changing timestamps on the shared drive, which it refuses.
  const archive = Buffer.from(await imagePython(`
import base64, io, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as archive:
    for name, text in zip(('pyproject.toml', 'broken.c'), sys.argv[1:]):
        archive.writestr(zipfile.ZipInfo('broken-1.0/' + name), text)
print(base64.b64encode(out.getvalue()).decode())
`, { args: [project, source] }), 'base64')
  await g.put('/src/broken-1.0.zip', archive)
  const failed = await g.run(['pip', 'install', '--no-index', '--find-links', '/pkg/wheels', '/mnt/src/broken-1.0.zip'], 'pip-broken')
  assert.equal(failed.exitCode, 1)
  const output = failed.stdout + failed.stderr
  assert.match(output, /broken\.c:3:\d+: error: call to undeclared function 'greet'/u, 'Clang\'s diagnostic, as pip shows the backend\'s output')
  assert.match(output, /cc: hint: greet is used before anything declares it\./u)
  assert.match(output, /Failed to build broken|Failed building wheel for broken/u)
  assert.doesNotMatch(output, /Successfully installed/u)
  const listed = await g.run(['pip', 'list'], 'pip-list')
  assert.doesNotMatch(listed.stdout, /^broken /mu)
})
