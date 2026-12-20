// The image pins the one-shot builds of its interpreter and of every extension module
// (python.json `builds`, the interpreter package's `tool.builds`). They are lazy references: no
// closure of the image carries them, and a device fetches a build only when a run takes it. A
// device that opens the OS and runs `python3 -c pass` takes the interpreter's build (it holds it
// afterwards) and fetches no extension module's build. (A device that verifies builds rebuilds a
// pinned one and compares: Chronolog's log-oneshot-builds.test.ts.)
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LogService, createLogIdentity } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { createOsTestSession } from './helpers.mjs'
import { PYTHON_IMAGE_INDEX, pythonImageMissing } from './job-helpers.mjs'

const index = pythonImageMissing ? null : JSON.parse(readFileSync(PYTHON_IMAGE_INDEX, 'utf8'))
const gate = {
  timeout: 600_000,
  skip: pythonImageMissing || (index.builds === undefined &&
    'build the Python image with its one-shot builds: node scripts/build-python-image.mjs --from <image> --wheelhouse <wheelhouse>'),
}

/** A host holding the image whole, and a device that fetches what it reads from it. */
async function imageOs(t) {
  const shared = new MemoryBytesStore()
  const hostCas = new ContentAddressedStore({ store: shared })
  const root = await osImageRoot(hostCas)
  const imageNodes = await hostCas.reachable([root.ref.slice('cas:sha256-'.length)])
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    sharedContent: { store: shared, holdsWhole: async hash => imageNodes.has(hash) } })
  const { app } = await createOsTestSession({ host })
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: root.ref })
  return { app, hostCas, imageNodes, root }
}

const programs = () => Object.entries(index.builds.programs)
const held = async (cas, root) => (await cas.get(root, 'public')) !== null

test('the image\'s builds are on the host, named by its root for a host to hold, but in no closure of the image', gate, async t => {
  const { hostCas, imageNodes, root } = await imageOs(t)
  assert.ok(programs().some(([, p]) => p.lowering === 'side'), 'no extension module build')
  // The root names them for a host to hold beside it, sorted and once each. Since the default
  // coding tools pin pre-instrumented builds too (os.mjs defaultCodingPackages), the Python image's
  // builds are a subset of the root's, and every build the root names obeys the same rule.
  assert.deepEqual(root.builds, [...new Set(root.builds)].sort())
  const named = new Set(root.builds)
  for (const [key, program] of programs()) {
    assert.ok(named.has(program.root), `${key}: ${program.source} not named by the root`)
    assert.ok(await held(hostCas, program.root), `${key}: ${program.source} not stored`)
    assert.ok(!imageNodes.has(program.root), `${key}: ${program.source} in the image's closure`)
  }
  for (const build of root.builds) {
    assert.ok(await held(hostCas, build), `pinned build ${build} not stored`)
    assert.ok(!imageNodes.has(build), `pinned build ${build} in the image's closure`)
  }
})

test('python3 -c pass takes the interpreter\'s pinned build and fetches no extension module\'s', gate, async t => {
  const { app } = await imageOs(t)
  const run = await runOnOs(app, { name: 'dev', cmd: 'python3 -c pass' })
  assert.equal(run.result?.exitCode, 0, run.result?.stderr)
  const [, main] = programs().find(([, p]) => p.source === 'python3/bin/python3.wasm')
  assert.ok(await held(app.cas, main.root), 'the interpreter\'s build was not taken')
  const fetched = []
  for (const [, program] of programs()) {
    if (program.source.startsWith('python-wheels/') && await held(app.cas, program.root)) fetched.push(program.source)
  }
  assert.deepEqual(fetched, [])
})
