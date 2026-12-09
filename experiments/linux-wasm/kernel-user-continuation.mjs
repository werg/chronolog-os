#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Actual native C -> Linux wait4 continuation, under one experimental executor.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareNativeUserProbe } from './kernel-user-transform.mjs'
import { createNativeUserMachine, parseUserProbe, stringifyUserProbe } from './kernel-user-host.mjs'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-user-continuation.mjs --work PATH --binaryen PATH_TO_BINARYEN_INDEX_JS')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'])
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
  })
  process.stdout.write(child.stdout ?? '')
  process.stderr.write(child.stderr ?? '')
  if (child.error) process.stderr.write(`Native user probe watchdog: ${child.error.message}\n`)
  process.exit(child.status ?? 1)
}
const work = resolve(options['--work'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const resultFile = join(work, 'kernel-user-continuation-result.json')
let phase = 'offline transform'
let machine
try {
  const prepared = await prepareNativeUserProbe(work, options['--binaryen'])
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
  const maximumPages = 0xffff
  const sections = JSON.parse(new TextDecoder().decode(custom('.linux.sections')))
  const boot = {
    initialPages: modulePages + Math.ceil(prepared.initcpio.length / 65_536), maximumPages,
    initcpioAddress, initcpio: prepared.initcpio, initramfs: custom('.linux.initramfs'), bootTaskAddress: 403520,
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
  // The pinned kernel creates 256 legacy PTY pairs through synchronous
  // init<->kdevtmpfs handoffs; these alone take over 1,024 transitions.
  const bootTransitionLimit = 2048
  const untilUserWait = target => {
    for (let step = 0; step < bootTransitionLimit; step++) {
      const next = target.step()
      if (next.targetTaskId !== undefined) return next.targetTaskId
      assert.equal(next.termination, null, 'Machine terminated before the real user wait4 boundary')
    }
    throw new Error(`User wait4 was not reached within ${bootTransitionLimit} bounded task transitions`)
  }
  const untilTermination = target => {
    for (let step = 0; step < 512; step++) {
      const next = target.step()
      if (next.termination !== null) return next.termination
    }
    throw new Error('Raw C process did not terminate within 512 more task transitions')
  }
  phase = 'booting raw C process to Linux wait4'
  machine = createNativeUserMachine(configuration)
  const parentTaskId = untilUserWait(machine)
  const waiting = machine.summary()
  const checkpoint = machine.snapshot()
  await writeFile(join(work, 'kernel-user-wait4-checkpoint.json'), checkpoint + '\n')
  assert.deepEqual(waiting.tasks[parentTaskId].suspendedInstances, ['kernel', 'user'])
  assert.deepEqual(waiting.tasks[parentTaskId].frames.map(frame => frame.descriptor.kind), ['user-entry', 'syscall'])
  assert.equal(waiting.tasks[parentTaskId].frames[1].descriptor.args[0], 260)
  assert.equal(machine.trace().filter(event => event.kind === 'syscall-return' && event.taskId === parentTaskId &&
    event.args[0] === 260).length, 0, 'A soft unwind cannot run the wait4 return postlude')

  phase = 'repeating the accepted input prefix'
  const repeated = createNativeUserMachine(configuration)
  assert.equal(untilUserWait(repeated), parentTaskId)
  assert.equal(repeated.snapshot(), checkpoint, 'Same fixture inputs must produce identical user/kernel checkpoints')

  phase = 'completing retained-instance reference'
  const termination = untilTermination(machine)
  assert.equal(termination.reason, 0)
  const reference = machine.snapshot()
  phase = 'fresh restoration of user and kernel syscall continuation'
  const restored = createNativeUserMachine(configuration, checkpoint)
  assert.deepEqual(untilTermination(restored), termination)
  assert.equal(restored.snapshot(), reference, 'Fresh user/kernel restoration must preserve the entire machine result')

  phase = 'rejecting omitted resumable host state'
  const missingFrame = parseUserProbe(checkpoint)
  missingFrame.tasks[parentTaskId].frames.pop()
  const broken = createNativeUserMachine(configuration, stringifyUserProbe(missingFrame))
  assert.throws(() => untilTermination(broken), /Missing resumable host frame/)

  const trace = restored.trace()
  const returned = trace.filter(event => event.kind === 'syscall-return')
  const parentCalls = returned.filter(event => event.taskId === parentTaskId)
  const cloned = parentCalls.find(event => event.args[0] === 220)
  const waited = parentCalls.find(event => event.args[0] === 260)
  assert.equal(parentCalls.filter(event => event.args[0] === 220).length, 1, 'Clone returns exactly once')
  assert.equal(parentCalls.filter(event => event.args[0] === 260).length, 1, 'Wait4 returns exactly once')
  assert.equal(new Set(returned.map(event => event.frameId)).size, returned.length, 'No host postlude is repeated during rewind')
  assert.ok(cloned && cloned.result > 1)
  assert.ok(waited && waited.result === cloned.result)
  assert.ok(parentCalls.some(event => event.args[0] === 172 && event.result === 1))
  assert.ok(parentCalls.some(event => event.args[0] === 0x7fffffff && event.result === -38))
  assert.ok(parentCalls.some(event => event.args[0] === 63 && event.result === 30))
  assert.ok(parentCalls.some(event => event.args[0] === 64 && event.result === 30))
  const final = parseUserProbe(reference)
  const parent = final.tasks[parentTaskId]
  const parentMemory = Buffer.from(final.memories.find(item => item.id === parent.user.memoryId).bytes, 'base64')
  assert.equal(parentMemory.readInt32LE(waited.args[2] >>> 0), 7 << 8)
  assert.equal(parentMemory.readInt32LE(1408), 17, 'Pinned raw C parent private_cookie')
  const child = final.tasks.find(task => task.id !== parentTaskId && task.user !== null)
  assert.ok(child && child.user.memoryId !== parent.user.memoryId)
  const childMemory = Buffer.from(final.memories.find(item => item.id === child.user.memoryId).bytes, 'base64')
  assert.equal(childMemory.readInt32LE(1408), 99, 'Pinned raw C child private_cookie')
  assert.ok(trace.some(event => event.kind === 'frame-enter' && event.taskId === child.id &&
    event.frame.descriptor.kind === 'user-entry' && event.frame.descriptor.entry.kind === 'callback' &&
    event.frame.descriptor.entry.arg === 42))
  const result = {
    format: 'chronolog-native-user-continuation-probe-result/v1', status: 'passed',
    programManifest: prepared.manifest, recipeSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    hostAdapterSha256: hash(await readFile(new URL('./kernel-user-host.mjs', import.meta.url))),
    initcpioSha256: hash(prepared.initcpio), deviceTreeSha256: hash(boot.deviceTree), clock: boot.clock,
    parentTaskId, childTaskId: child.id, childPid: cloned.result, waitStatus: parentMemory.readInt32LE(waited.args[2] >>> 0),
    waiting, final: restored.summary(), checkpointHash: hash(checkpoint), finalSnapshotHash: hash(reference),
    checks: {
      actualNativeCUserspace: true, actualLinuxSyscalls: true, fileRoundTrip: true, explicitCallbackClone: true,
      separateUserMemories: true, realWait4Suspension: true, reentrantKernelUserKernel: true,
      resumableHostFrames: true, freshKernelAndUserInstances: true, fixedInputSnapshotsEqual: true,
      noPrematureOrRepeatedPostludes: true, missingHostFrameRejected: true,
      retainedInstanceEquivalence: true, waitAndExitStatus: true, cleanKernelTermination: true,
      consoleDeviceImplemented: false, arbitraryUserModules: false, signalsAndUserExecReplacement: false,
      automaticInstructionFuel: false, untrustedSnapshotAdmission: false, acceptedDerivationProfile: false,
    },
  }
  await writeFile(resultFile, stringifyUserProbe(result, 2) + '\n')
  process.stdout.write(stringifyUserProbe(result, 2) + '\n')
} catch (error) {
  if (machine) await writeFile(join(work, 'kernel-user-blocked-checkpoint.json'), machine.snapshot() + '\n')
  const result = { format: 'chronolog-native-user-continuation-probe-result/v1', status: 'blocked', phase,
    error: error instanceof Error ? error.message : String(error), state: machine?.summary() }
  await writeFile(resultFile, stringifyUserProbe(result, 2) + '\n')
  process.stderr.write(stringifyUserProbe(result, 2) + '\n')
  process.exitCode = 1
}
