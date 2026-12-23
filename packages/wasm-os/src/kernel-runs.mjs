// SPDX-License-Identifier: MIT
// The kernel run ledger: what the proc-tree reducer records of each notebook cell run, so a cell's
// provenance is read from the signed facts and never from the notebook document.
//
// A run is a stdin delivery of a chronolog-kernel/1 request line ({id, op: 'execute', cell,
// source}). The fold that delivers it notes the run's fact, its author, the cell and a digest of
// the source; the fold that prints its execute_reply (the same fact, or a later step) notes a digest
// of the reply's outputs. Every replica folds the same facts, so every replica keeps the same
// ledger. A Desktop compares a cell's outputs with the reply digest of the run the cell names.
//
// No imports: the reducer bundles this file (proc-tree.mjs putProcTreeProgram) with its own
// sha256 (`chronolog:crypto`); the Desktop uses it with WebCrypto. Both hash the UTF-8 of
// `replyText(outputs)`.

/** Runs kept per kernel process, oldest dropped first. */
export const KERNEL_RUNS_KEPT = 128

/** @typedef {import('./notebook-outputs.mjs').NotebookOutput} NotebookOutput */
/**
 * What the ledger keeps of one run.
 * @typedef {object} KernelRun
 * @property {string} id
 * @property {string} cell
 * @property {string} source digest
 * @property {string} fact
 * @property {string | null} operation
 * @property {string} author
 * @property {number | null} at
 * @property {string} [reply] digest of the reply's outputs, once printed
 * @property {number | null} [count]
 * @property {'ok' | 'error'} [status]
 * @property {string} [replyRef] in place of those three, for a reply too long for the process's record: the blob
 *   of what the kernel printed (`stdoutDeltaRef`), which a reducer cannot read
 */
/** @typedef {(text: string) => string} Sha256Hex */

const BINARY_IMAGES = ['image/png', 'image/jpeg', 'image/gif']
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const multiline = (/** @type {unknown} */ value) => Array.isArray(value) ? value.map(String).join('') : typeof value === 'string' ? value : ''

/** JSON with sorted keys and no undefined members: one spelling for one value. */
/** @param {unknown} value @returns {string} */
export function canonicalText(value) {
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined ? 'null' : canonicalText(item)).join(',') + ']'
  if (!record(value)) return JSON.stringify(value ?? null)
  return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => JSON.stringify(key) + ':' + canonicalText(value[key])).join(',') + '}'
}

// One output as the notebook document keeps it (ipynb-lens.mjs normalizeOutput): a reply and the
// cell that shows it spell the same output the same way. A cell's stored plots are read back in
// (notebook-outputs.mjs inlineOutputs) before it is compared.
/** @param {unknown} output */
function normalizedOutput(output) {
  if (!record(output)) return null
  const type = output.output_type
  if (type === 'stream') return { output_type: type, name: output.name === 'stderr' ? 'stderr' : 'stdout', text: multiline(output.text) }
  if (type === 'error') return { output_type: type, ename: String(output.ename ?? ''), evalue: String(output.evalue ?? ''),
    traceback: Array.isArray(output.traceback) ? output.traceback.map(String) : [] }
  if (type !== 'display_data' && type !== 'execute_result') return null
  /** @type {Record<string, unknown>} */
  const data = {}
  for (const [mime, value] of Object.entries(record(output.data) ? output.data : {}))
    data[mime] = mime === 'application/json' || /\+json$/u.test(mime) ? value : multiline(value)
  // A stored plot's placeholder (notebook-outputs.mjs externalizeOutputs) is not part of the reply
  if (data['text/plain'] === 'Image') delete data['text/plain']
  // and a plot read back is base64 without line breaks
  for (const mime of BINARY_IMAGES) if (typeof data[mime] === 'string') data[mime] = /** @type {string} */ (data[mime]).replace(/\s/gu, '')
  return { output_type: type, data, metadata: record(output.metadata) ? output.metadata : {},
    ...(type === 'execute_result' && { execution_count: Number.isSafeInteger(output.execution_count) ? output.execution_count : null }) }
}

/** The text whose sha256 is a reply's digest. */
export const replyText = (/** @type {unknown} */ outputs) => canonicalText((Array.isArray(outputs) ? outputs : []).map(normalizedOutput).filter(Boolean))

// The JSON objects among `text`'s lines that start with `prefix` (a stdin request: none; a reply frame: the protocol mark).
function lines(/** @type {unknown} */ text, prefix = '') {
  /** @type {Record<string, unknown>[]} */
  const out = []
  for (const line of String(text).split('\n')) {
    if (!line.startsWith(prefix + '{')) continue
    try {
      const value = JSON.parse(line.slice(prefix.length))
      if (record(value)) out.push(value)
    } catch { /* not a frame */ }
  }
  return out
}
// notebook-kernel.mjs MARK: the kernel driver writes its frames after it; a cell's own prints are streams inside them
const FRAME_MARK = '\x1echronolog-kernel/1 '

const runId = (/** @type {unknown} */ id) => typeof id === 'string' && id.length > 0 && id.length <= 128
const cellId = (/** @type {unknown} */ cell) => typeof cell === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(cell)

/**
 * `proc` after `tx` with its ledger brought up to date (the same object when nothing changed).
 * `payload` is the proc-tree command (`deliver`, `step`, …) and `sha256(text)` a lowercase hex digest.
 *
 * @template {Partial<import('./shapes.mjs').ProcRecord>} P
 * @param {P} proc
 * @param {Partial<Pick<import('./shapes.mjs').ReducerTx, 'factId' | 'opId' | 'operationId' | 'author' | 'authorTimestampMs'>>} tx
 * @param {{ action?: string, kind?: string, data?: unknown } | null | undefined} payload
 * @param {Sha256Hex} sha256
 * @returns {P}
 */
export function noteKernelRuns(proc, tx, payload, sha256) {
  if (!record(proc)) return proc
  let runs = /** @type {KernelRun[]} */ (Array.isArray(proc.kernelRuns) ? proc.kernelRuns : [])
  let changed = false
  if (payload?.action === 'deliver' && payload.kind === 'stdin' && typeof payload.data === 'string') {
    for (const request of lines(payload.data)) {
      if (request.op !== 'execute' || !runId(request.id) || !cellId(request.cell) || typeof request.source !== 'string') continue
      const run = { id: /** @type {string} */ (request.id), cell: /** @type {string} */ (request.cell), source: sha256(request.source),
        fact: /** @type {string} */ (tx.factId ?? tx.opId), operation: tx.operationId ?? null, author: /** @type {string} */ (tx.author), at: tx.authorTimestampMs ?? null }
      runs = [...runs.filter(item => item.id !== request.id), run]
      changed = true
    }
  }
  const open = (/** @type {KernelRun} */ run) => run.reply === undefined && run.replyRef === undefined
  if (runs.some(open) && typeof proc.stdoutDelta === 'string' && proc.deltaOp === tx.opId) {
    for (const frame of lines(proc.stdoutDelta, FRAME_MARK)) {
      if (frame.type !== 'execute_reply' || !Array.isArray(frame.outputs)) continue
      const at = runs.findIndex(run => run.id === frame.id && open(run))
      if (at < 0) continue
      runs = runs.map((run, i) => i === at ? { ...run, reply: sha256(replyText(frame.outputs)),
        count: Number.isSafeInteger(frame.execution_count) ? /** @type {number} */ (frame.execution_count) : null, status: /** @type {'ok' | 'error'} */ (frame.status === 'ok' ? 'ok' : 'error') } : run)
      changed = true
    }
    const ref = proc.stdoutDeltaRef
    if (ref !== undefined && proc.status === 'waiting' && (proc.waitReason === 'stdin' || proc.waitReason === 'input') && runs.some(open)) {
      runs = runs.map(run => open(run) ? { ...run, replyRef: ref } : run)
      changed = true
    }
  }
  return changed ? { ...proc, kernelRuns: runs.slice(-KERNEL_RUNS_KEPT) } : proc
}

/** @typedef {{ kernelRuns?: unknown } | null | undefined} LedgerHolder a process as the tree shows it */
const ledger = (/** @type {LedgerHolder} */ proc) => /** @type {KernelRun[]} */ (Array.isArray(proc?.kernelRuns) ? proc.kernelRuns : [])
/** The ledger entry of run `id` on `proc`, or null. */
export const kernelRunOf = (/** @type {LedgerHolder} */ proc, /** @type {string} */ id) => ledger(proc).find(run => run.id === id) ?? null
/** The newest run on `proc` whose reply is recorded, or null. */
export const lastKernelRun = (/** @type {LedgerHolder} */ proc) => ledger(proc).findLast(run => run.reply !== undefined) ?? null
