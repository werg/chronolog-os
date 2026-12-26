// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('Tree-sitter syntax, outlines, exact capture ranges and structural source edits', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const wasmBytes = readFileSync(new URL('../packages/wasm-os-tools/artifacts/tree-sitter.wasm', import.meta.url))
  await installOsPackage(app, { name: 'dev', pkgName: 'tree-sitter', wasmBytes })
  const run = async (cmd: string, stdin: string | null = null, code = 0) => {
    const op = await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd, stdin })
    assert.equal(op.result?.exitCode, code, [cmd, op.code, op.result?.stderr].join(' '))
    return op.result
  }

  const py = '# café\nclass Task:\n    def before(self):\n        return "before"\n'
  await run('mkdir work && cat > work/example.py', py)
  const symbols = JSON.parse((await run('cd work && tree-sitter outline example.py')).stdout)
  assert.deepEqual(symbols.map((s: { capture: string, text: string }) => [s.capture, s.text]), [['class', 'Task'], ['function', 'before']])
  assert.deepEqual(symbols[1].start, [2, 8])
  assert.equal(symbols[1].startByte, Buffer.byteLength(py.slice(0, py.indexOf('before'))))
  assert.equal(symbols[1].endByte - symbols[1].startByte, 6)
  const query = "tree-sitter query '(function_definition name: (identifier) @name)' work/example.py"
  const hits = JSON.parse((await run(query)).stdout)
  assert.equal(hits[0].capture, 'name')
  assert.equal(hits[0].text, 'before')
  await run(query + ' --where before --replace after > work/updated.py')
  assert.equal((await run('cat work/updated.py')).stdout, py.replace('before', 'after'))
  assert.equal((await run('cat work/example.py')).stdout, py)
  assert.match((await run('tree-sitter parse work/updated.py')).stdout, /function_definition/u)
  const examples: [lang: string, source: string, outline: string[]][] = [
    ['rust', 'pub struct Point { x: u8 }\nimpl Point { pub fn value(&self) -> u8 { self.x } }', ['Point', 'value']],
    ['go', 'package main\ntype T int\nfunc sum() int { return 1 }\n', ['T', 'sum']],
    ['c', 'struct Pair {int x;}; int run(int n) { return n; }', ['Pair', 'run']],
    ['json', '{"label":"value"}', ['label']],
    ['javascript', 'const run = () => 1; class Widget {}', ['run', 'Widget']],
    ['typescript', 'interface Item { id: number }; function read(x: Item) { return x.id }', ['Item', 'read']],
  ]
  for (const [lang, source, expected] of examples) {
    const r = await run('tree-sitter outline --lang ' + lang + ' -', source)
    assert.deepEqual(JSON.parse(r.stdout).map((s: { text: string }) => s.text), expected, lang)
  }
  assert.deepEqual(JSON.parse((await run('tree-sitter check --lang rs', 'fn main() {}')).stdout), [])
  const errors = JSON.parse((await run('tree-sitter check --lang py', 'def bad(:', 1)).stdout)
  assert.ok(errors.length > 0 && errors[0].startByte >= 0)
  await run("tree-sitter query '(not_a_node) @a' work/example.py", null, 2)
  await run("tree-sitter query '(identifier) @a' --replace x --lang py", 'def bad(:', 2)
})
