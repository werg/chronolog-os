#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Automatic interruption of the pinned real Linux + raw C machine.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from './kernel-auto-host.mjs'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--compiler', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-auto-continuation.mjs --work PATH --binaryen PATH --compiler PATH_TO_UPSTREAM_NATIVE_COMPILER_TS')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'] && options['--compiler'])
if (options['--child'] === undefined) {
  const stage = (mode, timeoutMs) => new Promise(resolveStage => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', mode], {
      stdio: 'inherit',
    })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.once('error', error => { clearTimeout(timer); process.stderr.write(`${mode}: ${error.message}\n`); resolveStage(1) })
    child.once('close', code => {
      clearTimeout(timer)
      if (timedOut) process.stderr.write(`Automatic probe ${mode} watchdog exceeded ${timeoutMs}ms\n`)
      resolveStage(code ?? 1)
    })
  })
  const prepared = await stage('prepare', 900_000)
  process.exit(prepared === 0 ? await stage('execute', 300_000) : prepared)
}
assert.ok(['prepare', 'execute'].includes(options['--child']))
const work = resolve(options['--work'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const resultFile = join(work, 'kernel-auto-continuation-result.json')
let phase = 'offline native metering and Asyncify transform'
let machine
try {
  const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'], {
    cacheOnly: options['--child'] === 'execute',
  })
  if (options['--child'] === 'prepare') {
    process.stdout.write('Offline native kernel and user preparation completed.\n')
    process.exit(0)
  }
  const original = new WebAssembly.Module(prepared.sourceKernel)
  const custom = name => {
    const found = WebAssembly.Module.customSections(original, name)
    assert.equal(found.length, 1)
    return new Uint8Array(found[0])
  }
  const { read_wasm_memories } = await import(pathToFileURL(join(work, 'runtime/kernel/dist/wasm_binary.js')).href)
  const { generate_devicetree } = await import(pathToFileURL(join(work, 'runtime/kernel/dist/devicetree.js')).href)
  const memoryTypes = read_wasm_memories(prepared.sourceKernel)
  const modulePages = Number(memoryTypes.imports[0].type.minimum)
  const initcpioAddress = modulePages * 65_536
  const maximumPages = 512
  const sections = JSON.parse(new TextDecoder().decode(custom('.linux.sections')))
  const boot = {
    initialPages: modulePages + Math.ceil(prepared.initcpio.length / 65_536), maximumPages,
    initcpioAddress, initcpio: prepared.initcpio, initramfs: custom('.linux.initramfs'), bootTaskAddress: 403520,
    guestSliceFuel: 64,
    clock: { epochNs: 1_000_000_000n, incrementPerReadNs: 1_000_000n },
    deviceTree: generate_devicetree({
      '#address-cells': 1, '#size-cells': 1,
      chosen: { 'rng-seed': new Uint8Array(64).fill(0x5a), bootargs: 'console=hvc0 rdinit=/init panic=-1',
        ncpus: 1, sections, 'linux,initrd-start': initcpioAddress, 'linux,initrd-end': initcpioAddress + prepared.initcpio.length },
      aliases: {}, memory: { device_type: 'memory', reg: [0, maximumPages * 65_536] },
      'reserved-memory': { '#address-cells': 1, '#size-cells': 1, ranges: undefined },
    }, { memory_reservations: [{ address: initcpioAddress, size: prepared.initcpio.length }] }),
  }
  const configuration = { programs: prepared.programs, boot }
  const hardCap = 1_000_000_000
  const finish = (target, schedule) => {
    machine = target
    for (let step = 0; step < 10_000; step++) {
      const next = target.advance({ maxFuel: hardCap, quantumFuel: schedule[step % schedule.length] })
      assert.notEqual(next.status, 'failed', next.error)
      assert.ok(next.fuelUsed <= hardCap)
      if (next.status === 'terminated') return next
    }
    throw new Error('Automatic transition search exceeded its bound')
  }
  phase = 'one shared-ledger reference transition'
  machine = createAutomaticUserMachine(configuration)
  const referenceOutcome = finish(machine, [hardCap])
  assert.equal(referenceOutcome.termination.reason, 0)
  const reference = machine.guestProjection()
  const referenceSnapshot = machine.snapshot()
  const referenceSummary = machine.summary()
  const trace = machine.trace()
  const parentCalls = trace.filter(event => event.kind === 'syscall-return' && event.taskId === 1)
  const cloned = parentCalls.filter(event => event.args[0] === 220)
  const waited = parentCalls.filter(event => event.args[0] === 260)
  assert.equal(cloned.length, 1); assert.equal(waited.length, 1)
  assert.equal(waited[0].result, cloned[0].result)
  assert.ok(parentCalls.some(event => event.args[0] === 172 && event.result === 1))
  assert.ok(parentCalls.some(event => event.args[0] === 0x7fffffff && event.result === -38))
  assert.ok(parentCalls.some(event => event.args[0] === 63 && event.result === 30))
  assert.ok(parentCalls.some(event => event.args[0] === 64 && event.result === 30))
  const final = parseUserProbe(referenceSnapshot)
  const parent = final.tasks[1]
  const child = final.tasks.find(task => task.id !== 1 && task.user !== null)
  assert.ok(child && child.user.memoryId !== parent.user.memoryId)
  const parentMemory = Buffer.from(final.memories.find(item => item.id === parent.user.memoryId).bytes, 'base64')
  const childMemory = Buffer.from(final.memories.find(item => item.id === child.user.memoryId).bytes, 'base64')
  assert.equal(parentMemory.readInt32LE(waited[0].args[2] >>> 0), 7 << 8)
  assert.equal(parentMemory.readInt32LE(1408), 17); assert.equal(childMemory.readInt32LE(1408), 99)
  const returned = trace.filter(event => event.kind === 'syscall-return')
  assert.equal(new Set(returned.map(event => event.frameId)).size, returned.length)
  assert.equal(BigInt(referenceOutcome.fuelUsed), reference.host.instructionFuel + reference.host.hostFuel)
  for (const taskId of [1, child.id]) {
    const slice = reference.host.userWork[taskId]
    assert.ok(slice.fuel > 0n && slice.slices >= 0n)
    assert.equal(slice.fuel, slice.slices * BigInt(boot.guestSliceFuel) + slice.remainder)
    assert.ok(slice.remainder >= 0n && slice.remainder < BigInt(boot.guestSliceFuel))
  }
  process.stdout.write(`Reference completed: ${referenceOutcome.fuelUsed} fuel, ${referenceSummary.dispatches} task dispatches\n`)

  const controls = []
  phase = 'comparing whole-machine budgets'
  for (const schedule of [[500_000], [1_000_003, 333_331, 777_779]]) {
    const varied = createAutomaticUserMachine(configuration)
    finish(varied, schedule)
    assert.deepEqual(varied.guestProjection(), reference, 'Machine budget changed guest or clock semantics')
    controls.push({ kind: 'budget-variation', schedule, summary: varied.summary(), snapshotHash: hash(varied.snapshot()) })
  }

  phase = 'repeating an identical automatic schedule'
  const repeated = createAutomaticUserMachine(configuration)
  finish(repeated, controls[0].schedule)
  assert.equal(hash(repeated.snapshot()), controls[0].snapshotHash, 'Identical schedules changed complete checkpoint bytes')

  const workOf = state => state.host.instructionFuel + state.host.hostFuel
  const assertFailed = (failed, outcome, pattern) => {
    assert.equal(outcome.status, 'failed'); assert.equal(outcome.successor, null)
    assert.match(outcome.error, pattern)
    assert.throws(() => failed.snapshot(), /AUTOMATIC_MACHINE_FAILED_NO_SUCCESSOR/)
  }
  const targetCut = (kind, absoluteFuel, inspect, negative, start) => {
    phase = `automatic ${kind} interruption and fresh reconstruction`
    const retained = createAutomaticUserMachine(configuration, start?.checkpoint)
    machine = retained
    const quantumFuel = absoluteFuel - (start ? Number(workOf(start.state)) : 0)
    const outcome = retained.advance({ maxFuel: hardCap, quantumFuel })
    assert.equal(outcome.status, 'suspended', outcome.error)
    inspect(outcome.stopped, retained)
    const checkpoint = retained.snapshot(), checkpointState = parseUserProbe(checkpoint)
    const restored = createAutomaticUserMachine(configuration, checkpoint)
    assert.equal(restored.snapshot(), checkpoint, 'Fresh construction changed the complete suspended state')
    assert.equal(restored.summary().liveControlBytes, retained.summary().liveControlBytes,
      'Retained and reconstructed control capacity differs after retirement')
    if (kind === 'ownership-transfer-window') {
      const changed = { ...configuration, programs: { ...prepared.programs,
        kernel: { ...prepared.programs.kernel, constructorFuelLimit: prepared.programs.kernel.constructorFuelLimit + 1 } } }
      assert.throws(() => createAutomaticUserMachine(changed, checkpoint), /AUTOMATIC_MACHINE_SNAPSHOT_BINDING/)
    }
    if (negative) negative(checkpoint, checkpointState)
    finish(retained, [777_779]); finish(restored, [777_779])
    assert.equal(restored.snapshot(), retained.snapshot(), 'Restored automatic continuation changed complete result bytes')
    assert.deepEqual(restored.guestProjection(), reference)
    controls.push({ kind, quantumFuel, stopped: outcome.stopped, checkpointHash: hash(checkpoint),
      finalSnapshotHash: hash(restored.snapshot()), userWorkAtCut: checkpointState.host.userWork })
    return { checkpoint, state: checkpointState }
  }

  // Exact reference work selects numeric budgets without an injected guest call.
  const ownerWords = new Map(final.tasks.map(task => [task.taskAddress + 16, task.id]))
  const handoff = trace.find(event => event.kind === 'notify' && ownerWords.has(event.address) &&
    ownerWords.get(event.address) !== event.taskId && event.count === 1)
  assert.ok(handoff)
  targetCut('ownership-transfer-window', Number(handoff.work), stopped => {
    assert.equal(stopped.module, 'kernel')
    assert.ok(stopped.ownerIds.length > 0 && !stopped.ownerIds.includes(stopped.taskId),
      'Cut missed the outgoing-invocation/incoming-owner window')
  }, checkpoint => {
    const omitted = parseUserProbe(checkpoint)
    omitted.host.activeInvocation = null
    const bad = createAutomaticUserMachine(configuration, stringifyUserProbe(omitted))
    assertFailed(bad, bad.advance({ maxFuel: hardCap, quantumFuel: 777_779 }), /lost its active invocation/)
  })
  const firstUserEntry = trace.find(event => event.kind === 'frame-enter' && event.taskId === 1 &&
    event.frame.descriptor.kind === 'user-entry')
  assert.ok(firstUserEntry)
  const userCut = targetCut('user-code', Number(firstUserEntry.work) + 1, stopped => {
    assert.equal(stopped.module, 'user'); assert.equal(stopped.taskId, 1)
  }, undefined)
  phase = 'rejecting a blocking user initializer in copied memory'
  const blockedInitializer = parseUserProbe(userCut.checkpoint)
  const initializerMemory = blockedInitializer.memories.find(item => item.id === blockedInitializer.tasks[1].user.memoryId)
  const initializerBytes = Buffer.from(initializerMemory.bytes, 'base64')
  initializerBytes.writeInt32LE(1, 1412)
  initializerMemory.bytes = initializerBytes.toString('base64')
  const cannotInitialize = createAutomaticUserMachine(configuration, stringifyUserProbe(blockedInitializer))
  assertFailed(cannotInitialize, cannotInitialize.advance({ maxFuel: hardCap, quantumFuel: hardCap }),
    /AUTOMATIC_USER_CONSTRUCTOR_WOULD_BLOCK/)
  const waitEntry = trace.find(event => event.kind === 'frame-enter' && event.taskId === 1 &&
    event.frame.descriptor.kind === 'syscall' && event.frame.descriptor.args[0] === 260)
  assert.ok(waitEntry)
  targetCut('kernel-user-kernel-reentry', Number(waitEntry.work) + 1, (stopped, retained) => {
    assert.equal(stopped.module, 'kernel')
    assert.deepEqual(stopped.active, ['kernel', 'user', 'kernel'])
    assert.equal(retained.trace().filter(event => event.kind === 'syscall-return' && event.taskId === 1 && event.args[0] === 260).length, 0)
  }, checkpoint => {
    const omitted = parseUserProbe(checkpoint)
    omitted.tasks[1].frames.pop()
    const bad = createAutomaticUserMachine(configuration, stringifyUserProbe(omitted))
    assertFailed(bad, bad.advance({ maxFuel: hardCap, quantumFuel: 777_779 }), /Missing resumable host frame/)
  }, userCut)
  targetCut('post-child-retirement', Number(waited[0].work) + 1, (_stopped, retained) => {
    assert.equal(retained.summary().tasks[child.id].status, 'halted')
  }, undefined, userCut)

  phase = 'hard cap across reentry and copied clone contexts'
  const cloneEntry = trace.find(event => event.kind === 'frame-enter' && event.taskId === 1 &&
    event.frame.descriptor.kind === 'syscall' && event.frame.descriptor.args[0] === 220)
  assert.ok(cloneEntry)
  const beforeClone = createAutomaticUserMachine(configuration, userCut.checkpoint)
  assert.equal(beforeClone.advance({ maxFuel: hardCap, quantumFuel: Number(cloneEntry.work - workOf(userCut.state)) + 1 }).status, 'suspended')
  const cloneCheckpoint = beforeClone.snapshot(), cloneState = parseUserProbe(cloneCheckpoint)
  for (const [kind, checkpoint, state, taskId] of [
    ['reentrant-cap', userCut.checkpoint, userCut.state, 1],
    ['clone-context-cap', cloneCheckpoint, cloneState, child.id],
  ]) {
    const entered = trace.find(event => event.kind === 'frame-enter' && event.taskId === taskId &&
      event.frame.descriptor.kind === 'syscall' && event.work > workOf(state))
    assert.ok(entered)
    const target = trace.find(event => event.kind === 'host-call' && event.taskId === taskId &&
      event.name === 'kernel.get_now_nsec' && event.work > entered.work)
    assert.ok(target)
    const maxFuel = Number(target.work - workOf(state)) - 1
    assert.ok(maxFuel > 0)
    const failed = createAutomaticUserMachine(configuration, checkpoint)
    const outcome = failed.advance({ maxFuel, quantumFuel: maxFuel })
    assertFailed(failed, outcome, /AUTOMATIC_MACHINE_FUEL_EXHAUSTED/)
    assert.ok(failed.trace().some(event => event.kind === 'frame-enter' && event.taskId === taskId &&
      event.frame.descriptor.kind === 'syscall'), 'Failure must occur after the selected actual reentry')
    controls.push({ kind, maxFuel, error: outcome.error, successor: outcome.successor })
  }

  const result = {
    format: 'chronolog-native-automatic-continuation-probe-result/v1', status: 'passed',
    programManifest: prepared.manifest, recipeSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    hostAdapterSha256: hash(await readFile(new URL('./kernel-auto-host.mjs', import.meta.url))),
    deviceTreeSha256: hash(boot.deviceTree), boot: { maximumPages, guestSliceFuel: boot.guestSliceFuel, clock: boot.clock },
    reference: referenceSummary, referenceSnapshotHash: hash(referenceSnapshot), guestProjectionHash: hash(stringifyUserProbe(reference)),
    controls,
    accounting: { ledger: 'canonical original instruction charges plus listed semantic host operations and byte copies/allocations',
      userSlice: 'user instruction charges only, including original user constructors; no guest scheduling injected',
      separateBoundedOverhead: 'Asyncify unwind/rewind, private buffer clearing, initial provisioning, reconstruction, hashing and serialization',
      memoryGrow: 'canonical one-instruction cost; provisioning separately limited by fixed aggregate capacities' },
    checks: { realLinuxAndC: true, automaticWholeMachineStops: true, sharedInstructionAndHostCap: true,
      budgetIndependentGuestState: true, persistedUserSlices: true, syntheticGuestScheduling: false,
      sameScheduleCompleteBytes: true, freshInstancesAtAutomaticStops: true,
      outgoingInvocationPreserved: true, omittedInvocationOrHostFrameRejected: true,
      capAcrossReentryAndClone: true, hardFailurePublishesNoSuccessor: true,
      constructorPolicyBound: true, retiredCapacityMatchesFreshRestore: true,
      blockingUserInitializerRejected: true,
      untrustedSnapshotAdmission: false, acceptedDerivationProfile: false },
  }
  await writeFile(resultFile, stringifyUserProbe(result, 2) + '\n')
  process.stdout.write(stringifyUserProbe(result, 2) + '\n')
} catch (error) {
  const result = { format: 'chronolog-native-automatic-continuation-probe-result/v1', status: 'blocked', phase,
    error: error instanceof Error ? error.message : String(error), state: machine?.summary() }
  await writeFile(resultFile, stringifyUserProbe(result, 2) + '\n')
  process.stderr.write(stringifyUserProbe(result, 2) + '\n')
  process.exitCode = 1
}
