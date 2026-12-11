// SPDX-License-Identifier: MIT
import { verifyMutations } from './mutation-runner.mjs'

const native = 'experiments/linux-reentry/kernel-'
const host = native + 'auto-host.mjs'
const topic = native + 'reentry-topic.mjs'
const receipt = native + 'reentry-receipt.mjs'
const scheduler = 'packages/wasm-os/src/proc-tree.mjs'
const osTopic = 'packages/wasm-os/src/os-topic.mjs'
const accounts = 'packages/wasm-os/src/accounts.mjs'
const sites = [
  ['tests/native-replay.test.mjs', 'cold replay preserves bytes, work and ordered cuts, seed 7', host, [
    ['transition.initialFuel - fuel.value)', 'transition.initialFuel - fuel.value + 1n)', 'exact transition charge'],
    ['machineStats.transitions++', 'machineStats.transitions += 2', 'one transition per cut'],
    ["'userStops' : 'kernelStops'", "'userStops' : 'userStops'", 'one stop per cut'],
  ]],
  ['tests/native-replay.test.mjs', 'a new manifest cannot relabel a checkpoint with a different snapshot digest',
    native + 'checkpoint-cas.mjs', [
      [' && digest(snapshot) === manifest.snapshotSha256', '', 'snapshot digest mismatch'],
    ]],
  ['tests/native-reentry-reducer.test.mjs', 'a cancellation at the live cut fences stale workers and produces no completion', topic, [
    ['tx.payload?.predecessor !== requests[from].predecessor', 'false', 'late-cancel settlement'],
    ["status: 'cancelled'", "status: 'runnable'", 'cancellation did not fence worker'],
    ['through === maxTransitions', 'through <= maxTransitions', 'unfinished prefix emitted a receipt'],
  ]],
  ['tests/native-reentry-reducer.test.mjs', 'a completed prefix has one settled receipt across retries, lost replies and a reopened device', topic, [
    ['stateRef: state.stateRef', 'stateRef: state.predecessor', 'receipt names wrong successor'],
  ]],
  ['tests/native-receipt.test.mjs', 'only the exact completed prefix on the original log may release a receipt', receipt, [
    ['receipt.id !== input.arguments?.effectId', 'false', 'receipt id'],
    ['receipt.topic !== topic', 'false', 'receipt topic'],
    ['output.sequence > maxTransitions', 'false', 'terminated horizon'],
    ["output.status !== 'runnable'", 'false', 'cancelled receipt'],
    ...['logId', 'definition', 'predecessor', 'sequence', 'stateRef'].map(field => {
      const expected = ['logId', 'definition'].includes(field) ? field : 'output.' + field
      return ['receipt.payload.' + field + ' !== ' + expected, 'false', 'mismatched ' + field]
    }),
  ]],
  ['tests/proc-schedule.test.mjs', 'only runnable work is scheduled at an exact clock boundary', scheduler, [
    ['if (p.httpRequest) continue', '', 'runnable set'],
    ['p.nextDeadlineMs <= nowMs) due.push', 'p.nextDeadlineMs < nowMs) due.push', 'runnable set'],
    ['p.step === 0', 'true', 'runnable set'],
  ]],
  ['tests/os-hardening.test.mjs', 'caller env cannot spoof USER, UID, HOME, policy.env or CHRONOLOG_PACKAGES', osTopic, [
    ['!RESERVED_ENV.has(k)', 'true', 'caller must not inject CHRONOLOG_PACKAGES'],
    ['...callerEnv,\n        ...state.policy?.env,\n        USER:', '...state.policy?.env,\n        ...callerEnv,\n        USER:', 'reserved and policy env must not be spoofed'],
  ]],
  ['tests/os-hardening.test.mjs', 'guests cannot signal or kill another user process via bus or direct signalProc', scheduler, [
    ["return allowBusSignals === true && proc.permissions?.signal === 'anyone'", 'return true', 'guest bus signal must not kill another user process'],
    ["if (rule === 'writers' && !busAllowsGuests) return true", "if (rule === 'writers') return true", 'guest bus send must not bypass writers deliver permission'],
    ['if (!canRelayBusAction(targetProc, op, { allowBusSignals, busAllowsGuests })) continue', '', 'guest bus signal must not kill another user process'],
  ]],
  ['tests/os-hardening.test.mjs', 'anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', accounts, [
    ["const restricted = isAnonymousGuest(tx) && ctx.config?.anonymousNames !== 'allow'", 'const restricted = false', 'anonymous participant must not claim custom username by default'],
    ["const allowCustom = !anon || ctx.config?.anonymousNames === 'allow'", 'const allowCustom = true', 'anonymous guest must receive friendly word-list anon name'],
  ]],
]

await verifyMutations({
  inputs: ['experiments/linux-reentry', 'packages/wasm-os/src',
    'packages/wasm-os/artifacts', 'packages/wasm-os/package.json',
    'tests/chaos/harness.mjs', 'tests/native-snapshot-fixture.mjs'],
  sites,
  expected: 27,
})
