// The image pins the one-shot builds of its interpreter and of every extension module
// (python.json `builds`, the interpreter package's `tool.builds`). They are lazy references: no
// closure of the image carries them, and a device fetches a build only when a run takes it. A
// device that opens the OS and runs `python3 -c pass` takes the interpreter's build (it holds it
// afterwards) and fetches no extension module's build. (A device that verifies builds rebuilds a
// pinned one and compares: Chronolog's log-oneshot-builds.test.ts.)
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LogService, createLogIdentity } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createOs, imageToolBuildSources, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { createOsTestSession } from './helpers.mjs'
import { PYTHON_IMAGE_INDEX } from './job-helpers.mjs'
import { present } from './present.mjs'

const index = JSON.parse(readFileSync(PYTHON_IMAGE_INDEX, 'utf8'))
assert.ok(index.builds, 'build the Python image with its one-shot builds: node scripts/build-python-image.mjs --from <image> --wheelhouse <wheelhouse>')
const gate = { timeout: 600_000 }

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
  // The root names them for a host to hold beside it. Besides them it pins only the coding tools'
  // and Clang's prebuilt builds (tool-builds.json, made at pack time), which preparation pins
  // without storing (a host stores them: storeOsImageBuilds).
  const toolPath = join(PREINSTALLED_DIR, 'tool-builds.json')
  const tools = existsSync(toolPath) ? JSON.parse(readFileSync(toolPath, 'utf8')).programs : {}
  const toolRoots = new Set(Object.values(tools).map(p => p.root))
  assert.deepEqual(root.builds.filter(build => !toolRoots.has(build)), [...new Set(programs().map(([, p]) => p.root))].sort(),
    'the image pins the Python image\'s builds and, besides them, only prebuilt tool builds')
  const sources = await imageToolBuildSources()
  /** The roots a run in the base profile may take: one program's builds for two profiles can be the same bytes. */
  const taken = new Set()
  for (const p of Object.values(tools)) {
    const source = sources.find(s => s.name === p.tool)
    const current = source !== undefined && createHash('sha256').update(source.bytes).digest('hex') === p.sourceHash &&
      source.maxMemoryBytes === p.maxMemoryBytes
    // The base profile runs the coding tools unlowered; Clang's both ways
    if (current && (p.tool.startsWith('clang/') || p.lowering === 'none')) taken.add(p.root)
  }
  assert.deepEqual(root.builds.filter(build => toolRoots.has(build)), [...taken].sort(), 'the tool builds pinned are those of the tools\' bytes and this profile')
  for (const build of taken) assert.equal(await held(hostCas, build), false, `${build}: preparation stored a prebuilt tool build`)
  for (const [key, program] of programs()) {
    assert.ok(await held(hostCas, program.root), `${key}: ${program.source} not stored`)
    assert.ok(!imageNodes.has(program.root), `${key}: ${program.source} in the image's closure`)
  }
})

test('python3 -c pass takes the interpreter\'s pinned build and fetches no extension module\'s', gate, async t => {
  const { app } = await imageOs(t)
  const run = await runOnOs(app, { name: 'dev', cmd: 'python3 -c pass' })
  assert.equal(run.result?.exitCode, 0, run.result?.stderr)
  const [, main] = present(programs().find(([, p]) => p.source === 'python3/bin/python3.wasm'))
  assert.ok(await held(app.cas, main.root), 'the interpreter\'s build was not taken')
  const fetched = []
  for (const [, program] of programs()) {
    if (program.source.startsWith('python-wheels/') && await held(app.cas, program.root)) fetched.push(program.source)
  }
  assert.deepEqual(fetched, [])
})
