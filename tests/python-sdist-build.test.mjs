// SPDX-License-Identifier: MIT
// pip builds a C extension from its source distribution inside the OS: mmh3 5.3.2 (PyPI's sdist,
// tests/fixtures/python-sdist, MIT; two C files and setuptools) installs from a folder on the drive
// with `pip install --no-index --find-links`. pip's build isolation installs setuptools and wheel
// from the image's wheelhouse, the build backend runs as a child process of the pip job, setuptools
// compiles with the image's cc against /pkg/python3/include/python3.13 and links a side module with
// `cc -shared`, and the wheel (cp313-cp313-wasi_0_0_0_wasm32) installs into the user site
// (/mnt/shared/.venv), where the next Python imports it. The same sdist builds the same wheel in
// another operation. A project whose C does not compile fails with Clang's diagnostic and cc's
// hint, and installs nothing. A trusting replica reads the same processes.
//
// Needs (group python-build; see .github/workflows/reproducible-wasi.yml):
// - the image's Python built from the dynamic interpreter with the wheelhouse that has setuptools
//   and wheel: node scripts/build-python-image.mjs --from <nix build .#autoport.python.image.dynamic>
//   --wheelhouse <nix build .#autoport.python.wheelhouse> (python.json with include/python3.13);
// - the image's clang (clang.json, scripts/build-clang-image.mjs);
// - the Chronolog pin with demo-flagship eb5a0549 and abe05d85 (jobs of an interpreter with
//   exceptions, dlopen in resident processes) and the job builder ported to it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { PREINSTALLED_DIR, preinstalledPackages } from '../packages/wasm-os/src/os.mjs'
import { PYTHON_FUEL, PYTHON_USER_BASE, putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { buildJobProgram, PYTHON_JOB_STACK_BYTES, pythonJobs } from '../scripts/build-job-programs.mjs'
import { openJobOs } from './job-helpers.mjs'

const index = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
assert.ok(index.python.files['include/python3.13/Python.h'], 'the image\'s Python has no C headers: build it from the dynamic interpreter')
assert.ok(Object.keys(index.wheelhouse?.files ?? {}).some(path => /^setuptools-.*-py3-none-any\.whl$/u.test(path)), 'the wheelhouse has no setuptools')
assert.ok(existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-clang-image.mjs (or build it: scripts/build-clang-image.mjs)')

const SDIST = new Uint8Array(readFileSync(new URL('./fixtures/python-sdist/mmh3-5.3.2.tar.gz', import.meta.url)))
assert.equal(createHash('sha256').update(SDIST).digest('hex'), '4a47b083ad7d7ae99a8bf0119ca9d5b8aa8d8b0e43d10e477ab90f7a3b0ea382', 'PyPI\'s mmh3 5.3.2 sdist')
const SO = 'mmh3.cpython-313-wasm32-wasi.so'
const SITE = `${PYTHON_USER_BASE}/lib/python3.13/site-packages`
const BUILT = /Created wheel for mmh3: filename=mmh3-5\.3\.2-cp313-cp313-wasi_0_0_0_wasm32\.whl size=\d+ sha256=([0-9a-f]{64})/u

async function buildOs(t) {
  const g = await openJobOs(t, async cas => {
    const packages = await preinstalledPackages(cas, { exceptions: 'wasm-eh-v1' })
    assert.ok(packages.python3 && packages.cc && packages.pip && packages.wheels, Object.keys(packages).join(' '))
    const wasm = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', index.python.dir, 'bin/python3.wasm')))
    const program = await buildJobProgram(wasm, { stackMemoryBytes: PYTHON_JOB_STACK_BYTES })
    const descriptor = await putJobProgram(cas, program, { packages, maxFuel: PYTHON_FUEL })
    const entries = pythonJobs('unused', 'unused')
    const entry = name => ({ descriptor, argv: entries[name].argv, env: entries[name].env, maxFuel: entries[name].maxFuel })
    return { python: entry('python'), pip: entry('pip') }
  })
  const put = async (path, bytes) => {
    const done = await (await g.app.submit({ domain: 'os', attest: true, updates: [{ topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, base64: Buffer.from(bytes).toString('base64') } } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode)
    await g.app.sync()
  }
  /** Run argv as a job to its end; returns the process. */
  const run = async (argv, pid) => {
    await g.exec(argv, pid, { operationId: `exec.${pid}` })
    const proc = await g.settle(pid)
    assert.equal(proc?.status, 'exited', JSON.stringify(proc)?.slice(-2000))
    t.diagnostic(`${pid}: ${JSON.stringify(proc.usage ?? null)}`)
    return proc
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
  const so = await g.app.query('vfs', { query: 'readRange', arguments: { path: `${SITE.replace(/^\/mnt/u, '')}/${SO}`, encoding: 'base64' } })
  assert.ok(so?.size > 8, 'the side module is in the user site on the shared drive')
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
  const truster = await g.open({ policy: { mode: 'trust', trustedSigners: new Set([g.identity.publicKeyHex]), threshold: 1 } })
  t.after(() => truster.close())
  await truster.caughtUp()
  for (const pid of ['pip-1', 'py-1', 'pip-2']) {
    const [mine, theirs] = [await g.proc(pid), await g.proc(pid, truster)]
    assert.equal(theirs.stateRoot, mine.stateRoot, pid)
    assert.equal(theirs.stdout, mine.stdout, pid)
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
  const archive = execFileSync('python3', ['-c', `
import io, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as archive:
    for name, text in zip(('pyproject.toml', 'broken.c'), sys.argv[1:]):
        archive.writestr(zipfile.ZipInfo('broken-1.0/' + name), text)
sys.stdout.buffer.write(out.getvalue())
`, project, source])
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
