// The kernel run ledger (kernel-runs.ts): the process tree records each notebook cell run's fact,
// signer, source and reply digest, so a cell's provenance is read from signed facts and never from
// the notebook document. The proc-tree reducer runs here as plain JS, its component stubbed (a
// kernel that answers each request line in the same fold, or in a later step when it yields).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { KERNEL_RUNS_KEPT, kernelRunOf, noteKernelRuns, replyText } from '../packages/wasm-os/src/kernel-runs.ts'
import { encodeKernelRequest } from '../packages/wasm-os/src/notebook-kernel.ts'
import { externalizeOutputs, inlineOutputs } from '../packages/wasm-os/src/notebook-outputs.ts'
import { present } from './present.ts'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const src = resolve(import.meta.dirname, '../packages/wasm-os/src')
const href = (name: string) => pathToFileURL(resolve(src, name)).href
const frame = (body: unknown) => '\x1echronolog-kernel/1 ' + JSON.stringify(body) + '\n'
const ADA = 'a'.repeat(64), BO = 'b'.repeat(64)
const F1 = '1'.repeat(64), F2 = '2'.repeat(64)

// The reducer with its builtins stubbed: a component whose `deliver` of a request line prints the
// reply at once, unless the source is `slow` (it yields; the next `step` prints it)
Object.assign(globalThis, {
  __procTreeStubs: {
    sha256,
    component: {
      reduce(state: { procs?: Record<string, { pid: string, status: string, stdout: string, deltaFact?: string, stdoutDelta?: string, yielded?: { id: string, cell: string, source: string } | null }> } | null, tx: { factId: string, payload: { action: string, pid: string, data?: string } }) {
        const { action, pid } = tx.payload
        const procs = { ...(state?.procs ?? {}) }
        if (action === 'spawn') procs[pid] = { pid, status: 'waiting', stdout: '' }
        else if (action === 'deliver' || action === 'step') {
          const proc = { pid, status: 'waiting', stdout: '', ...procs[pid], deltaFact: tx.factId, stdoutDelta: '' }
          const request = action === 'deliver' ? JSON.parse(tx.payload.data!) as { id: string, cell: string, source: string } : proc.yielded
          if (request && (request.source !== 'slow' || action === 'step')) {
            const outputs = [{ output_type: 'stream', name: 'stdout', text: request.source.toUpperCase() + '\n' }]
            proc.stdoutDelta = frame({ type: 'execute_reply', id: request.id, cell: request.cell, status: 'ok', execution_count: 1, outputs })
            proc.yielded = null
          } else proc.yielded = request
          proc.stdout += proc.stdoutDelta
          procs[pid] = proc
        }
        return { ok: true, state: { ...state, procs }, events: [] }
      },
      query: () => null,
      describe: () => ({ commands: [], queries: [] }),
    },
  },
})
const source = stripTypeScriptTypes(readFileSync(resolve(src, 'proc-tree-topic.ts'), 'utf8'), { mode: 'strip' })
  .replace("import { procTreeComponent as component } from 'chronolog/proc-tree'", 'const { component } = globalThis.__procTreeStubs')
  .replace("import { componentProgram } from 'chronolog/reducer'", 'const componentProgram = program => program')
  .replace("import { get as prollyGet } from 'chronolog:prolly'", 'const prollyGet = () => null')
  .replace("import { canonicalJson, sha256 } from 'chronolog:crypto'", 'const { sha256 } = globalThis.__procTreeStubs; const canonicalJson = JSON.stringify')
  .replace(/from '\.\/([\w-]+\.ts)'/gu, (_, name: string) => `from '${href(name)}'`)
assert.ok(!source.includes("from 'chronolog/proc-tree'") && source.includes(href('kernel-runs.ts')), 'the reducer loads with its builtins stubbed')
const { default: procTree } = await import(`data:text/javascript,${encodeURIComponent(source)}`)

const ctx = { can: () => true, config: {}, topic: () => null }
let op = 0
function fold(state: Record<string, unknown>, payload: Record<string, unknown>, { author = ADA, factId = 'fact-' + (op + 1) }: { author?: string, factId?: string } = {}) {
  op += 1
  const result = procTree.reduce(state, { opId: 'op-' + op, factId, author, authorTimestampMs: 1000 + op, operationId: 'kernel.' + op,
    payload, updates: [{ topic: 'proc-tree/nb-1' }], updateIndex: 0 }, ctx)
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.state
}
const run = (state: Record<string, unknown>, id: string, cell: string, text: string, who?: { author?: string, factId?: string }) => fold(state, { action: 'deliver', pid: 'nb-1', kind: 'stdin', step: true,
  data: encodeKernelRequest({ id, cell, source: text }) }, who)
const reply = (text: string) => sha256(replyText([{ output_type: 'stream', name: 'stdout', text }]))

test('watches of processes that are gone make room for others', () => {
  const proc = (pid: string, status: string) => ({ pid, status, incarnation: 1, owner: ADA, ownerKey: ADA, permissions: {} })
  const cursors = (pid: string) => Object.fromEntries(Array.from({ length: 256 }, (_, i) => [sha256(pid + i), { pid, incarnation: 1, sequence: 0, digest: sha256('d') }]))
  const procs = { live: proc('live', 'waiting'), gone: proc('gone', 'exited') }
  const command = { action: 'watch', pid: 'live', subject: 'vfs', prefix: '/', incarnation: 1, sequence: -1, digest: sha256('now') }
  const watch = (held: string) => procTree.reduce({ procs, watchCursors: cursors(held) }, { opId: 'o', factId: 'f', author: ADA, authorTimestampMs: 1000, operationId: 'w',
    payload: command, updates: [{ topic: 'proc-tree/nb-1' }], updateIndex: 0 }, ctx)
  assert.equal(watch('live').code, 'proc:watch_limit')
  const made = watch('gone')
  assert.equal(made.ok, true, JSON.stringify(made))
  assert.deepEqual(Object.values(made.state.watchCursors), [{ pid: 'live', incarnation: 1, sequence: 0, digest: sha256('now') }])
})

test('the process tree records each cell run: its fact, signer, source and reply digest, from the signed facts alone', () => {
  let state = fold({}, { action: 'spawn', pid: 'nb-1' })
  state = run(state, 'r1', 'c1', 'hello', { author: ADA, factId: F1 })
  const first = kernelRunOf(state.procs['nb-1'], 'r1')
  assert.deepEqual({ ...first, at: undefined, operation: undefined },
    { id: 'r1', cell: 'c1', source: sha256('hello'), fact: F1, author: ADA, reply: reply('HELLO\n'), count: 1, status: 'ok', at: undefined, operation: undefined },
    "the run's own fact and signer, and the digest of the reply it printed")

  // A run that yields records its reply on the step that prints it, and keeps its signer
  state = run(state, 'r2', 'c2', 'slow', { author: BO, factId: F2 })
  assert.equal(present(kernelRunOf(state.procs['nb-1'], 'r2')).reply, undefined, 'no reply yet')
  state = fold(state, { action: 'step', pid: 'nb-1' }, { author: ADA })
  const slow = present(kernelRunOf(state.procs['nb-1'], 'r2'))
  assert.deepEqual([slow.author, slow.fact, slow.reply], [BO, F2, reply('SLOW\n')], 'the step that finishes the run records its reply')
  assert.equal(present(kernelRunOf(state.procs['nb-1'], 'r1')).reply, reply('HELLO\n'), 'a later step does not touch an answered run')

  // Input that is not a run is not recorded
  const before = state.procs['nb-1'].kernelRuns
  state = fold(state, { action: 'deliver', pid: 'nb-1', kind: 'stdin', data: '{"op":"execute","id":"x","cell":"../bad","source":"a"}\n' })
  assert.equal(state.procs['nb-1'].kernelRuns, before, 'a request with an invalid cell is no run')
})

test("a cell's outputs compare with its run's digest: an honest run matches, stored plots included; a forged output does not", async () => {
  const plot = Buffer.alloc(12 * 1024, 7).toString('base64')
  const outputs = [
    { output_type: 'stream', name: 'stdout', text: ['a\n', 'b\n'] },
    { output_type: 'display_data', data: { 'image/png': plot, 'text/plain': '<Figure 1>' }, metadata: {} },
    { output_type: 'display_data', data: { 'image/png': plot }, metadata: {} },
    { output_type: 'execute_result', execution_count: 2, data: { 'text/plain': '2' }, metadata: {} },
  ]
  const recorded = sha256(replyText(outputs))
  // As the cell keeps them: plots on the drive, read back in before comparing
  const drive = new Map()
  const { outputs: kept, files } = await externalizeOutputs(outputs)
  for (const file of files) drive.set(file.path, file.bytes)
  assert.equal(present(present(kept[2]).data)['text/plain'], 'Image', 'a plot with no text gets a placeholder')
  const shown = await inlineOutputs(kept, async path => drive.get(path) ?? null)
  assert.equal(sha256(replyText(shown)), recorded, "an honest cell's outputs match its run")
  const respelled = structuredClone(shown).map(output => output.output_type === 'stream' ? { ...output, text: (output.text as string[]).join('') } : output)
  assert.equal(sha256(replyText(respelled)), recorded, 'one output spelled as lines or as one text is the same output')

  const forged = structuredClone(shown)
  present(forged[0]).text = 'a\nc\n'
  assert.notEqual(sha256(replyText(forged)), recorded, 'a changed stream is not the run')
  const swapped = structuredClone(shown)
  present(present(swapped[1]).data)['image/png'] = Buffer.alloc(12 * 1024, 8).toString('base64')
  assert.notEqual(sha256(replyText(swapped)), recorded, 'another plot is not the run')
  const extra = [...structuredClone(shown), { output_type: 'stream', name: 'stdout', text: 'x' }]
  assert.notEqual(sha256(replyText(extra)), recorded, 'an added output is not the run')
})

test('the ledger stays bounded, and a reply another write printed is not taken for this run', () => {
  let proc: { pid: string, stdout: string, kernelRuns?: ReturnType<typeof noteKernelRuns>['kernelRuns'] } = { pid: 'p', stdout: '' }
  for (let i = 0; i <= KERNEL_RUNS_KEPT; i++) {
    proc = noteKernelRuns(proc, { factId: 'f' + i, author: ADA }, { action: 'deliver', kind: 'stdin', data: encodeKernelRequest({ id: 'r' + i, cell: 'c', source: '' }) }, sha256)
  }
  assert.equal(proc.kernelRuns?.length, KERNEL_RUNS_KEPT)
  const stale = { ...proc, deltaFact: 'other', stdoutDelta: frame({ type: 'execute_reply', id: 'r' + KERNEL_RUNS_KEPT, outputs: [] }) }
  assert.equal(noteKernelRuns(stale, { factId: 'f-next', author: BO }, { action: 'step' }, sha256), stale)
})
