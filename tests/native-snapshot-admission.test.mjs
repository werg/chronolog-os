import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeSnapshotFixture as fixture } from './native-snapshot-fixture.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { admitAutomaticSnapshot } from '../experiments/linux-wasm/kernel-auto-state.mjs'
import { admitAutomaticMachineSnapshot } from '../experiments/linux-reentry/kernel-snapshot-admission.mjs'

const PAGE = 65_536

test('ordinary declared guest traps publish no successor and leave a cold-retryable predecessor', () => {
  const trappingConfig = fixture({ trapAt: 12 })
  const machine = createAutomaticUserMachine(trappingConfig)
  machine.advance({ maxFuel: 1_000_000, quantumFuel: PAGE + 9 })
  const predecessor = machine.snapshot()
  const retained = machine.advance({ maxFuel: 1_000_000, quantumFuel: 10 })
  assert.deepEqual(retained, { status: 'failed', error: 'unreachable', successor: null })
  assert.throws(() => machine.snapshot(), /FAILED_NO_SUCCESSOR/u)
  const cold = createAutomaticUserMachine(trappingConfig, predecessor)
  assert.deepEqual(cold.advance({ maxFuel: 1_000_000, quantumFuel: 10 }), retained)
  assert.throws(() => cold.snapshot(), /FAILED_NO_SUCCESSOR/u)
  // The program's normal path traps at its twelfth iteration. A shorter finite
  // prefix remains runnable from the exact unmodified ninth-iteration image.
  const retry = createAutomaticUserMachine(trappingConfig, predecessor)
  assert.equal(retry.advance({ maxFuel: 1_000_000, quantumFuel: 1 }).status, 'suspended')
  assert.equal(createAutomaticUserMachine(trappingConfig, predecessor).snapshot(), predecessor)
})

test('an inconsistent or over-limit snapshot is refused and the predecessor stays usable', () => {
  const config = fixture(), machine = createAutomaticUserMachine(config)
  machine.advance({ maxFuel: 1_000_000, quantumFuel: PAGE + 9 })
  const text = machine.snapshot(), forged = parseUserProbe(text)
  forged.host.activeInvocation.taskId = 0 // a task the snapshot does not have
  assert.throws(() => createAutomaticUserMachine(config, stringifyUserProbe(forged)), /NATIVE_SNAPSHOT_INVALID:/u)
  const { format, binding } = parseUserProbe(text)
  assert.throws(() => admitAutomaticMachineSnapshot(text, { ...config, format, binding, limits: { maximumImageBytes: PAGE } }), /memory-capacity/u)
  assert.equal(createAutomaticUserMachine(config, text).snapshot(), text)
})

test('a forged or foreign Linux-wasm snapshot is refused', () => {
  const context = { format: 'f', binding: 'here', programs: { kernel: { hash: 'k' }, user: { hash: 'u' } } }
  const foreign = stringifyUserProbe({ format: 'f', binding: 'elsewhere', programs: { kernel: 'k', user: 'u' },
    memories: [], host: {}, machineStats: {}, main: {}, tasks: [] })
  assert.throws(() => admitAutomaticSnapshot(foreign, context), /SNAPSHOT_BINDING/u)
  assert.throws(() => admitAutomaticSnapshot(foreign, context, '0'.repeat(64)), /SNAPSHOT_DIGEST/u)
})
