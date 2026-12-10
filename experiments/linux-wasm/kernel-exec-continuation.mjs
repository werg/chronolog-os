#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Observe a real Linux callback-clone child replacing itself via execve.
// Require cold replay on both sides of the kernel's irreversible installation.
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
    'Usage: node kernel-exec-continuation.mjs --work PATH --binaryen PATH --compiler PATH --chronolog PATH')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'] && options['--compiler'] && options['--chronolog'])
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [...process.execArgv.filter(flag => flag !== '--expose-gc'), '--expose-gc',
    fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'],
  { stdio: 'inherit', timeout: 1_200_000 })
  if (child.error) process.stderr.write(`Exec watchdog: ${child.error.message}\n`)
  process.exit(child.status ?? 1)
}

const work = resolve(options['--work'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const collect = () => global.gc?.()
const meterPath = join(resolve(options['--chronolog']), 'tools/prototypes/continuation-work.mjs')
const ownedPaths = ['kernel-exec-continuation.mjs', 'kernel-auto-host.mjs', 'kernel-auto-state.mjs', 'kernel-auto-config.mjs',
  'kernel-auto-transform.mjs', 'compiler-provenance.mjs', 'kernel-exec-binding.mjs', 'kernel-context-fixture.mjs']
const ownedHashes = Object.fromEntries(await Promise.all(ownedPaths.map(async path => [path, hash(await readFile(new URL(path, import.meta.url)))])))
const assertUnchanged = async () => {
  for (const [path, expected] of Object.entries(ownedHashes)) assert.equal(hash(await readFile(new URL(path, import.meta.url))), expected,
    `Loaded native recipe changed: ${path}; rerun the gate`)
}

let machine
const release = () => { machine = null; collect() }
try {
  const output = join(work, 'exec-continuation-result.json')
  await rm(output, { force: true })
  const buildBytes = await readFile(join(work, 'exec-fixture-result.json'))
  const fixture = JSON.parse(buildBytes)
  assert.equal(fixture.format, 'chronolog-linux-wasm-exec-fixture/v1')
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
  const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'], { fixture: 'exec' })
  assert.equal(prepared.manifest.fixture.buildResultSha256, hash(buildBytes), 'Fixture record changed during preparation')
  await assertUnchanged()
  const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
  const execution = {
    createMeter: createContinuationWorkMeter, implementationSha256: hash(await readFile(meterPath)),
    policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 50_000, maxCounterBytes: 32, maxTasks: 128 },
    preemptExport: 'interrupt_user', replacementExec: true,
    userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    // Observe one paid poll in each image without adding guest yield calls.
    userWorkFrontiers: [100_000, 200_000],
  }
  const config = await automaticUserConfiguration(prepared, work, execution,
    { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel })
  const large = 900_000_000
  const cold = []
  function step(quantumFuel, status = 'suspended') {
    const result = machine.advance({ maxFuel: execution.policy.maxFuel, quantumFuel })
    assert.equal(result.status, status, result.error ?? 'Unexpected Linux execution outcome')
    return result
  }
  // Compare the full byte-for-byte predecessor and successor, not just the
  // Linux projection. Every replay creates fresh instances and a fresh meter.
  function coldStep(name, allowance, status) {
    const text = machine.snapshot()
    const digest = hash(text)
    const retained = step(allowance, status)
    const successor = hash(machine.snapshot())
    release()
    machine = createAutomaticUserMachine(config, text, digest)
    assert.equal(hash(machine.snapshot()), digest, 'Restoration changed the predecessor')
    const replay = step(allowance, status)
    assert.deepEqual(replay, retained, 'Cold outcome changed')
    assert.equal(hash(machine.snapshot()), successor, 'Cold replay changed the complete successor')
    cold.push({ name, allowance, predecessor: digest, successor })
    return replay
  }
  function words(snapshot, memoryId, address, fields) {
    const image = snapshot.memories.find(item => item.id === memoryId)
    assert.ok(image, 'Missing memory ' + memoryId)
    const bytes = Buffer.from(image.bytes.slice(4 * Math.floor(address / 3),
      4 * Math.ceil((address + fields.length * 4) / 3)), 'base64')
    return Object.fromEntries(fields.map((key, i) => [key, bytes.readUInt32LE(address % 3 + i * 4)]))
  }
  function observe(snapshot) {
    const users = snapshot.tasks.filter(task => task.user)
    assert.equal(users.length, 2)
    const [parent, child] = users
    const inspect = task => ({ id: task.id, ...task.user,
      state: words(snapshot, task.user.memoryId, fixture.stateAddress, fixture.stateWords) })
    assert.notEqual(parent.user.memoryId, child.user.memoryId)
    assert.notEqual(parent.user.imageId, child.user.imageId)
    const { kernel, user, host } = snapshot.work.byKind
    return {
      parent: inspect(parent), child: inspect(child),
      audit: words(snapshot, 'kernel', fixture.auditAddress, fixture.auditWords),
      guestSha256: hash(stringifyUserProbe(machine.guestProjection())),
      work: { kernel, user, host, tasks: snapshot.work.tasks },
      paid: snapshot.host.instructionFuel + snapshot.host.hostFuel,
    }
  }
  const current = () => observe(parseUserProbe(machine.snapshot()))
  const one = events => { assert.equal(events.length, 1); return events[0] }
  const calls = (trace, task, nr) => trace.filter(e => e.kind === 'syscall-return' && e.taskId === task && e.args[0] === nr)
  const hostCall = (trace, task, name) => one(trace.filter(e => e.kind === 'host-call' && e.taskId === task && e.name === name))

  // First make one ordinary run. Use the measured, deterministic paid work
  // at the two host events to choose later checkpoint allowances. Neither
  // measurement is used to drive delivery, kernel decisions or guest state.
  machine = createAutomaticUserMachine(config)
  assert.equal(step(large).frontier?.index, 0)
  const seed = machine.snapshot()
  const digest = hash(seed)
  const before = observe(parseUserProbe(seed))
  const { id: childId, state: old } = before.child
  const parentId = before.parent.id
  assert.equal(before.child.entry.kind, 'callback')
  assert.ok(old.pid > 1 && old.failed === 1 && old.before > 0 && old.before < fixture.workIterations)
  assert.equal(before.parent.state.parent, 1)
  assert.equal(old.parent, 1, 'Callback did not inherit the private parent memory')
  const frontier = step(large).frontier
  assert.equal(frontier?.index, 1)
  const after = current()
  assert.equal(after.child.id, childId)
  assert.equal(after.child.entry.kind, 'start')
  assert.ok(after.child.state.after > 0 && after.child.state.after < fixture.workIterations)
  assert.equal(after.child.state.pid, old.pid)
  assert.equal(after.child.state.failed + after.child.state.parent + after.child.state.before, 0)
  const terminal = step(large, 'terminated')
  assert.deepEqual(terminal.termination, { reason: 0, taskId: parentId })
  const final = current()
  assert.deepEqual(final.parent.state, { parent: 1, before: 0, failed: 0, after: 0,
    pid: old.pid, childStatus: fixture.childExitCode << 8, done: 1 })
  assert.deepEqual(final.child.state, { parent: 0, before: 0, failed: 0, after: fixture.workIterations,
    pid: old.pid, childStatus: 0, done: 0 })

  const trace = machine.trace()
  const compiled = hostCall(trace, childId, 'user.compile_end')
  const installed = hostCall(trace, childId, 'user.instantiate')
  const replacement = one(trace.filter(e => e.kind === 'exec-replace'))
  assert.ok(before.paid < compiled.work && compiled.work < installed.work &&
    installed.work < replacement.work && replacement.work < after.paid)
  assert.deepEqual(replacement, { kind: 'exec-replace', taskId: childId,
    oldImageId: before.child.imageId, oldMemoryId: before.child.memoryId,
    imageId: after.child.imageId, memoryId: after.child.memoryId, execCount: 2, work: replacement.work })
  assert.notEqual(replacement.oldImageId, replacement.imageId)
  assert.notEqual(replacement.oldMemoryId, replacement.memoryId)
  const frames = trace.filter(e => e.kind === 'frame-enter' && e.taskId === childId).map(e => e.frame)
  const exec = frames.filter(f => f.descriptor.kind === 'syscall' && f.descriptor.args[0] === 221)
  assert.equal(exec.length, 2)
  const failed = one(calls(trace, childId, 221))
  assert.equal(failed.frameId, exec[0].id)
  assert.equal(failed.result, -2)
  assert.ok(!trace.some(e => e.frameId === exec[1].id), 'Successful exec returned to the old image')
  const entries = frames.filter(f => f.descriptor.kind === 'user-entry').map(f => f.descriptor)
  assert.deepEqual(entries.map(e => [e.entry.kind, e.imageId, e.execCount]),
    [['callback', replacement.oldImageId, 1], ['start', replacement.imageId, 2]])
  assert.equal(entries[0].stackPointer, entries[1].stackPointer)
  assert.equal(entries[0].baseDepth, entries[1].baseDepth)
  for (const entry of entries) {
    assert.ok(frames.some(f => f.descriptor.kind === 'preemption' && f.descriptor.imageId === entry.imageId &&
      f.descriptor.execCount === entry.execCount), 'Expected a real interrupt in each image')
  }
  assert.deepEqual(calls(trace, childId, 172).map(e => e.result), [old.pid, old.pid])
  assert.deepEqual(calls(trace, childId, 245).map(e => e.result), [0, -22])
  assert.deepEqual(calls(trace, childId, 25).map(e => [e.args[1], e.result]), [[65, 1], [65, -9], [64, 0]])
  assert.equal(one(calls(trace, parentId, 220)).result, old.pid)
  assert.equal(one(calls(trace, parentId, 260)).result, old.pid)
  assert.equal(one(trace.filter(e => e.kind === 'task-halted' && e.taskId === childId)).taskId, childId)
  assert.equal(one(frames.filter(f => f.descriptor.kind === 'syscall' && f.descriptor.args[0] === 93))
    .descriptor.args[1], fixture.childExitCode)
  release()

  // Pause while Linux still has the old syscall on its stack. Before
  // instantiate, the new image can be abandoned; afterwards the only legal
  // path is to unwind that call and start the replacement exactly once.
  machine = createAutomaticUserMachine(config, seed, digest)
  const windows = []
  let paid = before.paid
  for (const event of [compiled, installed]) {
    const reached = coldStep('to ' + event.name, Number(event.work - paid))
    assert.equal(reached.stopped?.module, 'kernel')
    const snapshot = parseUserProbe(machine.snapshot())
    const child = snapshot.tasks[childId]
    const pending = child.pendingImage
    assert.equal(child.user.memoryId, replacement.oldMemoryId)
    assert.equal(pending?.memoryId, replacement.memoryId)
    assert.equal(pending.imageId, replacement.imageId)
    assert.equal(pending.installed === true, event === installed)
    assert.deepEqual(child.frames.map(f => f.descriptor.kind), ['user-entry', 'syscall'])
    assert.equal(child.frames[1].descriptor.args[0], 221)
    assert.equal(child.frames[1].id, exec[1].id)
    const state = words(snapshot, child.user.memoryId, fixture.stateAddress, fixture.stateWords)
    assert.equal(state.before, fixture.workIterations)
    assert.equal(state.failed, 1)
    paid = snapshot.host.instructionFuel + snapshot.host.hostFuel
    assert.ok(paid >= event.work && paid < replacement.work)
    windows.push({ event: event.name, paid, old: child.user, pending, state })
  }

  function rejectDamagedWindow() {
    const snapshot = parseUserProbe(machine.snapshot())
    const pending = snapshot.tasks[childId].pendingImage
    const staged = snapshot.memories.find(item => item.id === pending.memoryId)
    assert.ok(staged && !/[^A=]/u.test(staged.bytes))
    // Omit the expected digest in these negative controls so admission must
    // independently notice inconsistent roles and mutated uninstalled pages.
    pending.memoryId = replacement.oldMemoryId
    assert.throws(() => createAutomaticUserMachine(config, stringifyUserProbe(snapshot)), /SNAPSHOT_IMAGE_ALIAS/u)
    pending.memoryId = replacement.memoryId
    delete pending.installed
    assert.throws(() => createAutomaticUserMachine(config, stringifyUserProbe(snapshot)), /SNAPSHOT_IMAGE_ALIAS/u)
    pending.installed = true
    staged.bytes = 'B' + staged.bytes.slice(1)
    assert.throws(() => createAutomaticUserMachine(config, stringifyUserProbe(snapshot)), /SNAPSHOT_STAGED_MEMORY/u)
  }
  rejectDamagedWindow()
  collect()
  assert.deepEqual(coldStep('committed exec to replacement loop', large).frontier, frontier)
  assert.deepEqual(current(), after, 'Reloading the retired syscall changed the replacement')
  assert.ok(!machine.summary().memories.some(item => item.id === replacement.oldMemoryId))
  function rejectStaleGeneration() {
    const snapshot = parseUserProbe(machine.snapshot())
    one(snapshot.host.trace.filter(e => e.kind === 'exec-replace')).execCount--
    assert.throws(() => createAutomaticUserMachine(config, stringifyUserProbe(snapshot)), /SNAPSHOT_EXEC_GENERATION/u)
  }
  rejectStaleGeneration()
  collect()
  assert.deepEqual(coldStep('new image to wait4 and poweroff', large, 'terminated').termination, terminal.termination)
  assert.deepEqual(current(), final, 'Cold execution changed Linux state, scheduling or guest work')
  release()

  // Exercise ordinary pauses with no information about image boundaries.
  const schedule = [65_521, 4096, 101_111]
  machine = createAutomaticUserMachine(config, seed, digest)
  let transitions = 0, observed = 0
  for (; transitions < 256; transitions++) {
    const result = machine.advance({ maxFuel: execution.policy.maxFuel,
      quantumFuel: schedule[transitions % schedule.length] })
    assert.notEqual(result.status, 'failed', result.error)
    if (result.frontier) {
      assert.deepEqual(result.frontier, frontier)
      assert.deepEqual(current(), after)
      observed++
    }
    if (result.status === 'terminated') {
      assert.deepEqual(result.termination, terminal.termination)
      break
    }
  }
  assert.ok(transitions < 256, 'Alternate checkpoint schedule never powered off')
  assert.equal(observed, 1)
  assert.deepEqual(current(), final)
  release()

  await assertUnchanged()
  checkCompiler()
  const checked = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'],
    { fixture: 'exec', cacheOnly: true })
  assert.deepEqual(checked.manifest, prepared.manifest)
  const programs = Object.fromEntries(Object.entries(prepared.manifest.programs).map(([name, metadata]) => {
    const { sourceHash, normalizedHash, hash: sha256, size, inventory } = metadata
    return [name, { sourceHash, normalizedHash, sha256, size, inventorySha256: hash(JSON.stringify(inventory)) }]
  }))
  const result = {
    format: 'chronolog-linux-wasm-exec-observation/v1',
    implementation: ownedHashes, compilerProvenance, workMeterSha256: execution.implementationSha256,
    contextKernel: JSON.parse(await readFile(join(work, 'context-kernel-result.json'))),
    fixture: prepared.manifest.fixture, manifestSha256: hash(JSON.stringify(prepared.manifest)), programs,
    policy: execution.policy, userWorkFrontiers: execution.userWorkFrontiers,
    before, windows, replacement, after, final, termination: terminal.termination, cold,
    alternate: { predecessor: digest, schedule, transitions: transitions + 1 },
    qualification: { oneLogicalCpu: true, privateClone: true, sameImageOnly: true,
      missingExecReturns: true, successfulExecNeverReturns: true, interruptedBothImages: true,
      pidPreserved: true, closeOnExec: true, sharedOffset: true, relocatedArguments: true,
      damagedImageRejected: true, alternateHostScheduleMatched: true,
      signalHandlerExec: false, arbitraryImageExec: false, acceptedNativeReducerProfile: false },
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
