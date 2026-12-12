// SPDX-License-Identifier: MIT
import { verifyMutations } from './mutation-runner.mjs'

const native = 'experiments/linux-reentry/kernel-'
const host = native + 'auto-host.mjs'
const topic = native + 'reentry-topic.mjs'
const receipt = native + 'reentry-receipt.mjs'
const scheduler = 'packages/wasm-os/src/proc-tree.mjs'
const osTopic = 'packages/wasm-os/src/os-topic.mjs'
const accounts = 'packages/wasm-os/src/accounts.mjs'
const osBrowser = 'packages/wasm-os/src/os-browser.mjs'
const procTopic = 'packages/wasm-os/src/proc-tree-topic.mjs'
const stagedTopic = 'packages/wasm-os/src/staged-topic.mjs'
const services = 'packages/wasm-os/src/os-services-topic.mjs'
const packageCheck = 'scripts/check-wasm-os-package.mjs'
const hardening = 'tests/os-hardening.test.mjs'
const posix = 'packages/wasm-os/src/posix/'
const sites = [
  ['tests/env-cli.test.mjs', 'lockEnv normalizes declared trust before resolving packages',
    'packages/wasm-os/src/env.mjs', [
      ['manifest.trustPolicy === undefined', 'manifest.trustPolicy == null', 'invalid trust must fail before package resolution'],
    ]],
  ['tests/posix-dlopen-router.test.mjs', 'putPythonLibrary locks loadable Wasm PIC members and rejects native wheels',
    'packages/wasm-os/src/python-libs.mjs', [
      ['!WebAssembly.validate(data)', 'false', 'invalid wheel binary must be refused'],
      ["!path.endsWith('.so')", 'false', 'invalid wheel binary must be refused'],
    ]],
  ['tests/wasi-porter-abi.test.mjs', 'packaged starter commands must pass the same ABI gate as ported tools',
    packageCheck, [
      ['validateWasiAbi(bytes,', 'void (bytes,', 'packaged command cannot bypass ABI validation'],
    ]],
  ['tests/posix-spawn-fork-mmap.test.mjs', 'spawn actions, signal status, nonblocking wait and pipe endpoint lifetimes',
    posix + 'process-ext.mjs', [
      ["if (!reader.refs) fail('EPIPE')", '', 'last reader must close'],
    ]],
  ['tests/posix-spawn-fork-mmap.test.mjs', 'Asyncify rewinds both branches from the same fork, including locals, globals and CoW pages',
    posix + 'fork-asyncify.mjs', [
      ['memory: image.clone(), result: 0', 'memory: image.clone(), result: 1', 'child return from fork'],
    ]],
  ['tests/posix-spawn-fork-mmap.test.mjs', 'mmap faults before mutation, lazily pages private data and commits only dirty shared pages to CAS',
    posix + 'mmap.mjs', [
      ['touched.some(p =>', 'touched.slice(0, 1).some(p =>', 'cross-page protection'],
    ]],
  ['tests/posix-pthreads-sockets.test.mjs', 'fuel quanta replay identical Asyncify stacks, memory and exact charge after a cold cut',
    posix + 'pthreads.mjs', [
      ['state.fuel++', 'state.fuel += 2', 'one charge per actual poll'],
    ]],
  ['tests/posix-pthreads-sockets.test.mjs', 'loopback datagrams preserve packet boundaries and deny external addresses',
    posix + 'loopback-sockets.mjs', [
      ["address?.host !== '127.0.0.1'", 'false', 'external bind denied'],
    ]],
  ['tests/posix-dlopen-router.test.mjs', 'real dylink.0 PIC relocates memory and functions, respects visibility and refcounts',
    posix + 'dlopen.mjs', [
      ['record.global && Object.hasOwn', 'Object.hasOwn', 'local symbols must stay private'],
    ]],
  ['tests/posix-dlopen-router.test.mjs', 'execution policy admits supported ELF64 and Wasm targets only',
    posix + 'runtime-router.mjs', [
      ["policy === 'wasm-only' &&", 'false &&', 'no kernel via wasm-only'],
    ]],
  ['tests/trust-policy.test.mjs', 'quorum requires distinct authenticated builders on one derivation and output',
    'packages/wasm-os/src/trust-policy.mjs', [
      ['signers.size < (k ?? 1)', 'signers.size < 1', 'one signer cannot satisfy quorum'],
      ['verifyBuilder?.(proof, binding) !== true', '!verifyBuilder?.(proof, binding)', 'builder must be explicitly verified'],
    ]],
  ['tests/wasi-porter-abi.test.mjs', 'wasi_ext imports require an explicit grant for the exact module and function',
    'scripts/validate-wasi-abi.mjs', [
      ['allow.includes(`${module}.${name}`)', 'true', 'wasi_ext must default to denied'],
    ]],
  ['tests/wasi-porter-abi.test.mjs', 'wasi-proc-v3 requires both exports and rejects unknown host capabilities',
    'scripts/validate-wasi-abi.mjs', [
      ["kind !== 'function' || !permitted", "kind !== 'function'", 'unexpected host import must fail'],
    ]],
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
  ['tests/env-proc-driver.test.mjs', 'a refused watch remains due on the next scan, an uncertain delivery is not blindly repeated', scheduler, [
    ['error instanceof ProcRefused', 'false', 'watch retry must depend on definite refusal'],
    ['error instanceof ProcRefused', 'true', 'watch retry must depend on definite refusal'],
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
  [hardening, 'runOnOs auto simulates and submits a mutating command with one Wasm execution', osBrowser, [
    ['app.simulate({ updates, operationId: id, authorTimeMs })', 'app.simulate({ updates })', 'one shell execution for simulate plus submit'],
  ]],
  [hardening, 'selective user reads preserve an unchanged derivation and invalidate a lookup when that user joins', osTopic, [
    ['delete env.CHRONOLOG_ACCOUNTS', 'env.CHRONOLOG_ACCOUNTS = JSON.stringify(accounts)', 'unrelated account addition must preserve the derivation key'],
    ['...(!pureMode ? { accounts } : {})', '...{}', 'shell must resolve the account by both UID and name'],
  ]],
  [hardening, 'native OS VFS policy checks direct and staged home/system writes', osBrowser, [
    ["return { accountsTopic, homePrefix, adminPaths,", 'return { accountsTopic, adminPaths,', 'native policy must prevent cross-home writes'],
    ["adminPaths = ['/system']", 'adminPaths = []', 'native policy must protect the system path from staged writes'],
    ['...(maxFileBytes !== undefined ? { maxFileBytes } : {})', '...{}', 'native policy must enforce the configured file size limit'],
  ]],
  [hardening, 'signed proc actions enforce writer and owner rules and ignore forged VFS bus entries', procTopic, [
    ["if (action === 'deliver' && permissions.deliver === 'writers') return denied('deliver')", '', 'direct guest delivery must not use a writer-only permission'],
    ['&& signalNames.has(input.signal)', '', 'invalid staged signals must not default to SIGTERM'],
  ]],
  [hardening, 'applyFrom accepts live signed output but refuses a replay of an earlier staged proc command', stagedTopic, [
    ['staged?.opId !== tx.opId || ', '', 'an earlier fact cannot replay an already consumed staged proc command'],
  ]],
  [hardening, 'anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', services, [
    ["if (args.topic !== ctx.config.accountsTopic) return fail(kind, 'source_denied')", '', 'mail applyFrom may only read its configured signed OS source'],
    ["if (!isAdmin(tx, ctx)) return fail('sudo', 'admin_only')", '', 'guest must not approve sudo'],
    ["if (old.status !== 'pending') return fail('sudo', 'already_decided')", '', 'decision must not change after settlement'],
  ]],
  ['tests/wasm-os-package.test.mjs', 'artifact verification rejects builder env and credential-shaped bytes without printing them', packageCheck, [
    ['buildEnv.test(text) || credential.test(text)', 'false', 'credential-bearing artifact must be rejected without disclosing the marker'],
  ]],
  ['tests/os-hardening.test.mjs', 'anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', accounts, [
    ["const restricted = isAnonymousGuest(tx) && ctx.config?.anonymousNames !== 'allow'", 'const restricted = false', 'anonymous participant must not claim custom username by default'],
    ["const allowCustom = !anon || ctx.config?.anonymousNames === 'allow'", 'const allowCustom = true', 'anonymous guest must receive friendly word-list anon name'],
  ]],
]

await verifyMutations({
  inputs: ['experiments/linux-reentry', 'packages/wasm-os/src',
    'packages/wasm-os/artifacts', 'packages/wasm-os/package.json',
    'packages/wasm-os-tools', 'packages/wasm-os-apps', packageCheck,
    'scripts/validate-wasi-abi.mjs', 'tests/chaos/harness.mjs', 'tests/native-snapshot-fixture.mjs'],
  sites,
  expected: 54,
})
