// SPDX-License-Identifier: MIT
// A notebook cell's reply is one line of the kernel's stdout. One too long for a step's output (a
// plot) is only its end in the process's record; the notebook reads the whole line from the blob of
// what the step printed (`stdoutDeltaRef`), on every member's device.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import binaryen from 'binaryen'
import {
  LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity, generateEpochKey, groupEpoch,
} from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.ts'
import { kernelRunOf, replyText } from '../packages/wasm-os/src/kernel-runs.ts'
import { createKernelSession, kernelReply, kernelRunReply, procTreeKernelTransport, type KernelName, type KernelReply } from '../packages/wasm-os/src/notebook-kernel.ts'
import { stepOutputReader } from '../packages/wasm-os/src/run-output.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import { quickSettlement, type DeriveOptions } from './helpers.ts'
import { present } from './present.ts'

const MARK = '\x1echronolog-kernel/1 '
const SIZES = [100_000, 200_000, 1000]
const MEMORY = 8 << 20
const hex = (text: string) => [...new TextEncoder().encode(text)].map(b => '\\' + b.toString(16).padStart(2, '0')).join('')

/** A kernel without Python: it answers each request line with a reply that holds a "plot" of the next of SIZES. */
function stubKernel() {
  const ready = MARK + '{"type":"ready","implementation":"stub","python":"0"}\n'
  const before = MARK + '{"type":"execute_reply","status":"ok","execution_count":1,"outputs":[{"output_type":"display_data","metadata":{},"data":{"image/png":"'
  const after = '"}}],'
  // The request's own fields end the reply, as in lazy-replicas.test.ts.
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "chronolog_proc" "await_input" (func $input (param i32) (result i32)))
    (memory (export "memory") 16 128)
    (data (i32.const 1024) "${hex(ready)}") (data (i32.const 2048) "${hex(before)}") (data (i32.const 3072) "${hex(after)}")
    (data (i32.const 64) "${SIZES.map(n => [0, 8, 16, 24].map(s => '\\' + (n >> s & 255).toString(16).padStart(2, '0')).join('')).join('')}")
    (func $write (param $at i32) (param $length i32)
      (i32.store (i32.const 0) (local.get $at)) (i32.store (i32.const 4) (local.get $length))
      (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8))))
    (func (export "_start") (local $n i32)
      (memory.fill (i32.const 65536) (i32.const 65) (i32.const 200000))
      (call $write (i32.const 1024) (i32.const ${ready.length}))
      (loop $next
        (loop $wait (br_if $wait (i32.eqz (call $input (i32.const 0)))))
        (i32.store (i32.const 16) (i32.const 8192)) (i32.store (i32.const 20) (i32.const 16384))
        (drop (call $read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
        (local.set $n (i32.load (i32.const 24)))
        (if (i32.gt_u (local.get $n) (i32.const 1)) (then
          (call $write (i32.const 2048) (i32.const ${before.length}))
          (call $write (i32.const 65536) (i32.load (i32.add (i32.const 64) (i32.mul (i32.const 4) (i32.load (i32.const 32))))))
          (call $write (i32.const 3072) (i32.const ${after.length}))
          (call $write (i32.const 8193) (i32.sub (local.get $n) (i32.const 1)))
          (i32.store (i32.const 32) (i32.add (i32.load (i32.const 32)) (i32.const 1)))
          (br $next))))))`)
  module.setFeatures(binaryen.Features.All)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

async function page(t: test.TestContext, visibility: 'public' | 'private') {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity(), bob = createLogIdentity()
  const group = 'a1'.repeat(32), key = generateEpochKey()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['procs'],
      ...(visibility === 'private' && { privacy: { content: { group } } }) }],
    ...(visibility === 'private' && { initialGroups: [groupEpoch(group, key)] }) })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })
  const open = async (identity: ReturnType<typeof createLogIdentity>, derive: DeriveOptions) => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, derive })
    t.after(() => app.close())
    if (visibility === 'private') app.session.setGroupKey(group, key)
    await app.sync()
    return app
  }
  // The stub computes little and writes much: running it again would be cheaper than sending that, and nobody would claim it
  const app = await open(alice, { policy: { mode: 'execute' }, attest: 'all', claimAnySize: true })
  const { descriptorRef } = await bindProcTree(app, { wasmBytes: stubKernel(), maxMemoryBytes: MEMORY, maxFuel: 50_000_000 })
  return { app, bob: () => open(bob, { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } }), descriptorRef }
}
const plot = (reply: KernelReply | null | undefined) => present(present(present(reply).outputs[0]).data)['image/png']
const kernelOf = (app: OsApp, descriptorRef: string) => createKernelSession({ window: 'nb', descriptorRef, cellFuel: 40_000_000,
  transport: procTreeKernelTransport(app, { simulate: input => app.simulate!(input) }) })

test('plots of 100 KB and 200 KB show, for who ran the cell and for another member', { timeout: 120_000 }, async t => {
  const { app, bob, descriptorRef } = await page(t, 'public')
  let named: KernelName | null = null
  for (const [i, size] of SIZES.entries()) {
    const run = await kernelOf(app, present(descriptorRef)).execute({ named, cell: 'c' + i, source: 'plot()', requestId: 'r' + i })
    named = run.kernel
    assert.equal(plot(run.reply), 'A'.repeat(size))
    const record = await app.query<{ stdoutDelta: string, stdoutDeltaBytes: number, stdoutDeltaRef?: string }>('procs', { query: 'get', arguments: { pid: named.pid } })
    const entry = present(kernelRunOf(record as unknown as Parameters<typeof kernelRunOf>[0], 'r' + i))
    if (size < 32_000) {
      // One that fits is in the record itself, and the ledger holds its digest.
      assert.deepEqual([record.stdoutDeltaRef, entry.replyRef], [undefined, undefined])
      assert.equal(entry.reply, createHash('sha256').update(replyText(present(run.reply).outputs)).digest('hex'))
      continue
    }
    assert.ok(record.stdoutDelta.length <= 32_768)
    assert.ok(record.stdoutDeltaBytes > size)
    assert.deepEqual([entry.reply, entry.replyRef], [undefined, record.stdoutDeltaRef], 'the ledger names the blob')
    // Another member has the claim and not the blob: it is fetched.
    const other = await bob()
    const seen = present(await procTreeKernelTransport(other).get(named.pid))
    assert.equal(plot(kernelReply(seen, 'r' + i)), 'A'.repeat(size))
    assert.equal(seen.stdoutDeltaRef, undefined)
    assert.equal(await kernelRunReply(entry, stepOutputReader(other)), createHash('sha256').update(replyText(present(run.reply).outputs)).digest('hex'))
    // Without the blob the person is told that the cell ran, and not to restart the kernel.
    assert.throws(() => kernelReply(record, 'r' + i), { code: 'kernel:long_reply' })
  }
})

test('the same on a private page, where every member runs the step itself', { timeout: 120_000 }, async t => {
  const { app, bob, descriptorRef } = await page(t, 'private')
  const run = await kernelOf(app, present(descriptorRef)).execute({ cell: 'c', source: 'plot()', requestId: 'r' })
  assert.equal(plot(run.reply), 'A'.repeat(present(SIZES[0])))
  const seen = present(await procTreeKernelTransport(await bob()).get(run.kernel.pid))
  assert.equal(plot(kernelReply(seen, 'r')), 'A'.repeat(present(SIZES[0])))
})
