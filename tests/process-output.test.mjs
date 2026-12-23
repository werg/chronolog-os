// What a process printed, followed from record to record (packages/wasm-os/src/run-output.mjs). A
// record holds all of it until that is too long, then the end of it and the whole length.
import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanStart, followOutput, OUTPUT_NOT_KEPT, readStepOutput } from '../packages/wasm-os/src/run-output.mjs'
import { isCleanKernelTemplate, kernelReady, kernelReply } from '../packages/wasm-os/src/notebook-kernel.mjs'

const KEPT = 32_768
/** The record of a process that printed `bytes`, as Chronolog keeps it. */
function record(/** @type {string | Uint8Array} */ printed, kept = KEPT, tty = /** @type {{ raw?: boolean } | null} */ (null)) {
  const bytes = typeof printed === 'string' ? new TextEncoder().encode(printed) : printed
  const stdout = new TextDecoder().decode(bytes)
  if (stdout.length <= kept) return { stdout, tty }
  const at = stdout.length - kept
  return { stdout: stdout.slice(/[\udc00-\udfff]/u.test(stdout[at]) ? at + 1 : at), stdoutBytes: bytes.length, tty }
}
const lines = (/** @type {number} */ from, /** @type {number} */ to) => Array.from({ length: to - from }, (_, i) => `line ${from + i} – ünï 🖥\r\n`).join('')

test('a text that slides is followed as one that grows', () => {
  const all = lines(0, 6000)
  let /** @type {ReturnType<typeof followOutput> | null} */ seen = null, shown = ''
  // Steps of uneven length, across the point where the record begins to keep only the end
  for (let end = 0, step = 0; end < all.length; step++) {
    end = Math.min(all.length, end + 700 + step * 137)
    if (/[\udc00-\udfff]/u.test(all[end] ?? '')) end++
    seen = followOutput(seen, record(all.slice(0, end), step % 5 === 4 ? KEPT / 2 : KEPT))
    assert.ok(!seen.restart && !seen.missing)
    assert.equal(seen.text, shown.slice(seen.dropped) + seen.added)
    shown += seen.added
    assert.equal(shown, all.slice(0, end))
  }
})

test('one line over and over is told from its length', () => {
  const first = followOutput(null, record('y\n'.repeat(40_000)))
  assert.equal(followOutput(first, record('y\n'.repeat(40_003))).added, 'y\ny\ny\n')
})

test('bytes that are no text are still not shown again', () => {
  let state = 7
  const noise = Uint8Array.from({ length: 90_000 }, (_, i) => { state = (state * 48271) % 2147483647; return i % 97 === 0 ? 0xff : 97 + state % 23 })
  const first = followOutput(null, record(noise.subarray(0, 30_000)))
  const second = followOutput(first, record(noise.subarray(0, 40_000)))
  assert.equal(first.added + second.added, record(noise.subarray(0, 40_000), 1e6).stdout)
  const third = followOutput(second, record(noise.subarray(0, 41_000)))
  assert.equal(second.added + third.added, new TextDecoder().decode(noise.subarray(0, 41_000)).slice(first.added.length))
})

test('missing output is said once, where it is missing', () => {
  const late = followOutput(null, record(lines(0, 5000)))
  assert.ok(late.missing && late.text.startsWith(`${OUTPUT_NOT_KEPT}\r\n`))
  assert.equal(followOutput(late, record(lines(0, 5001))).text, late.text + lines(5000, 5001))

  const before = followOutput(null, record('$ make\r\n')), after = followOutput(before, record('$ make\r\n' + lines(0, 5000)))
  assert.ok(after.missing && !after.restart)
  assert.ok(after.text.startsWith(`$ make\r\n\r\n${OUTPUT_NOT_KEPT}\r\n`) && after.text.endsWith(lines(4999, 5000)))
  // Exactly as much as is kept: nothing is missing
  const x = followOutput(null, record('a'.repeat(100))), y = followOutput(x, record('a'.repeat(100) + 'b'.repeat(KEPT)))
  assert.deepEqual([y.missing, y.added], [false, 'b'.repeat(KEPT)])
  // A full-screen program's screen gets no line of ours
  assert.ok(!followOutput(null, record(lines(0, 5000), KEPT, { raw: true })).text.includes(OUTPUT_NOT_KEPT))
})

test('another history starts over, and a preview taken back leaves what was read before', () => {
  const all = lines(0, 5000), live = followOutput(followOutput(null, record(all.slice(0, 20_000))), record(all.slice(0, 40_000)))
  const preview = followOutput(live, record(all.slice(0, 40_000) + 'typed'))
  const back = followOutput(preview, record(all.slice(0, 40_000)))
  assert.deepEqual([back.text, back.restart], [all.slice(0, 40_000), true])
  const other = followOutput(live, record(lines(20_000, 21_700)))
  assert.ok(other.restart && other.text.startsWith(OUTPUT_NOT_KEPT))
  assert.deepEqual(followOutput(live, record('$ ')).text, '$ ')
})

test('a control sequence cut in two does not reach the screen', () => {
  for (const [cut, shown] of [['[31mred', 'red'], ['8;5;12mblue', 'blue'], ['?25hcursor', 'cursor'], [' title\x07text', 'text'], ['itle\x1b\\text', 'text'], ['(Bplain', 'plain'],
    ['plain \x1b[1mbold', 'plain \x1b[1mbold'], ['word\nnext', 'word\nnext'], ['\x1b[2J', '\x1b[2J']]) assert.equal(cleanStart(cut), shown)
})

test('a step cut short is read from its blob', async () => {
  const bytes = new TextEncoder().encode('all of it'), ref = /** @type {const} */ (`cas:sha256-${'a'.repeat(64)}`)
  const app = { content: { get: async (/** @type {string} */ hash) => hash === 'a'.repeat(64) ? bytes : null } }
  assert.equal(await readStepOutput(/** @type {any} */ (app), { stdoutDelta: 'of it', stdoutDeltaRef: ref }), 'all of it')
  assert.equal(await readStepOutput(/** @type {any} */ (app), { stdoutDelta: 'short' }), 'short')
  // An attached session does not say whether content is sealed: the domains of its log do
  const asked = /** @type {unknown[]} */ ([])
  const attached = { genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: { group: 'g' } } }, { domain: 'open', privacy: { content: 'public' } }] },
    content: { get: async (/** @type {unknown} */ target) => { asked.push(target); return bytes } } }
  for (const domain of ['os', 'open', undefined]) await readStepOutput(/** @type {any} */ (attached), { stdoutDeltaRef: ref }, { domain })
  const sealed = { visibility: 'private', hash: 'a'.repeat(64) }
  assert.deepEqual(asked, [sealed, 'a'.repeat(64), sealed])
})

test('a kernel that printed more than its record keeps still answers', () => {
  const frame = (/** @type {object} */ value) => `\x1echronolog-kernel/1 ${JSON.stringify(value)}\n`
  const waiting = /** @type {const} */ ({ pid: 'k', status: 'waiting', waitReason: 'stdin' })
  const reply = frame({ type: 'execute_reply', id: 'r', cell: 'c', status: 'ok', execution_count: 9, outputs: [] })
  const kernel = /** @type {any} */ ({ ...waiting, stdout: reply, stdoutBytes: 90_000, stdoutDelta: reply })
  assert.ok(kernelReady(kernel), 'its ready line is no longer in the record')
  assert.equal(isCleanKernelTemplate(kernel), false)
  assert.equal(kernelReply(kernel, 'r').executionCount, 9)
  assert.equal(kernelReady(/** @type {any} */ ({ ...waiting, stdout: 'booting' })), null)
  assert.throws(() => kernelReply(/** @type {any} */ ({ ...kernel, stdoutDelta: 'AAAA"}\n', stdoutDeltaRef: 'cas:sha256-' + 'a'.repeat(64) }), 'r'), { code: 'kernel:long_reply' })
})
