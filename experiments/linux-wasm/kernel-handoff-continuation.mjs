#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fixed actual-kernel handoff experiment. Consumes the preceding verified wait
// fixture; it is not a generally admitted snapshot or a production scheduler.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--steps', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-handoff-continuation.mjs --work PATH [--steps 4]')
  assert.equal(options[flag], undefined, `Duplicate option ${flag}`)
  options[flag] = value
}
assert.ok(options['--work'], 'Run kernel-wait-continuation.mjs first, then provide its --work directory')
const steps = Number(options['--steps'] ?? 4)
assert.ok(Number.isInteger(steps) && steps >= 1 && steps <= 4, 'Steps must be from 1 through 4')
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
  })
  process.stdout.write(child.stdout ?? '')
  process.stderr.write(child.stderr ?? '')
  if (child.error) process.stderr.write(`Kernel handoff watchdog: ${child.error.message}\n`)
  process.exit(child.status ?? 1)
}

const work = resolve(options['--work'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const stringify = (value, space) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { bigint: String(item) } : item, space)
const parse = value => JSON.parse(value, (_key, item) => item?.bigint !== undefined ? BigInt(item.bigint) : item)
const clone = value => parse(stringify(value))
const page = 65_536
const maximumPages = 0xffff
const maxImageBytes = 64 * 1024 * 1024
const maxHostCalls = 100_000
// Pinned wasm32 thread_info: four 32-bit words precede running_cpu. The
// task_bootstrap_args starts with task*. These are audited fixture ABI offsets.
const runningCpuOffset = 16
const auditedKernelHash = 'eb32452d41c9c4389fcfdebe7dc1f8abc397e0cf8153f0f3c80c4b64d8bd77a2'
const reportFile = join(work, `kernel-handoff-${steps}-result.json`)
let phase = 'fixture binding'
let lastObservation
const completed = []

try {
  const expected = parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), 'wait-observed-result.json'), 'utf8'))
  assert.equal(expected.status, 'passed')
  assert.equal(expected.kernelSha256, auditedKernelHash)
  assert.equal(hash(await readFile(join(work, 'kernel-build/vmlinux.wasm'))), auditedKernelHash)
  const bytes = new Uint8Array(await readFile(join(work, 'kernel-wait-asyncify.wasm')))
  assert.equal(hash(bytes), expected.transformedSha256, 'Run the pinned wait experiment to rebuild its exact transform')
  const seedText = (await readFile(join(work, 'kernel-wait-first-checkpoint.json'), 'utf8')).trimEnd()
  assert.equal(hash(seedText), expected.firstCheckpointHash, 'The first wait must match the preceding executable fixture')
  const seed = parse(seedText)
  assert.equal(seed.programHash, expected.transformedSha256)
  const module = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(module)
  const exported = WebAssembly.Module.exports(module)
  const globals = exported.filter(item => item.name.startsWith('chronolog_wait_saved_global_')).map(item => item.name)
  const originalGlobals = exported.filter(item => item.name.startsWith('chronolog_wait_original_global_')).map((item, index) => ({
    name: item.name, internal: expected.originalGlobalsAtWait[index][0],
  }))
  const clock = expected.clock
  const stackBytes = Buffer.from(seed.stack, 'base64').length
  assert.deepEqual(seed.globals.map(([name]) => name), globals)

  const initialMemory = Buffer.from(seed.memory, 'base64')
  const bootTaskAddress = expected.originalGlobalsAtWait.find(([name]) => name === 'current_task')[1]
  const initialHost = clone(seed.host)
  const initialWait = initialHost.pending
  delete initialHost.pending
  initialHost.dispatches = 0
  const initial = stringify({
    format: 'chronolog-linux-handoff-probe/v1', programHash: expected.transformedSha256,
    inputWaitHash: expected.firstCheckpointHash, memory: seed.memory, host: initialHost,
    tasks: seed.host.workers.map((entry, id) => ({
      id, entry, taskAddress: id === 0 ? bootTaskAddress : initialMemory.readUInt32LE(entry.arg >>> 0),
      started: id === 0, pending: id === 0 ? initialWait : null, completion: null,
      globals: id === 0 ? seed.globals : null, stack: id === 0 ? seed.stack : null,
    })),
  })

  function createMachine(snapshotText) {
    const snapshot = parse(snapshotText)
    assert.equal(snapshot.format, 'chronolog-linux-handoff-probe/v1')
    assert.equal(snapshot.programHash, expected.transformedSha256)
    assert.equal(snapshot.inputWaitHash, expected.firstCheckpointHash)
    const memoryBytes = Buffer.from(snapshot.memory, 'base64')
    assert.ok(memoryBytes.length <= maxImageBytes && memoryBytes.length % page === 0)
    const memory = new WebAssembly.Memory({ initial: memoryBytes.length / page, maximum: maximumPages, shared: true })
    const host = snapshot.host
    const tasks = snapshot.tasks.map(task => ({ ...task, instance: undefined, suspended: false }))
    const trace = event => {
      assert.ok(++host.hostCalls <= maxHostCalls, 'Fixture host-operation limit exceeded')
      host.trace.push(event)
    }
    const clockNow = () => clock.epochNs + host.clockReads * clock.incrementPerReadNs + host.clockAdvanceNs
    const address = (offset, pointer, width) => {
      const effective = (offset >>> 0) + (pointer >>> 0)
      if (effective % width !== 0 || effective > memory.buffer.byteLength - width) {
        throw new WebAssembly.RuntimeError('Invalid atomic address')
      }
      return effective
    }
    const word = pointer => new DataView(memory.buffer).getInt32(address(0, pointer, 4), true)
    const unsignedWord = pointer => word(pointer) >>> 0
    const ownership = () => tasks.map(task => ({ id: task.id, taskAddress: task.taskAddress,
      runningCpu: word(task.taskAddress + runningCpuOffset), started: task.started,
      pending: clone(task.pending), completion: clone(task.completion) }))
    const select = () => {
      const owned = ownership().filter(task => task.runningCpu === 0)
      assert.equal(owned.length, 1, 'The fixture requires exactly one kernel-selected CPU owner')
      return tasks[owned[0].id]
    }
    const observe = () => ({
      memoryHash: hash(new Uint8Array(memory.buffer)), memoryBytes: memory.buffer.byteLength,
      ownership: ownership(), clockReads: host.clockReads, dispatches: host.dispatches,
      tasks: tasks.map(task => ({ id: task.id, taskAddress: task.taskAddress, entry: task.entry,
        globals: task.instance ? originalGlobals.map(({ name, internal }) => [internal, task.instance.exports[name].value]) : null,
        pending: clone(task.pending), completion: clone(task.completion) })),
      traceTail: clone(host.trace.slice(-20)),
    })

    function instantiate(task) {
      assert.equal(task.instance, undefined)
      const wait = (width, offset, pointer, value, timeoutNs) => {
        const at = address(offset, pointer, width)
        if (task.instance?.exports.asyncify_get_state() === 2) {
          assert.ok(task.pending && task.completion, 'Parked task lacks a completed notification')
          assert.equal(task.completion.token, task.pending.token)
          assert.deepEqual([width, at, value, timeoutNs], [task.pending.width, task.pending.address, task.pending.expected, task.pending.timeoutNs])
          trace({ kind: 'wait-completed', taskId: task.id, token: task.pending.token,
            completion: clone(task.completion), result: 0 })
          task.pending = null
          task.completion = null
          task.instance.exports.asyncify_stop_rewind()
          return 0
        }
        const actual = width === 4 ? Atomics.load(new Int32Array(memory.buffer, at, 1), 0)
          : Atomics.load(new BigInt64Array(memory.buffer, at, 1), 0)
        if (actual !== value) { trace({ kind: 'wait-immediate', taskId: task.id, width, address: at, expected: value, timeoutNs, result: 1 }); return 1 }
        if (timeoutNs === 0n) { trace({ kind: 'wait-immediate', taskId: task.id, width, address: at, expected: value, timeoutNs, result: 2 }); return 2 }
        assert.ok(task.instance, 'The audited constructor cannot wait on fresh initialized memory')
        assert.equal(task.pending, null)
        task.pending = { token: ++host.waitSerial, width, address: at, expected: value, timeoutNs,
          deadlineNs: timeoutNs < 0n ? null : clockNow() + timeoutNs }
        trace({ kind: 'wait-entered', taskId: task.id, ...task.pending })
        const stack = task.instance.exports.chronolog_wait_control_stack
        new Uint8Array(stack.buffer).fill(0)
        const view = new DataView(stack.buffer)
        view.setUint32(0, 8, true); view.setUint32(4, stack.buffer.byteLength, true)
        task.suspended = true
        task.instance.exports.asyncify_start_unwind(0)
        return 0
      }
      const hostImports = {
        env: { memory },
        chronolog_wait_probe: {
          wait32: (offset, pointer, value, timeout) => wait(4, offset, pointer, value, timeout),
          wait64: (offset, pointer, value, timeout) => wait(8, offset, pointer, value, timeout),
          notify: (offset, pointer, count) => {
            const at = address(offset, pointer, 4)
            if (!task.instance) return 0 // Constructor normalization; no application operation.
            const waiters = tasks.filter(other => other.pending?.address === at && other.completion === null)
              .sort((a, b) => a.pending.token - b.pending.token).slice(0, count >>> 0)
            for (const other of waiters) {
              other.completion = { kind: 'kernel-notification', token: other.pending.token, notifierTaskId: task.id }
            }
            trace({ kind: 'notify', taskId: task.id, address: at, count: count >>> 0,
              woken: waiters.length, waitTokens: waiters.map(other => other.pending.token) })
            return waiters.length
          },
        },
      }
      const perform = (name, args) => {
        const [a, b, c, d, e] = args
        switch (name) {
          case 'kernel.get_now_nsec': host.clockReads++; return clockNow()
          case 'kernel.return_address': return 0
          case 'kernel.boot_console_write': host.console.push(Buffer.from(new Uint8Array(memory.buffer, a >>> 0, b >>> 0)).toString('base64')); return undefined
          case 'kernel.boot_console_close': host.console.push('closed'); return undefined
          case 'kernel.spawn_worker': {
            assert.equal(e, 0, 'This fixture does not admit a user address space')
            const entry = { fn: a, arg: b, name: new TextDecoder().decode(new Uint8Array(memory.buffer, c >>> 0, d >>> 0)), userMemory: e }
            const next = { id: tasks.length, entry, taskAddress: unsignedWord(b >>> 0),
              started: false, pending: null, completion: null, globals: null, stack: null, instance: undefined, suspended: false }
            tasks.push(next)
            host.workers.push(entry)
            return 0
          }
          default: throw new Error(`Unsupported actual-kernel host operation: ${name}`)
        }
      }
      for (const item of imports) {
        if (item.kind !== 'function' || item.module === 'chronolog_wait_probe') continue
        hostImports[item.module] ??= {}
        const name = `${item.module}.${item.name}`
        hostImports[item.module][item.name] = (...args) => {
          assert.ok(task.instance, 'The audited initializer has no host-service calls')
          const value = perform(name, args)
          trace({ kind: 'host-call', taskId: task.id, name, args, value: value ?? null })
          return value
        }
      }
      task.instance = new WebAssembly.Instance(module, hostImports)
    }

    // Every started context is independently reconstructed before restoring the
    // one shared image. Constructors run to normalized passive-segment state.
    for (const task of tasks) if (task.started) instantiate(task)
    new Uint8Array(memory.buffer).set(memoryBytes)
    for (const task of tasks) {
      if (!task.started) continue
      assert.deepEqual(task.globals.map(([name]) => name), globals)
      for (const [name, value] of task.globals) task.instance.exports[name].value = value
      const stack = Buffer.from(task.stack, 'base64')
      assert.equal(stack.length, stackBytes)
      new Uint8Array(task.instance.exports.chronolog_wait_control_stack.buffer).set(stack)
    }
    const capture = () => stringify({
      format: 'chronolog-linux-handoff-probe/v1', programHash: expected.transformedSha256,
      inputWaitHash: expected.firstCheckpointHash, memory: Buffer.from(new Uint8Array(memory.buffer)).toString('base64'), host,
      tasks: tasks.map(task => ({ id: task.id, entry: task.entry, taskAddress: task.taskAddress, started: task.started,
        pending: task.pending, completion: task.completion,
        globals: task.started ? globals.map(name => [name, task.instance.exports[name].value]) : null,
        stack: task.started ? Buffer.from(new Uint8Array(task.instance.exports.chronolog_wait_control_stack.buffer)).toString('base64') : null,
      })),
    })
    return {
      selected: () => select().id,
      snapshot: capture,
      run(taskId = select().id) {
        const selected = select()
        assert.equal(taskId, selected.id, 'Dispatch must honor the kernel-selected CPU owner')
        const before = ownership()
        if (!selected.started) { instantiate(selected); selected.started = true }
        else {
          assert.ok(selected.pending && selected.completion, 'The selected parked task requires a kernel notification')
          selected.instance.exports.asyncify_start_rewind(0)
        }
        selected.suspended = false
        trace({ kind: 'dispatch', taskId, taskAddress: selected.taskAddress, sequence: ++host.dispatches })
        try { selected.instance.exports.__indirect_function_table.get(selected.entry.fn >>> 0)(selected.entry.arg) }
        catch (error) { lastObservation = observe(); throw error }
        assert.ok(selected.suspended, 'A selected task returned without a portable wait')
        selected.instance.exports.asyncify_stop_unwind()
        assert.ok(memory.buffer.byteLength <= maxImageBytes)
        const observation = observe()
        lastObservation = observation
        const nextSnapshot = capture()
        return { taskId, before, observation, snapshot: nextSnapshot, snapshotHash: hash(nextSnapshot) }
      },
    }
  }

  phase = 'kernel ownership fence'
  const machine = createMachine(initial)
  assert.equal(machine.selected(), 1)
  const before = machine.snapshot()
  assert.throws(() => machine.run(0), /kernel-selected CPU owner/)
  assert.equal(machine.snapshot(), before, 'Rejected dispatch must not mutate the machine')
  let predecessor = before
  let missingNotificationRejected = false
  for (let step = 0; step < steps; step++) {
    phase = `actual kernel handoff ${step + 1}`
    const predecessorState = parse(predecessor)
    const selectedId = machine.selected()
    if (predecessorState.tasks[selectedId].started) {
      const missing = clone(predecessorState)
      missing.tasks[selectedId].completion = null
      assert.throws(() => createMachine(stringify(missing)).run(), /requires a kernel notification/)
      missingNotificationRejected = true
    }
    const live = machine.run()
    const fresh = createMachine(predecessor).run()
    assert.deepEqual(fresh, live, 'All task-private states and shared memory must survive fresh restoration')
    completed.push({ step: step + 1, taskId: live.taskId, taskAddress: live.observation.tasks[live.taskId].taskAddress,
      before: live.before, after: live.observation.ownership, snapshotHash: live.snapshotHash,
      memoryBytes: live.observation.memoryBytes, startedTasks: live.observation.tasks.filter(task => task.globals !== null).length })
    predecessor = live.snapshot
  }
  if (steps === 4) {
    assert.deepEqual(completed.map(item => item.taskId), [1, 2, 3, 1])
    assert.equal(missingNotificationRejected, true)
  }
  await writeFile(join(work, `kernel-handoff-${steps}-checkpoint.json`), predecessor + '\n')
  const result = {
    format: 'chronolog-linux-handoff-continuation-probe-result/v1', status: 'passed',
    kernelSha256: auditedKernelHash, transformedSha256: expected.transformedSha256, inputWaitHash: expected.firstCheckpointHash,
    recipeSha256: hash(await readFile(fileURLToPath(import.meta.url))), steps, clock, maxHostCalls, maxImageBytes,
    completed, result: lastObservation,
    checks: {
      actualKernelSelectedChildren: true, sharedKernelMemory: true, allStartedPrivateInstancesCaptured: true,
      freshMachineRestoreAcrossHandoff: true, retainedInstanceEquivalence: true, wrongOwnerDispatchRejectedAtomically: true,
      kernelNotificationStateCaptured: completed.some(item => item.after.some(task => task.completion !== null)),
      parkedTaskResumed: completed.some(item => item.before[item.taskId].started), missingNotificationRejected,
      realBrowserWorkers: false, userProcessExecution: false,
      nativeAtomicWaitOracle: false, generalTimeoutScheduling: false, automaticInstructionFuel: false,
      untrustedSnapshotAdmission: false, acceptedDerivationProfile: false,
    },
  }
  await writeFile(reportFile, stringify(result, 2) + '\n')
  process.stdout.write(stringify(result, 2) + '\n')
} catch (error) {
  const result = {
    format: 'chronolog-linux-handoff-continuation-probe-result/v1', status: 'blocked', phase,
    kernelSha256: auditedKernelHash, error: error instanceof Error ? error.message : String(error), completed, observation: lastObservation,
  }
  await writeFile(reportFile, stringify(result, 2) + '\n')
  process.stderr.write(stringify(result, 2) + '\n')
  process.exitCode = 1
}
