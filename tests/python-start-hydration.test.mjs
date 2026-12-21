// A Python start reads only the packages on its path: the image's python3, the image's own
// libraries (its .pth) and the libraries its environment's lock names (CHRONOLOG_PYTHON_LIBDIRS).
// Touching any other /pkg package fetches its whole tree into the device and restarts the job, so a
// start that looks through /pkg (as sitecustomize once did, for every one of the image's ~100
// packages) is many times slower. Counts every tree the device hydrates during a job's start and a
// shell run, by package.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as kernel from '@chronolog/peer-session/kernel'
import * as records from '@chronolog/records'
import { LogService, createLogIdentity } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createOs, jobDescriptors, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { execOnOs } from '../packages/wasm-os/src/jobs.mjs'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.mjs'
import { applyEnv, importLibraryTreeToCas, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { createOsTestSession } from './helpers.mjs'
import { PYTHON_IMAGE_INDEX, pythonImageMissing, pythonJobMissing } from './job-helpers.mjs'

// Every tree a device hydrates, by root, while `hydrated` is on
let hydrated = null
for (const Store of new Set([kernel.ContentAddressedStore, records.ContentAddressedStore])) {
  const hydrate = Store.prototype.hydrateTree
  Store.prototype.hydrateTree = function (root, ...rest) {
    if (hydrated) hydrated.set(root, (hydrated.get(root) ?? 0) + 1)
    return hydrate.call(this, root, ...rest)
  }
}

async function imageOs(t) {
  // A host holding the image whole, and a device that fetches what it reads from it
  const shared = new MemoryBytesStore()
  const hostCas = /** @type {any} */ (new ContentAddressedStore({ store: shared })) // each vendored package declares its own copy of the class
  const root = await osImageRoot(hostCas)
  const imageNodes = await hostCas.reachable([root.ref.slice('cas:sha256-'.length)])
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    sharedContent: { store: shared, holdsWhole: async hash => imageNodes.has(hash) } })
  const { app } = await createOsTestSession({ host })
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: root.ref })
  const names = new Map()
  for (const [name, ref] of Object.entries(await kernel.readWasiImage(hostCas, root.image))) {
    const hash = ref.slice('cas:sha256-'.length)
    names.set(hash, [...(names.get(hash) ?? []), name])
  }
  return { app, names }
}

/** The image's packages `run` hydrated, by name (python3 under that name). */
async function packagesHydrated(names, run) {
  const seen = hydrated = new Map()
  try {
    await run()
  } finally {
    hydrated = null
  }
  const out = {}
  for (const [root, count] of seen) {
    const all = names.get(root)
    const name = all?.includes('python3') ? 'python3' : all?.[0]
    if (name) out[name] = (out[name] ?? 0) + count
  }
  return out
}

const gate = { timeout: 600_000, skip: pythonImageMissing || pythonJobMissing }
/** What a start may touch besides python3: the image's own libraries, on its path by its .pth. */
const imageLibraries = () => JSON.parse(readFileSync(PYTHON_IMAGE_INDEX, 'utf8')).libraries.map(lib => lib.name)
const others = (touched, allowed) => Object.keys(touched).filter(name => name !== 'python3' && !allowed.includes(name))

test('a Python job starts on the image\'s python3 and the library its lock names, and touches no other package', gate, async t => {
  const { app, names } = await imageOs(t)
  const config = app.session.authority.latest().registers.bindings.get('os/dev').config
  await bindProcTree(app, { descriptors: jobDescriptors(config) })
  // A library the environment mounts, at /pkg/demo/lib, named by its lock
  const demo = await importLibraryTreeToCas(app.cas, { name: 'demo', files: { 'demo.py': 'ANSWER = 42\n' } })
  const lock = await lockEnv({ format: 'chronolog-env/v1', packages: { demo: demo.ref } }, { cas: app.cas })
  assert.equal(lock.policy.env.CHRONOLOG_PYTHON_LIBDIRS, '/pkg/demo/lib')
  await applyEnv(app, { lock })

  const proc = pid => app.query('procs', { query: 'get', arguments: { pid } })
  /** @type {any} */ let p
  const touched = await packagesHydrated(names, async () => {
    p = await execOnOs(app, { name: 'dev', argv: ['python3', '-c', 'import demo, sys; print(demo.ANSWER, sys.path[-1])'], pid: 'py',
      tty: { cols: 80, rows: 24 }, cwd: '/mnt' })
    // Its slices, as the Desktop's scheduler wakes them
    for (let slice = 0; slice < 40 && (p?.status === 'yielded' || p?.status === 'ready'); slice++) {
      const c = p.pendingContinuation
      const fence = { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId }
      const updates = [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: { pid: 'py', fence } } }]
      const operationId = 'wake.' + createHash('sha256').update(JSON.stringify(['py', fence, p.stateRoot ?? null])).digest('hex')
      const done = await (await app.submit({ operationId, attest: true, updates })).materialized()
      assert.equal(done.outcome, 'accepted', done.rejectionCode)
      await app.sync()
      p = await proc('py')
    }
  })
  assert.equal(p.status, 'exited', JSON.stringify({ status: p.status, stderr: p.stderr }))
  assert.equal(p.stdout.replace(/\r/gu, ''), '42 /pkg/demo/lib\n', p.stderr)
  assert.deepEqual(others(touched, imageLibraries()), [], 'image packages off the path: ' + JSON.stringify(touched))
  assert.ok(touched.python3 <= 2, 'python3 hydrated at most twice: ' + JSON.stringify(touched))
})

test('a shell run of python3 touches only the shell and what is on its path', gate, async t => {
  const { app, names } = await imageOs(t)
  /** @type {any} */ let run
  const touched = await packagesHydrated(names, async () => {
    run = await runOnOs(app, { name: 'dev', cmd: 'python3 -c "import sys; print(sys.path[-1])"' })
  })
  assert.equal(run.result?.exitCode, 0, run.result?.stderr)
  assert.deepEqual(others(touched, ['sh', ...imageLibraries()]), [], 'image packages off the path: ' + JSON.stringify(touched))
})
