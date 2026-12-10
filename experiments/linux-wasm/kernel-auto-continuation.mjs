#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Automatic interruption of the pinned real Linux + raw C machine.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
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
const stage = (mode, timeoutMs) => new Promise(resolveStage => {
  const child = spawn(process.execPath, [...process.execArgv.filter(flag => flag !== '--expose-gc'), '--expose-gc',
    fileURLToPath(import.meta.url), '--work', options['--work'], '--binaryen', options['--binaryen'],
    '--compiler', options['--compiler'], '--child', mode], { stdio: 'inherit' })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
  child.once('error', error => { clearTimeout(timer); process.stderr.write(`${mode}: ${error.message}\n`); resolveStage(1) })
  child.once('close', code => {
    clearTimeout(timer)
    if (timedOut) process.stderr.write(`Automatic probe ${mode} watchdog exceeded ${timeoutMs}ms\n`)
    resolveStage(code ?? 1)
  })
})
if (options['--child'] === undefined) {
  const prepared = await stage('prepare', 900_000)
  process.exit(prepared === 0 ? await stage('execute', 300_000) : prepared)
}
assert.ok(['prepare', 'execute'].includes(options['--child']))
// Direct use of the internal execute mode needs the same bounded-memory worker
// setup as the public two-stage command. Carry caller heap flags into that child.
if (options['--child'] === 'execute' && typeof global.gc !== 'function') process.exit(await stage('execute', 300_000))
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
  const configuration = await automaticUserConfiguration(prepared, work)
  const boot = configuration.boot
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
  const collect = () => { machine = undefined; global.gc() }
  const snapshotHash = target => hash(target.snapshot())
  const projectionHash = target => hash(stringifyUserProbe(target.guestProjection()))
  const workOf = state => state.host.instructionFuel + state.host.hostFuel
  const assertFailed = (failed, outcome, pattern) => {
    assert.equal(outcome.status, 'failed'); assert.equal(outcome.successor, null)
    assert.match(outcome.error, pattern)
    assert.throws(() => failed.snapshot(), /AUTOMATIC_MACHINE_FAILED_NO_SUCCESSOR/)
  }
  const fromCheckpoint = async seed => createAutomaticUserMachine(configuration,
    seed ? await readFile(seed.path, 'utf8') : undefined, seed?.hash)
  const saveCheckpoint = async (target, kind) => {
    const checkpoint = target.snapshot()
    const state = parseUserProbe(checkpoint)
    const path = join(work, `kernel-auto-${kind}-checkpoint.json`)
    await writeFile(path, checkpoint)
    // Retain only the selected small fields. Neither the full image string nor
    // its parsed memory records may escape this scope into the controls array.
    return { path, hash: hash(checkpoint), work: workOf(state), userWork: state.host.userWork,
      liveControlBytes: target.summary().liveControlBytes }
  }

  phase = 'one shared-ledger reference transition'
  const referenceData = (() => {
    const target = createAutomaticUserMachine(configuration)
    const outcome = finish(target, [hardCap])
    assert.equal(outcome.termination.reason, 0)
    const reference = target.guestProjection()
    const checkpoint = target.snapshot()
    const summary = target.summary()
    const trace = target.trace()
    const parentCalls = trace.filter(event => event.kind === 'syscall-return' && event.taskId === 1)
    const cloned = parentCalls.filter(event => event.args[0] === 220)
    const waited = parentCalls.filter(event => event.args[0] === 260)
    assert.equal(cloned.length, 1); assert.equal(waited.length, 1)
    assert.equal(waited[0].result, cloned[0].result)
    assert.ok(parentCalls.some(event => event.args[0] === 172 && event.result === 1))
    assert.ok(parentCalls.some(event => event.args[0] === 0x7fffffff && event.result === -38))
    assert.ok(parentCalls.some(event => event.args[0] === 63 && event.result === 30))
    assert.ok(parentCalls.some(event => event.args[0] === 64 && event.result === 30))
    const final = parseUserProbe(checkpoint)
    const parent = final.tasks[1]
    const child = final.tasks.find(task => task.id !== 1 && task.user !== null)
    assert.ok(child && child.user.memoryId !== parent.user.memoryId)
    const parentMemory = Buffer.from(final.memories.find(item => item.id === parent.user.memoryId).bytes, 'base64')
    const childMemory = Buffer.from(final.memories.find(item => item.id === child.user.memoryId).bytes, 'base64')
    assert.equal(parentMemory.readInt32LE(waited[0].args[2] >>> 0), 7 << 8)
    assert.equal(parentMemory.readInt32LE(1408), 17); assert.equal(childMemory.readInt32LE(1408), 99)
    const returned = trace.filter(event => event.kind === 'syscall-return')
    assert.equal(new Set(returned.map(event => event.frameId)).size, returned.length)
    assert.equal(BigInt(outcome.fuelUsed), reference.host.instructionFuel + reference.host.hostFuel)
    for (const taskId of [1, child.id]) {
      const slice = reference.host.userWork[taskId]
      assert.ok(slice.fuel > 0n && slice.slices >= 0n)
      assert.equal(slice.fuel, slice.slices * BigInt(boot.guestSliceFuel) + slice.remainder)
      assert.ok(slice.remainder >= 0n && slice.remainder < BigInt(boot.guestSliceFuel))
    }
    // Exact reference work selects numeric budgets without an injected guest call.
    const ownerWords = new Map(final.tasks.map(task => [task.taskAddress + 16, task.id]))
    const handoff = trace.find(event => event.kind === 'notify' && ownerWords.has(event.address) &&
      ownerWords.get(event.address) !== event.taskId && event.count === 1)
    const firstUserEntry = trace.find(event => event.kind === 'frame-enter' && event.taskId === 1 &&
      event.frame.descriptor.kind === 'user-entry')
    const waitEntry = trace.find(event => event.kind === 'frame-enter' && event.taskId === 1 &&
      event.frame.descriptor.kind === 'syscall' && event.frame.descriptor.args[0] === 260)
    const cloneEntry = trace.find(event => event.kind === 'frame-enter' && event.taskId === 1 &&
      event.frame.descriptor.kind === 'syscall' && event.frame.descriptor.args[0] === 220)
    assert.ok(handoff && firstUserEntry && waitEntry && cloneEntry)
    const selectedTask = event => event.taskId === 1 || event.taskId === child.id
    const eventWork = event => ({ taskId: event.taskId, work: event.work })
    const syscallEntries = trace.filter(event => selectedTask(event) && event.kind === 'frame-enter' &&
      event.frame.descriptor.kind === 'syscall').map(eventWork)
    const clockEntries = trace.filter(event => selectedTask(event) && event.kind === 'host-call' &&
      event.name === 'kernel.get_now_nsec').map(eventWork)
    process.stdout.write(`Reference completed: ${outcome.fuelUsed} fuel, ${summary.dispatches} task dispatches\n`)
    return { summary, snapshotHash: hash(checkpoint), projectionHash: hash(stringifyUserProbe(reference)),
      childId: child.id, handoffWork: handoff.work, firstUserEntryWork: firstUserEntry.work,
      waitEntryWork: waitEntry.work, cloneEntryWork: cloneEntry.work, waitReturnWork: waited[0].work,
      syscallEntries, clockEntries }
  })()
  collect()

  const controls = []
  phase = 'comparing whole-machine budgets'
  for (const schedule of [[500_000], [1_000_003, 333_331, 777_779]]) {
    controls.push((() => {
      const varied = createAutomaticUserMachine(configuration)
      finish(varied, schedule)
      assert.equal(projectionHash(varied), referenceData.projectionHash, 'Machine budget changed guest or clock semantics')
      return { kind: 'budget-variation', schedule, summary: varied.summary(), snapshotHash: snapshotHash(varied) }
    })())
    collect()
  }

  phase = 'repeating an identical automatic schedule'
  ;(() => {
    const repeated = createAutomaticUserMachine(configuration)
    finish(repeated, controls[0].schedule)
    assert.equal(snapshotHash(repeated), controls[0].snapshotHash, 'Identical schedules changed complete checkpoint bytes')
  })()
  collect()

  const targetCut = async (kind, absoluteFuel, inspect, negative, start) => {
    phase = `automatic ${kind} interruption and fresh reconstruction`
    let retained = await fromCheckpoint(start)
    machine = retained
    const quantumFuel = absoluteFuel - (start ? Number(start.work) : 0)
    const outcome = retained.advance({ maxFuel: hardCap, quantumFuel })
    assert.equal(outcome.status, 'suspended', outcome.error)
    inspect(outcome.stopped, retained)
    const checkpoint = await saveCheckpoint(retained, kind)
    global.gc()
    finish(retained, [777_779])
    const retainedFinalHash = snapshotHash(retained)
    assert.equal(projectionHash(retained), referenceData.projectionHash)
    retained = undefined
    collect()

    if (kind === 'ownership-transfer-window') {
      const changed = { ...configuration, programs: { ...prepared.programs,
        kernel: { ...prepared.programs.kernel, constructorFuelLimit: prepared.programs.kernel.constructorFuelLimit + 1 } } }
      const bytes = await readFile(checkpoint.path, 'utf8')
      assert.throws(() => createAutomaticUserMachine(changed, bytes), /AUTOMATIC_MACHINE_SNAPSHOT_BINDING/)
    }
    global.gc()
    if (negative) {
      negative(await readFile(checkpoint.path, 'utf8'))
      collect()
    }

    // Run the two executors sequentially. Hash the entire encoded checkpoint,
    // including private stacks and host frames, rather than a guest projection.
    let restored = await fromCheckpoint(checkpoint)
    machine = restored
    assert.equal(snapshotHash(restored), checkpoint.hash, 'Fresh construction changed the complete suspended state')
    assert.equal(restored.summary().liveControlBytes, checkpoint.liveControlBytes,
      'Retained and reconstructed control capacity differs after retirement')
    global.gc()
    finish(restored, [777_779])
    const restoredFinalHash = snapshotHash(restored)
    assert.equal(restoredFinalHash, retainedFinalHash, 'Restored automatic continuation changed complete result bytes')
    assert.equal(projectionHash(restored), referenceData.projectionHash)
    controls.push({ kind, quantumFuel, stopped: outcome.stopped, checkpointHash: checkpoint.hash,
      finalSnapshotHash: restoredFinalHash, userWorkAtCut: checkpoint.userWork })
    restored = undefined
    collect()
    return checkpoint
  }

  await targetCut('ownership-transfer-window', Number(referenceData.handoffWork), stopped => {
    assert.equal(stopped.module, 'kernel')
    assert.ok(stopped.ownerIds.length > 0 && !stopped.ownerIds.includes(stopped.taskId),
      'Cut missed the outgoing-invocation/incoming-owner window')
  }, checkpoint => {
    const omitted = parseUserProbe(checkpoint)
    omitted.host.activeInvocation = null
    assert.throws(() => createAutomaticUserMachine(configuration, stringifyUserProbe(omitted)),
      /AUTOMATIC_MACHINE_SNAPSHOT_ACTIVE_INVOCATION/)
    assert.throws(() => createAutomaticUserMachine(configuration, checkpoint, '0'.repeat(64)),
      /AUTOMATIC_MACHINE_SNAPSHOT_DIGEST/)
  })
  const userCut = await targetCut('user-code', Number(referenceData.firstUserEntryWork) + 1, stopped => {
    assert.equal(stopped.module, 'user'); assert.equal(stopped.taskId, 1)
  }, undefined)
  phase = 'rejecting a blocking user initializer in copied memory'
  await (async () => {
    const blockedInitializer = parseUserProbe(await readFile(userCut.path, 'utf8'))
    const initializerMemory = blockedInitializer.memories.find(item => item.id === blockedInitializer.tasks[1].user.memoryId)
    const initializerBytes = Buffer.from(initializerMemory.bytes, 'base64')
    initializerBytes.writeInt32LE(1, 1412)
    initializerMemory.bytes = initializerBytes.toString('base64')
    const cannotInitialize = createAutomaticUserMachine(configuration, stringifyUserProbe(blockedInitializer))
    machine = cannotInitialize
    assertFailed(cannotInitialize, cannotInitialize.advance({ maxFuel: hardCap, quantumFuel: hardCap }),
      /AUTOMATIC_USER_CONSTRUCTOR_WOULD_BLOCK/)
  })()
  collect()
  await targetCut('kernel-user-kernel-reentry', Number(referenceData.waitEntryWork) + 1, (stopped, retained) => {
    assert.equal(stopped.module, 'kernel')
    assert.deepEqual(stopped.active, ['kernel', 'user', 'kernel'])
    assert.equal(retained.trace().filter(event => event.kind === 'syscall-return' && event.taskId === 1 && event.args[0] === 260).length, 0)
  }, checkpoint => {
    const omitted = parseUserProbe(checkpoint)
    omitted.tasks[1].frames.pop()
    assert.throws(() => createAutomaticUserMachine(configuration, stringifyUserProbe(omitted)),
      /AUTOMATIC_MACHINE_SNAPSHOT_FRAME_INVENTORY/)
  }, userCut)
  await targetCut('post-child-retirement', Number(referenceData.waitReturnWork) + 1, (_stopped, retained) => {
    assert.equal(retained.summary().tasks[referenceData.childId].status, 'halted')
  }, undefined, userCut)

  phase = 'hard cap across reentry and copied clone contexts'
  const cloneCut = await (async () => {
    const beforeClone = await fromCheckpoint(userCut)
    machine = beforeClone
    assert.equal(beforeClone.advance({ maxFuel: hardCap,
      quantumFuel: Number(referenceData.cloneEntryWork - userCut.work) + 1 }).status, 'suspended')
    return saveCheckpoint(beforeClone, 'before-clone-context-cap')
  })()
  collect()
  for (const [kind, checkpoint, taskId] of [
    ['reentrant-cap', userCut, 1],
    ['clone-context-cap', cloneCut, referenceData.childId],
  ]) {
    const entered = referenceData.syscallEntries.find(event => event.taskId === taskId && event.work > checkpoint.work)
    assert.ok(entered)
    const target = referenceData.clockEntries.find(event => event.taskId === taskId && event.work > entered.work)
    assert.ok(target)
    const maxFuel = Number(target.work - checkpoint.work) - 1
    assert.ok(maxFuel > 0)
    await (async () => {
      const failed = await fromCheckpoint(checkpoint)
      machine = failed
      const outcome = failed.advance({ maxFuel, quantumFuel: maxFuel })
      assertFailed(failed, outcome, /AUTOMATIC_MACHINE_FUEL_EXHAUSTED/)
      assert.ok(failed.trace().some(event => event.kind === 'frame-enter' && event.taskId === taskId &&
        event.frame.descriptor.kind === 'syscall'), 'Failure must occur after the selected actual reentry')
      controls.push({ kind, maxFuel, error: outcome.error, successor: outcome.successor })
    })()
    collect()
  }

  const result = {
    format: 'chronolog-native-automatic-continuation-probe-result/v1', status: 'passed',
    programManifest: prepared.manifest, recipeSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    hostAdapterSha256: hash(await readFile(new URL('./kernel-auto-host.mjs', import.meta.url))),
    deviceTreeSha256: hash(boot.deviceTree), boot: { maximumPages: boot.maximumPages, guestSliceFuel: boot.guestSliceFuel, clock: boot.clock },
    reference: referenceData.summary, referenceSnapshotHash: referenceData.snapshotHash, guestProjectionHash: referenceData.projectionHash,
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
