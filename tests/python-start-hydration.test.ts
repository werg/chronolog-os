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
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createOs, jobDescriptors, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { execOnOs } from '../packages/wasm-os/src/jobs.ts'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.ts'
import { applyEnv, importLibraryTreeToCas, lockEnv } from '../packages/wasm-os/src/env.ts'
import type { OsConfig, OsRun, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { createOsTestSession } from './helpers.ts'
import { PYTHON_IMAGE_INDEX } from './job-helpers.ts'
import { present } from './present.ts'

// Every tree a device loads, by root, while `hydrated` is on: hydrated whole, or read node by node from its
// root. Each vendored package, and each of its entry points, may carry its own copy of the store class: the
// device's own is watched too (`watch(app.cas)`).
let hydrated: Map<string, Record<string, number>> | null = null
const watched = new Set()
const loads: Record<string, (wanted: string | string[]) => string[]> = {
  hydrateTree: root => [root as string],
  ensureLoaded: hash => [hash as string],
  ensureLoadedMany: hashes => hashes as string[],
}
function watch(store: object) {
  for (const [method, roots] of Object.entries(loads)) {
    let prototype: Record<string, unknown> | null = store as Record<string, unknown>
    while (prototype && !Object.hasOwn(prototype, method)) prototype = Object.getPrototypeOf(prototype)
    assert.ok(prototype, 'the store has ' + method)
    const load = prototype[method] as (...args: unknown[]) => unknown
    if (watched.has(load)) continue
    prototype[method] = function (this: unknown, wanted: string | string[], ...rest: unknown[]) {
      if (hydrated) for (const root of roots(wanted)) {
        const ways = hydrated.get(root) ?? {}
        ways[method] = (ways[method] ?? 0) + 1
        hydrated.set(root, ways)
      }
      return load.call(this, wanted, ...rest)
    }
    watched.add(prototype[method])
  }
}
for (const Store of [kernel.ContentAddressedStore, records.ContentAddressedStore]) watch(Store.prototype)

/** Each package's root: its manifest. A run that meets a package it does not hold gets all of them, alone, in one request. */
const manifests = new Set<string>()
/** The image's packages each node belongs to. */
async function packagesByNode(cas: kernel.ContentAddressedStore, image: Parameters<typeof kernel.readWasiImage>[1]) {
  const names = new Map<string, string[]>()
  for (const [name, ref] of Object.entries(await kernel.readWasiImage(cas, image))) {
    const root = ref.slice('cas:sha256-'.length)
    manifests.add(root)
    for (const node of await cas.reachable([root])) names.set(node, [...(names.get(node) ?? []), name])
  }
  return names
}
let ownership: Promise<Map<string, string[]>> | null = null

async function imageOs(t: test.TestContext) {
  // A host holding the image whole, and a device that fetches what it reads from it
  const shared = new MemoryBytesStore()
  const hostCas = new ContentAddressedStore({ store: shared }) as unknown as kernel.ContentAddressedStore // each vendored package declares its own copy of the class
  const root = await osImageRoot(hostCas)
  const imageNodes = await hostCas.reachable([root.ref.slice('cas:sha256-'.length)])
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    content: [contentInStore({ store: shared, whole: async hashes => hashes.map(hash => imageNodes.has(hash)) })] })
  const { app } = await createOsTestSession({ host })
  t.after(() => app.close())
  watch(app.cas)
  await createOs(app, { name: 'dev', image: root.ref })
  return { app, names: await (ownership ??= packagesByNode(hostCas, root.image)) }
}

/**
 * What `run` loaded of the image's packages: per load, the packages it belongs to and how often it was asked for in one
 * way. A node read alone and its tree loaded after it are two ways, and in each the device asks its own store first and
 * again when the log has given it: so 2 is once. `manifest`: the package's root, which came with the others and without what it names.
 */
type LoadedPackage = { packages: string[], count: number, manifest?: boolean }
async function packagesHydrated(names: Map<string, string[]>, run: () => Promise<void>): Promise<LoadedPackage[]> {
  const seen: Map<string, Record<string, number>> = hydrated = new Map()
  try {
    await run()
  } finally {
    hydrated = null
  }
  return [...seen].filter(([node]) => names.has(node)).map(([node, ways]) => ({ packages: present(names.get(node)), count: Math.max(...Object.values(ways)),
    ...(manifests.has(node) && Object.keys(ways).every(way => way === 'ensureLoadedMany') ? { manifest: true } : {}) }))
}

const gate = { timeout: 600_000 }
/** What a start may touch besides python3: the image's own libraries, on its path by its .pth. */
const imageLibraries = () => JSON.parse(readFileSync(PYTHON_IMAGE_INDEX, 'utf8')).libraries.map((lib: { name: string }) => lib.name) as string[]
const others = (touched: LoadedPackage[], allowed: string[]) => touched.filter(load => !(load.manifest && load.count <= 2) && !load.packages.some(name => name === 'python3' || allowed.includes(name)))
const ofPython = (touched: LoadedPackage[]) => touched.filter(load => load.packages.includes('python3'))

test('a Python job starts on the image\'s python3 and the library its lock names, and touches no other package', gate, async t => {
  const { app, names } = await imageOs(t)
  const config = present(present(app.session.authority).latest().registers.bindings.get('os/dev')).config
  await bindProcTree(app, { descriptors: jobDescriptors(config as OsConfig) })
  // A library the environment mounts, at /pkg/demo/lib, named by its lock
  const demo = await importLibraryTreeToCas(app.cas, { name: 'demo', files: { 'demo.py': 'ANSWER = 42\n' } })
  const lock = await lockEnv({ format: 'chronolog-env/v1', packages: { demo: demo.ref } }, { cas: app.cas })
  assert.ok(lock.policy)
  assert.ok(lock.policy)
  assert.ok(lock.policy.env)
  assert.equal(lock.policy.env.CHRONOLOG_PYTHON_LIBDIRS, '/pkg/demo/lib')
  await applyEnv(app, { lock })

  const proc = (pid: string) => app.query('procs', { query: 'get', arguments: { pid } }) as Promise<ProcRecord | null>
  let final: ProcRecord | null = null
  const touched = await packagesHydrated(names, async () => {
    let p: ProcRecord | null = await execOnOs(app, { name: 'dev', argv: ['python3', '-c', 'import demo, sys; print(demo.ANSWER, sys.path[-1])'], pid: 'py',
      tty: { cols: 80, rows: 24 }, cwd: '/mnt' }) as ProcRecord
    // Its slices, as the Desktop's scheduler wakes them
    for (let slice = 0; slice < 40 && (p?.status === 'yielded' || p?.status === 'ready'); slice++) {
      const c: NonNullable<ProcRecord['pendingContinuation']> = present(p.pendingContinuation)
      const fence: { incarnation: unknown, expectedCheckpointRoot: unknown, consumedStepId: unknown } = { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId }
      const updates = [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: { pid: 'py', fence } } }]
      const operationId: string = 'wake.' + createHash('sha256').update(JSON.stringify(['py', fence, p.stateRoot ?? null])).digest('hex')
      const done: { outcome: string, rejectionCode?: string | null } = await (await app.submit({ operationId, attest: true, updates })).materialized()
      assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
      await app.sync()
      p = await proc('py')
    }
    final = p
  })
  const ended = present(final as ProcRecord | null)
  assert.equal(ended.status, 'exited', JSON.stringify({ status: ended.status, stderr: ended.stderr }))
  assert.equal(ended.stdout.replace(/\r/gu, ''), '42 /pkg/demo/lib\n', ended.stderr)
  assert.deepEqual(others(touched, imageLibraries()), [], 'image packages off the path: ' + JSON.stringify(touched))
  assert.ok(ofPython(touched).length > 0, 'the start loads python3: ' + JSON.stringify(touched))
  assert.ok(touched.every(load => load.count <= 2), 'nothing of the image is loaded again: ' + JSON.stringify(touched))
})

test('a shell run of python3 touches only the shell and what is on its path', gate, async t => {
  const { app, names } = await imageOs(t)
   let run: OsRun | null = null
  const touched = await packagesHydrated(names, async () => {
    run = await runOnOs(app, { name: 'dev', cmd: 'python3 -c "import sys; print(sys.path[-1])"' })
  })
  const doneRun = present(run as OsRun | null)
  assert.equal(doneRun.result?.exitCode, 0, doneRun.result?.stderr)
  assert.ok(ofPython(touched).length > 0, 'the run loads python3: ' + JSON.stringify(touched))
  assert.deepEqual(others(touched, ['sh', ...imageLibraries()]), [], 'image packages off the path: ' + JSON.stringify(touched))
})
