#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run Linux timer delivery, nested callbacks and fatal default action on the
// tracking-enabled kernel. Signals and syscall results come from Linux.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from './kernel-auto-host.mjs'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--compiler', '--chronolog', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-signal-continuation.mjs --work PATH --binaryen PATH --compiler PATH --chronolog PATH')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'] && options['--compiler'] && options['--chronolog'])
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [...process.execArgv.filter(flag => flag !== '--expose-gc'), '--expose-gc',
    fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'],
  { stdio: 'inherit', timeout: 1_200_000 })
  if (child.error) process.stderr.write(`Signal watchdog: ${child.error.message}\n`)
  process.exit(child.status ?? 1)
}

const work = resolve(options['--work'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const collect = () => global.gc?.()
const meterPath = join(resolve(options['--chronolog']), 'tools/prototypes/continuation-work.mjs')
const ownedPaths = ['kernel-signal-continuation.mjs', 'kernel-auto-host.mjs', 'kernel-auto-state.mjs', 'kernel-auto-config.mjs',
  'kernel-auto-transform.mjs', 'compiler-provenance.mjs', 'kernel-signal-binding.mjs', 'kernel-context-fixture.mjs']
const ownedHashes = Object.fromEntries(await Promise.all(ownedPaths.map(async path => [path, hash(await readFile(new URL(path, import.meta.url)))])))
const assertUnchanged = async () => {
  for (const [path, expected] of Object.entries(ownedHashes)) assert.equal(hash(await readFile(new URL(path, import.meta.url))), expected,
    `Loaded native recipe changed: ${path}; rerun the gate`)
}

let machine
const release = () => { machine = null; collect() }
try {
  const output = join(work, 'signal-continuation-result.json')
  await rm(output, { force: true })
  const buildBytes = await readFile(join(work, 'signal-fixture-result.json'))
  const fixture = JSON.parse(buildBytes)
  assert.equal(fixture.format, 'chronolog-linux-wasm-signal-fixture/v1')
  const compilerProvenancePath = join(work, 'kernel-auto-compiler-provenance-result.json')
  const compilerProvenance = JSON.parse(await readFile(compilerProvenancePath, 'utf8'))
  assert.equal(compilerProvenance.format, 'chronolog-native-compiler-provenance/v1')
  assert.equal(compilerProvenance.cleanGitStatus, true)
  assert.match(compilerProvenance.revision, /^[0-9a-f]{40}$/)
  assert.equal(resolve(options['--compiler']), join(resolve(options['--chronolog']), 'tools/prototypes/compile-native-wasm-continuation.ts'))
  assert.equal(resolve(options['--binaryen']), join(resolve(options['--chronolog']), 'node_modules/binaryen/index.js'))
  const checkCompiler = () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('compiler-provenance.mjs', import.meta.url)),
      '--root', resolve(options['--chronolog']), '--expected-rev', compilerProvenance.revision,
      '--output', compilerProvenancePath, '--mode', 'check'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 })
    assert.equal(result.status, 0, result.stderr ?? String(result.error))
  }
  checkCompiler()
  const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'], { fixture: 'signal' })
  assert.equal(prepared.manifest.fixture.buildResultSha256, hash(buildBytes), 'Fixture record changed during preparation')
  await assertUnchanged()
  const { createInterruptWorkMeter } = await import(pathToFileURL(meterPath).href)
  const execution = {
    createMeter: createInterruptWorkMeter, implementationSha256: hash(await readFile(meterPath)),
    policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 50_000, maxCounterBytes: 32, maxTasks: 128 },
    preemptExport: 'interrupt_user', signalCallbacks: true,
    userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    // Observe real polls in paid user work. Targets neither request an IRQ
    // nor trigger delivery. Individual paid polls may overshoot.
    userWorkFrontiers: [50_000, 100_100, 100_175, 150_040, 200_000, 300_000, 400_000],
  }
  const config = await automaticUserConfiguration(prepared, work, execution,
    { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel })
  const large = 900_000_000
  const cold = []
  function step(quantumFuel) {
    const result = machine.advance({ maxFuel: execution.policy.maxFuel, quantumFuel })
    assert.equal(result.status, 'suspended', result.error ?? 'Unexpected termination of /init')
    assert.equal(result.termination, null)
    return result
  }
  function coldStep(name, allowance, predecessor) {
    const digest = hash(predecessor)
    const retained = step(allowance)
    const successor = hash(machine.snapshot())
    release()
    machine = createAutomaticUserMachine(config, predecessor, digest)
    assert.equal(hash(machine.snapshot()), digest, 'Restoration changed the predecessor')
    const replay = step(allowance)
    assert.deepEqual(replay, retained, 'Cold outcome changed')
    assert.equal(hash(machine.snapshot()), successor, 'Cold replay changed the complete successor')
    cold.push({ name, allowance, predecessor: digest, successor })
    return replay
  }

  // Inspect the whole callback/interrupt stack. An acknowledgement is legal
  // only for the matching topmost event, including while in a signal handler.
  function history(snapshot, parent, child) {
    const trace = snapshot.host.trace
    const relevant = trace.filter(item => item.taskId === parent.id &&
      (item.kind === 'frame-enter' || item.kind.endsWith('-return')))
    const stack = [], actions = []
    let issued = 0, completed = 0
    for (const item of relevant) {
      if (item.kind === 'frame-enter') {
        const d = item.frame.descriptor
        assert.equal(d.imageId, parent.user.imageId)
        if (d.kind === 'signal') {
          assert.equal(stack.at(-1).descriptor.kind, d.sig === 14 ? 'preemption' : 'syscall')
          if (d.sig === 10) assert.deepEqual(stack.at(-1).descriptor.args.slice(0, 4), [131, 1, 1, 10])
          actions.push('enter:' + d.sig)
        } else if (d.kind === 'preemption') {
          assert.equal(d.eventId, BigInt(++issued))
          actions.push('irq:' + d.eventId)
        }
        stack.push(item.frame)
      } else {
        const frame = stack.pop()
        assert.equal(frame.id, item.frameId)
        const d = frame.descriptor
        assert.equal(item.kind, d.kind + '-return')
        if (d.kind === 'signal') {
          assert.deepEqual([item.sig, item.fn, item.imageId], [d.sig, d.fn, d.imageId])
          actions.push('leave:' + item.sig)
        } else if (d.kind === 'preemption') {
          assert.equal(item.eventId, d.eventId)
          actions.push('ack:' + d.eventId)
          completed++
        }
      }
    }
    assert.deepEqual(stack, parent.frames)
    const account = snapshot.work.tasks.find(task => task.id === parent.id)
    assert.equal(Number(account.completedSlices), completed)
    assert.deepEqual(account.reservations, stack.filter(f => f.descriptor.kind === 'preemption')
      .map(({ descriptor: d }) => ({ eventId: String(d.eventId), userFuel: String(d.userFuel) })))
    const killed = trace.find(item => item.taskId === child.id && item.kind === 'frame-enter' &&
      item.frame.descriptor.kind === 'syscall' && item.frame.descriptor.args[0] === 129)
    assert.ok(killed)
    const pid = killed.frame.descriptor.args[1]
    assert.equal(killed.frame.descriptor.args[2], 15)
    assert.ok(trace.some(item => item.taskId === child.id && item.kind === 'syscall-return' &&
      item.args[0] === 172 && item.result === pid))
    assert.equal(trace.filter(item => item.taskId === child.id && item.kind === 'task-halted').length, 1)
    assert.ok(!trace.some(item => item.frameId === killed.frame.id), 'Fatal kill unexpectedly returned')
    assert.ok(relevant.some(item => item.kind === 'syscall-return' && item.args[0] === 260 && item.result === pid))
    return { actions, completed, reservations: account.reservations, childPid: pid }
  }

  function observe(outcome, text) {
    const saved = parseUserProbe(text)
    const projection = machine.guestProjection()
    const augment = (item, task) => ({ ...item, depth: task.depth, suspendedInstances: task.suspendedInstances,
      preemption: task.preemption, pendingImage: task.pendingImage,
      stagingSha256: task.staging === null ? null : hash(task.staging) })
    const guest = { ...projection, main: augment(projection.main, saved.main),
      tasks: projection.tasks.map((item, index) => augment(item, saved.tasks[index])) }
    const users = saved.tasks.filter(task => task.user)
    assert.equal(users.length, 2)
    const parent = users.find(task => task.user.entry.kind === 'start')
    const child = users.find(task => task !== parent)
    assert.equal(child.status, 'halted')
    assert.notEqual(child.user.memoryId, parent.user.memoryId)
    assert.equal(parent.status, 'suspended')
    const words = (id, address, fields) => {
      const bytes = Buffer.from(saved.memories.find(item => item.id === id).bytes, 'base64')
      return Object.fromEntries(fields.map((key, i) => [key, bytes.readUInt32LE(address + i * 4)]))
    }
    const kernel = words('kernel', fixture.auditAddress, fixture.auditWords)
    const user = words(parent.user.memoryId, fixture.stateAddress, fixture.stateWords)
    const log = saved.host.console.filter(text => text !== 'closed')
      .map(text => Buffer.from(text, 'base64').toString('utf8')).join('')
    assert.match(log, /RCU debug extended QS entry\/exit/)
    assert.doesNotMatch(log, /\b(?:BUG|WARNING):|Kernel panic|rcu: .*stall/)
    assert.equal(user.childStatus, 15)
    assert.equal(user.armed, 1)
    assert.equal(kernel.enterUser, kernel.leaveUser + 1, 'Expected exactly one live logical CPU in user mode')
    assert.equal(kernel.irqEntries, kernel.irqExits)
    const events = history(saved, parent, child)
    assert.equal(kernel.irqEntries, events.completed + events.reservations.length)
    const { kernel: kernelWork, user: userWork, host: hostWork } = saved.work.byKind
    return { frontier: outcome.frontier, guestSha256: hash(stringifyUserProbe(guest)),
      kernel, user, events, work: { kernelWork, userWork, hostWork, tasks: saved.work.tasks } }
  }

  function rejectChanged(text, change, error) {
    let saved = parseUserProbe(text)
    const task = saved.tasks.find(item => item.id === saved.host.activeInvocation.taskId)
    change(task)
    const damaged = stringifyUserProbe(saved)
    saved = null
    collect()
    // No trusted digest in this check: require the structural validator itself
    // to correlate live frames with the host history and meter reservations.
    assert.throws(() => createAutomaticUserMachine(config, damaged), error)
  }

  process.stderr.write('Booting the context-tracking kernel through real timer and nested signal callbacks\n')
  machine = createAutomaticUserMachine(config)
  const reference = []
  let predecessor, seed, nestedInterrupt
  for (let index = 0; index < execution.userWorkFrontiers.length; index++) {
    let result
    if (index === 2) {
      result = coldStep('alarm', large, predecessor)
      assert.deepEqual(result.stopped.frames.map(f => f.descriptor.sig ?? f.descriptor.kind),
        ['user-entry', 'preemption', 14, 'syscall', 10])
    } else if (index === 3) {
      rejectChanged(predecessor, task => { task.frames.at(-1).descriptor.sig = 12 }, /SNAPSHOT_FRAME_INVENTORY/)
      collect()
      result = coldStep('nested-handler', large, predecessor)
    } else if (index === 4) {
      const nested = step(1)
      assert.equal(nested.stopped.module, 'kernel')
      assert.deepEqual(nested.stopped.frames.map(f => f.descriptor.sig ?? f.descriptor.kind),
        ['user-entry', 'preemption', 14, 'preemption'])
      predecessor = machine.snapshot()
      const task = machine.summary().tasks.find(item => item.id === nested.stopped.taskId)
      assert.equal(task.preemption.length, 2)
      nestedInterrupt = task.preemption
      rejectChanged(predecessor, task => { task.preemption.pop() }, /SNAPSHOT_PREEMPTION_FRAMES/)
      collect()
      result = coldStep('nested-irq', large, predecessor)
    } else if (index === 5) result = coldStep('before-alarm-return', large, predecessor)
    else result = step(large)
    assert.equal(result.frontier?.index, index)
    assert.equal(result.frontier.targetUserFuel, execution.userWorkFrontiers[index])
    predecessor = machine.snapshot()
    const cut = observe(result, predecessor)
    reference.push(cut)
    if (!index) {
      seed = { path: join(work, 'signal-armed-checkpoint.json'), digest: hash(predecessor) }
      await writeFile(seed.path, predecessor)
    }
    process.stderr.write('Reached paid user work ' + result.frontier.userFuel + ': ' +
      JSON.stringify({ kernel: cut.kernel, user: cut.user }) + '\n')
    collect()
  }
  release()
  predecessor = null

  const [armed, alarm, nested, due, resumed, after, last] = reference
  assert.ok(armed.user.spins > 0 && armed.user.alarms === 0)
  // The first paid poll at callback entry is before the C marker stores.
  assert.ok(alarm.user.spins > armed.user.spins)
  assert.equal(alarm.kernel.signalCalls, 1)
  assert.equal(alarm.kernel.signalReturns, 0)
  assert.equal(nested.user.atAlarm, alarm.user.spins)
  assert.equal(nested.user.alarms, 1)
  assert.equal(nested.kernel.signalCalls, 2)
  assert.equal(nested.kernel.signalReturns, 0)
  assert.equal(nested.events.reservations.length, 1)
  assert.equal(due.kernel.signalReturns, 1)
  assert.ok(due.user.handlerWork > 0 && due.user.handlerWork < resumed.user.handlerWork)
  assert.ok(resumed.user.handlerWork < fixture.handlerIterations)
  assert.deepEqual(resumed.events.reservations, nested.events.reservations)
  assert.ok(resumed.events.completed > nested.events.completed, 'Handler failed to take its own interrupt')
  assert.equal(resumed.user.spins, nested.user.atAlarm)
  for (const cut of [after, last]) {
    const { user, kernel } = cut
    assert.equal(user.alarms, 1)
    assert.equal(user.users, 1)
    const alarmBit = 1 << (14 - 1), usrBit = 1 << (10 - 1)
    assert.deepEqual([user.alarmMask, user.userMask, user.restoredMask, user.finalMask],
      [alarmBit, alarmBit | usrBit, alarmBit, 0])
    assert.equal(user.handlerWork, fixture.handlerIterations)
    assert.equal(user.handlerDone, 1)
    assert.equal(user.returned, 1)
    assert.ok(user.after > 0)
    assert.equal(kernel.signalCalls, 2)
    assert.equal(kernel.signalReturns, 2)
    assert.equal(cut.events.reservations.length, 0)
    for (const count of Object.values(kernel)) assert.ok(count > 0, 'An audited kernel path never ran')
    assert.ok(kernel.hardIrqs >= kernel.timerIrqs && kernel.timerIrqs >= kernel.userTicks)
  }
  assert.ok(last.user.after > after.user.after)
  assert.ok(last.kernel.schedules > armed.kernel.schedules)
  assert.deepEqual(last.events.actions.filter(action => action.startsWith('enter:') || action.startsWith('leave:')),
    ['enter:14', 'enter:10', 'leave:10', 'leave:14'])

  process.stderr.write('Replaying after arming under an independent host schedule\n')
  const schedule = [8_192, 16_384, 4_096]
  let checkpoint = await readFile(seed.path, 'utf8')
  assert.throws(() => createAutomaticUserMachine(config, checkpoint, '0'.repeat(64)), /SNAPSHOT_DIGEST/)
  machine = createAutomaticUserMachine(config, checkpoint, seed.digest)
  let transitions = 0, reached = 1
  const replay = []
  while (reached < reference.length && transitions < 1024) {
    const outcome = step(schedule[transitions++ % schedule.length])
    if (!outcome.frontier) continue
    const cut = observe(outcome, machine.snapshot())
    assert.deepEqual(cut, reference[reached++], 'Host scheduling changed guest execution, accounting or signal delivery')
    replay.push({ frontier: cut.frontier, guestSha256: cut.guestSha256 })
    collect()
  }
  assert.equal(reached, reference.length)
  assert.ok(transitions > replay.length)
  release()

  process.stderr.write('Giving the same armed fixture additional user work without logical interrupts\n')
  const disabled = { ...config, execution: { ...execution, signalCallbacks: undefined, preemptExport: null,
    userWorkFrontiers: [execution.userWorkFrontiers[0], 410_000] } }
  assert.throws(() => createAutomaticUserMachine(disabled, checkpoint), /SNAPSHOT_BINDING/)
  checkpoint = null
  collect()
  machine = createAutomaticUserMachine(disabled)
  const start = observe(step(large), machine.snapshot())
  assert.deepEqual(start.user, armed.user)
  assert.deepEqual(start.kernel, armed.kernel)
  assert.deepEqual(start.work, armed.work)
  let disabledTransitions = 0, outcome
  do {
    outcome = step(schedule[disabledTransitions++ % schedule.length])
  } while (!outcome.frontier && disabledTransitions < 1024)
  assert.ok(disabledTransitions > 1)
  const control = observe(outcome, machine.snapshot())
  assert.ok(control.frontier.userFuel > last.frontier.userFuel)
  assert.ok(control.user.spins > last.user.spins)
  assert.equal(control.user.alarms, 0)
  assert.equal(control.user.users, 0)
  assert.equal(control.user.after, 0)
  assert.equal(control.kernel.irqEntries, 0)
  assert.equal(control.kernel.signalCalls, 0)
  release()

  await assertUnchanged()
  checkCompiler()
  // Re-bind the C sources, both patches, build records, program bytes and
  // independent inventories; do not trust only the cache metadata.
  const checked = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'],
    { fixture: 'signal', cacheOnly: true })
  assert.deepEqual(checked.manifest, prepared.manifest)
  const programs = Object.fromEntries(Object.entries(prepared.manifest.programs).map(([name, metadata]) => {
    const { sourceHash, normalizedHash, hash: sha256, size, inventory } = metadata
    return [name, { sourceHash, normalizedHash, sha256, size, inventorySha256: hash(JSON.stringify(inventory)) }]
  }))
  const result = {
    format: 'chronolog-linux-wasm-signal-observation/v1',
    implementation: ownedHashes, compilerProvenance, workMeterSha256: execution.implementationSha256,
    contextKernel: JSON.parse(await readFile(join(work, 'context-kernel-result.json'))),
    fixture: prepared.manifest.fixture, manifestSha256: hash(JSON.stringify(prepared.manifest)), programs,
    policy: execution.policy, userWorkFrontiers: execution.userWorkFrontiers, reference, nestedInterrupt, cold,
    alternate: { predecessor: seed.digest, schedule, transitions, replay }, control, disabledTransitions,
    qualification: { oneLogicalCpu: true, trackingAndRcuDebug: true, timerFromCallFreeUserLoop: true,
      defaultFatalChildAndWait: true, nestedHandlerMasksRestored: true, handlerInterruptResumed: true,
      damagedHandlerAndInterruptionRejected: true, alternateHostScheduleMatched: true,
      arbitrarySignals: false, replacementExec: false, productionClockMapping: false, acceptedNativeReducerProfile: false },
  }
  await writeFile(output, stringifyUserProbe(result, 2) + '\n')
  process.stdout.write(stringifyUserProbe(result, 2) + '\n')
} catch (error) {
  process.stderr.write(String(error?.stack ?? error) + '\n')
  if (machine) {
    try { process.stderr.write(stringifyUserProbe(machine.summary().traceTail, 2) + '\n') } catch { /* Keep original error. */ }
  }
  process.exitCode = 1
}
