// The image pins the one-shot builds of its interpreter and of every extension module
// (python.json `builds`, the interpreter package's `tool.builds`). They are lazy references: no
// closure of the image carries them, and a device fetches a build only when a run takes it. A
// device that opens the OS and runs `python3 -c pass` takes the interpreter's build (it holds it
// afterwards) and fetches no extension module's build. A Python job, which stops and resumes, takes
// other builds of the modules it loads (`jobBuilds`), in the same way. (A device that verifies builds rebuilds a
// pinned one and compares: Chronolog's log-oneshot-builds.test.ts.)
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LogService, createLogIdentity, perfCounters } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, runOnOs, storeImageBuilds } from '../packages/wasm-os/src/os.ts'
import { createOsTestSession } from './helpers.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { openJobOs, plain, PYTHON_IMAGE_INDEX, sharedImageContent } from './job-helpers.ts'
import { present } from './present.ts'

const index = JSON.parse(readFileSync(PYTHON_IMAGE_INDEX, 'utf8'))
assert.ok(index.builds, 'build the Python image with its one-shot builds: node scripts/build-python-image.ts --from <image> --wheelhouse <wheelhouse>')
const gate = { timeout: 600_000 }

/** What a host holds for every page: the image whole, and the builds it pins (of a job's, SQLite's and numpy's: there are 300 MB). */
async function sharedImage() {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  const { ref, builds: pinned } = await osImageRoot(cas)
  const job = (Object.values(index.jobBuilds.programs) as { source: string, root: string }[]).filter(({ source }) => /_sqlite3|\/numpy-/u.test(source)).map(({ root }) => root)
  assert.ok(job.length > 1 && job.every(root => pinned.includes(root)))
  await storeImageBuilds(cas, job)
  const builds = [...job, ...(Object.values(index.builds.programs) as { root: string }[]).map(({ root }) => root)]
  return { ref, shared: await sharedImageContent(store, { roots: [ref, ...builds] }) }
}

/** A device that fetches what it reads of the image from its host. */
async function imageOs(t: test.TestContext) {
  const { ref, shared } = await sharedImage()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), content: [shared] })
  const { app } = await createOsTestSession({ host })
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: ref })
  return { app }
}

const programs = () => Object.entries(index.builds.programs)
const held = async (cas: import('../packages/wasm-os/src/shapes.ts').Cas, root: string) => (await cas.get(root, 'public')) !== null

test('python3 -c pass takes the interpreter\'s pinned build and fetches no extension module\'s', gate, async t => {
  const { app } = await imageOs(t)
  const run = await runOnOs(app, { name: 'dev', cmd: 'python3 -c pass' })
  assert.equal(run.result?.exitCode, 0, run.result?.stderr)
  const [, main] = present((programs() as [string, { source: string, root: string }][]).find(([, p]) => p.source === 'python3/bin/python3.wasm'))
  assert.ok(await held(app.cas, main.root), 'the interpreter\'s build was not taken')
  const fetched: string[] = []
  for (const [, program] of programs() as [string, { source: string, root: string }][]) {
    if (program.source.startsWith('python-wheels/') && await held(app.cas, program.root)) fetched.push(program.source)
  }
  assert.deepEqual(fetched, [])
})

test('a Python job takes the pinned build of the module it loads, and fetches no other', gate, async t => {
  const { ref, shared } = await sharedImage()
  const g = await openJobOs(t, () => ({}), { os: { image: ref }, shared })
  await g.exec(['python3', '-c', 'import _sqlite3; print("SQLite", _sqlite3.sqlite_version)'], 'py')
  const done = present(await g.settle('py')) as unknown as ProcRecord
  assert.equal(done.exitCode, 0, plain(done.stdout) + plain(done.stderr))
  assert.match(plain(done.stdout), /SQLite 3\.\d+/u)
  const taken: (string | undefined)[] = []
  for (const { source, root } of Object.values(index.jobBuilds.programs) as { source: string, root: string }[]) if (await held(g.app.cas, root)) taken.push(source.split('/').at(-1))
  assert.deepEqual(taken, ['_sqlite3.cpython-313-wasm32-wasi-threads.so'])
})

test('a Python that a job starts is the image\'s job program too, with its pinned modules: the device makes neither', gate, async t => {
  const { ref, shared } = await sharedImage()
  const g = await openJobOs(t, () => ({}), { os: { image: ref }, shared })
  const made = () => perfCounters()['wasi-proc-v3.program-built'] ?? 0, before = made()
  await g.exec(['python3', '-c', `import subprocess
child = subprocess.run(["python3", "-c", "import _sqlite3; print(_sqlite3.sqlite_version)"], capture_output=True, text=True)
print("child", child.returncode, child.stdout, child.stderr)`], 'py')
  const done = present(await g.settle('py')) as unknown as ProcRecord
  assert.match(plain(done.stdout), /child 0 3\.\d+/u, plain(done.stderr))
  assert.equal(made() - before, 0)
  const [sqliteRaw] = (Object.values(index.jobBuilds.programs) as { source: string, root: string }[]).filter(({ source }) => /_sqlite3/u.test(source))
  assert.ok(await held(g.app.cas, present(sqliteRaw).root))
})

test('a program in a terminal starts the shell of the image, by its name and by its path', gate, async t => {
  const g = await openJobOs(t, () => ({}), { os: {} })
  await g.exec(['python3', '-c', `import subprocess, os
print(subprocess.run(["sh", "-c", "echo by name; exit 3"], capture_output=True, text=True))
print(subprocess.run("echo by path | cat", shell=True, capture_output=True, text=True).stdout)
print("status", os.system("exit 4") >> 8)`], 'py')
  const done = present(await g.settle('py')) as unknown as ProcRecord
  assert.equal(done.exitCode, 0, plain(done.stdout) + plain(done.stderr))
  assert.match(plain(done.stdout), /returncode=3, stdout='by name\\n'[^]*by path[^]*status 4\b/u)
})
