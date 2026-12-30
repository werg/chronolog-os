// SPDX-License-Identifier: MIT
// Regression coverage for correctness, performance, and bundle-boundary fixes across chronolog-os.
import assert from 'node:assert/strict'
import test from 'node:test'
import { notaryPolicy } from '@chronolog/peer-session'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { readDriveFile } from '../packages/wasm-os/src/drive-read.ts'
import { classifyEffectCommand, commandNames, effectsForJob, SHELL_BUILTINS } from '../packages/wasm-os/src/effect-jobs.ts'
import { ENV_PRESETS } from '../packages/wasm-os/src/env.ts'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import { IMAGE_SOURCES } from '../packages/wasm-os/src/image-cache.ts'
import { allowsSite, networkAccess } from '../packages/wasm-os/src/network.ts'
import { osSettlement, osTopic, OWNER_SETTLEMENT } from '../packages/wasm-os/src/os-name.ts'
import { createProcessCoprocessor } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { guardSave, validProcSubmission } from '../packages/wasm-os/src/proc-interactions.ts'
import { openProcessInput, writtenAtOnce } from '../packages/wasm-os/src/process-input.ts'
import { processesOf } from '../packages/wasm-os/src/processes.ts'
import { concealHead, concealing, concealIssued, keepSecret, memoryVault } from '../packages/wasm-os/src/vault.ts'
import { waitsForAccount } from '../packages/wasm-os/src/waits-for.ts'
import type { CasRef, CommandUpdate, ProcRecord, ProcView } from '../packages/wasm-os/src/shapes.ts'
import { tempDir } from './temp-dir.ts'

test('effect-jobs skips $((...)) arithmetic expansion, keeps non-interactive sqlite3 oneshot, and marks node/bun http', () => {
  assert.deepEqual(commandNames('echo $((6 * 7)) | wc -c'), ['echo', 'wc'])
  assert.deepEqual(commandNames('x=$((1+2)); printf "%d\n" $((x * 3))'), ['printf'])

  const jobs = new Set(['sh', 'sqlite3', 'node', 'bun', 'bunx'])
  assert.equal(classifyEffectCommand('sqlite3 /mnt/app.db "SELECT 1"', jobs).mode, 'oneshot')
  assert.equal(classifyEffectCommand('sqlite3 -cmd ".tables" /mnt/app.db', jobs).mode, 'oneshot')
  assert.equal(classifyEffectCommand('sqlite3 --version', jobs).mode, 'oneshot')
  assert.equal(classifyEffectCommand('sqlite3 /mnt/app.db', jobs).mode, 'job')

  assert.ok(effectsForJob('node').includes('http'))
  assert.ok(effectsForJob('bun').includes('http'))
  assert.ok(effectsForJob('bunx').includes('http'))
  assert.ok(SHELL_BUILTINS.includes('cd') && SHELL_BUILTINS.includes('export') && Object.isFrozen(SHELL_BUILTINS))
})

test('waitsForAccount ignores exited and killed processes', () => {
  const account = 'a'.repeat(64)
  assert.equal(waitsForAccount({ status: 'waiting', waitsFor: [account] }, account), true)
  assert.equal(waitsForAccount({ status: 'exited', waitsFor: [account] }, account), false)
  assert.equal(waitsForAccount({ status: 'killed', waitsFor: [account] }, account), false)
  assert.equal(waitsForAccount({ status: 'waiting', waitsFor: [account] }, 'b'.repeat(64)), false)
})

test('proc-coprocessor resets burst budget on settle while keeping monotonic stepsTaken and kills over-budget steps', async () => {
  let proc = { step: 0, status: 'yielded', incarnation: 1, checkpointRoot: 'cas:sha256-' + '1'.repeat(64) }
  const cp = createProcessCoprocessor({
    pid: 'shell',
    maxQuanta: 2,
    getProc: () => proc,
    stepProc: async () => {
      proc = { ...proc, step: proc.step + 1, status: proc.step % 2 === 1 ? 'waiting' : 'yielded' }
      return { stepped: true, yielded: proc.status === 'yielded', proc }
    },
  })
  try {
    // First burst: 2 steps -> settles to waiting
    assert.equal((await cp.tick()).action, 'stepped')
    assert.equal((await cp.tick()).action, 'stepped')
    assert.equal((await cp.tick()).action, 'settled')
    assert.equal(cp.stepsTaken, 2)
    // Second burst after new input: must NOT hit lifetime budget!
    proc = { ...proc, status: 'yielded' }
    assert.equal((await cp.tick()).action, 'stepped')
    assert.equal((await cp.tick()).action, 'stepped')
    assert.equal(cp.stepsTaken, 4)
  } finally {
    cp.stop()
  }

  // Over-budget (`vm:fuel_exhausted`) without shrinkage invokes killProc
  let killed: string | null = null
  const overCp = createProcessCoprocessor({
    pid: 'huge',
    getProc: () => ({ step: 1, status: 'yielded', incarnation: 1, checkpointRoot: 'cas:sha256-' + '2'.repeat(64) }),
    stepProc: async () => { throw Object.assign(new Error('vm:fuel_exhausted'), { reason: 'vm:fuel_exhausted' }) },
    killProc: pid => { killed = pid },
  })
  try {
    await assert.rejects(() => overCp.tick(), /vm:fuel_exhausted/)
    assert.equal(killed, 'huge')
  } finally {
    overCp.stop()
  }
})

test('readDriveFile short-circuits blob-backed files in one query and returns a defensive copy', async () => {
  const payload = new Uint8Array(200_000)
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
  const ref = ('cas:sha256-' + 'a'.repeat(64)) as CasRef
  let queries = 0
  let blobReads = 0
  const blobs = new Map<CasRef, Uint8Array>()
  const app = {
    content: {
      async get(hash: string) {
        blobReads++
        return hash === 'a'.repeat(64) ? payload : null
      },
    },
  }
  const query = async (_drive: string, req: { query: string, arguments: { offset?: number, length?: number } }) => {
    queries++
    if (req.query === 'stat') return { kind: 'file', size: payload.byteLength, version: 3, pageRoot: null, ref }
    return { size: payload.byteLength, offset: req.arguments.offset ?? 0, length: req.arguments.length ?? payload.byteLength, pageRoot: null, ref, version: 3 }
  }
  const got = await readDriveFile(app, query, 'vfs', '/big.bin', { blobs, partBytes: 65536 })
  assert.ok(got)
  assert.deepEqual(got, payload)
  assert.equal(queries, 2, 'only stat + single readRange(0), never ceil(size/64KiB) queries')
  assert.equal(blobReads, 1)
  // Mutating returned buffer does not corrupt cached blob
  got[0] = (got[0] ?? 0) ^ 0xff
  const again = await readDriveFile(app, query, 'vfs', '/big.bin', { expect: { size: payload.byteLength, version: 3, pageRoot: null, ref }, blobs, partBytes: 65536 })
  assert.equal(again[0], payload[0])
  assert.equal(blobReads, 1)
})

test('vault concealHead hoists vault.all(), concealing handles split chunks, and concealIssued conceals tokens', async () => {
  const base = memoryVault()
  let allCalls = 0
  const vault = {
    all: async () => { allCalls++; return base.all() },
    put: base.put,
    delete: base.delete,
  }
  const existing = await keepSecret(base, 'super-secret-token-123456', ['https://api.example.test'], 'api')
  const headers: [string, string][] = Array.from({ length: 20 }, (_, i) => [`x-h-${i}`, i === 5 ? `val=${existing.value}` : `plain-${i}`])
  headers.push(['set-cookie', 'sid=cookie-secret-abcdef123456; HttpOnly'])
  const concealed = await concealHead(vault, 'https://api.example.test', headers)
  assert.equal(allCalls, 2, '1 hoisted vault.all() + 1 inside keepSecret for set-cookie (not 20+)')
  assert.equal(concealed[5]![1], `val=${existing.placeholder}`)
  assert.match(concealed.at(-1)![1], /chronolog-secret-[0-9a-f]{32}/u)

  const stream = concealing([existing])
  const enc = new TextEncoder(), dec = new TextDecoder()
  const out1 = stream.push(enc.encode('prefix super-secret-'))
  const out2 = stream.push(enc.encode('token-123456 suffix'))
  const out3 = stream.end()
  assert.equal(dec.decode(out1) + dec.decode(out2) + dec.decode(out3), `prefix ${existing.placeholder} suffix`)

  const issuedBody = await concealIssued(base, 'https://api.example.test', [['content-type', 'application/json']], enc.encode(JSON.stringify({ access_token: 'brand-new-oauth-token-9999', ok: true })))
  const parsed = JSON.parse(dec.decode(issuedBody))
  assert.equal(parsed.ok, true)
  assert.match(parsed.access_token, /^chronolog-secret-[0-9a-f]{32}$/u)
})

test('networkAccess normalizes default ports on wildcard sites and rejects invalid ports', () => {
  const access = networkAccess(['https://*.example.com:443', 'http://*.example.com:80'])
  assert.deepEqual(access, ['http://*.example.com', 'https://*.example.com'])
  assert.equal(allowsSite(access, 'https://api.example.com'), true)
  assert.equal(allowsSite(access, 'http://api.example.com'), true)
  assert.throws(() => networkAccess(['https://*.example.com:99999']), /NETWORK_ACCESS_INVALID/)
})

test('guardSave and validProcSubmission honor custom drive topic', () => {
  const reads = { '/a.txt': { kind: 'file' as const, version: 2, opId: 'op1', pageRoot: 'cas:sha256-' + '3'.repeat(64) } }
  const guard = guardSave([{ command: 'writeFile', arguments: { path: '/a.txt' } }], reads, reads, 'vfs/custom')
  assert.equal(guard.topic, 'vfs/custom')
  const task = {
    id: 'op-1',
    intent: {
      pid: 'p1',
      submission: {
        operationId: 'op-1',
        expects: [] as never[],
        updates: [guard, { topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid: 'p1', kind: 'stdin', data: 'y\n', step: true } } }],
      },
    },
  }
  assert.equal(validProcSubmission(task, 'procs', 'vfs/custom'), true)
  assert.equal(validProcSubmission(task, 'procs', 'vfs'), false)
})

test('process-input tracks interact commands in own lastInput so subsequent typing does not fail proc:input_moved', async () => {
  const seenUpdates: CommandUpdate[][] = []
  let seq = 0
  let currentProc: ProcView = { pid: 'p1', status: 'waiting', waitReason: 'stdin', stateRoot: 'r0', incarnation: 1, lastInput: undefined, tty: { cols: 80, rows: 24, raw: true } }
  const app = writtenAtOnce(async updates => {
    seenUpdates.push([...updates])
    return updates.map(() => `cmd-${++seq}`)
  })
  const input = openProcessInput({ app, pid: 'p1', proc: () => currentProc })
  input.act({ kind: 'steps', steps: [{ data: 'y', expect: { status: 'stdin' } }] }, { now: true })
  await new Promise(r => setTimeout(r, 20))
  // Log has not yet reported the new lastInput, and user types next keystroke immediately
  input.act({ kind: 'text', data: 'x' }, { now: true })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(seenUpdates.length, 2)
  assert.equal(seenUpdates[0]![0]!.command, 'interact')
  assert.equal(seenUpdates[1]![0]!.input.arguments.inputAfter, 'cmd-1')
})

test('processesOf comparator is strictly antisymmetric on number collisions', () => {
  const makeProc = (pid: string): ProcRecord => ({
    pid, parentPid: null, children: [], owner: 'a'.repeat(64), ownerKey: 'a'.repeat(64),
    descriptorRef: ('cas:sha256-' + '1'.repeat(64)) as CasRef, programRef: null, lifecycle: 'resident',
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 1000, quantumFuel: 500, onSuspend: 'checkpoint' },
    capabilities: {}, permissions: { compute: 'owner', deliver: 'owner', signal: 'owner', fork: 'owner' },
    entry: '_start', wasi: true, args: [], argv: ['node', 'app.js'], env: {}, cwd: '/mnt', tty: null,
    status: 'waiting', waitReason: 'stdin', httpRequest: null, fuelUsed: '0', openFds: [], incarnation: 1,
    step: 1, checkpointRoot: null, ramRoot: null, stepHistory: [], pendingContinuation: null, inbox: [],
    stdout: '', stdoutDelta: '', stderr: '', frame: null, resultValue: null, exitCode: null, lastSignal: null,
    nextDeadlineMs: null, stateRoot: 's', createdAtMs: 0, startedMs: 0, lastTimeMs: 0,
  })
  // Force hash collision on number by returning constant sha256
  const list = processesOf(['procs'], { principal: 'a'.repeat(64), identity: 'member', admin: true }, {
    stateOf: () => ({ procs: { 'job-b': makeProc('job-b'), 'job-a': makeProc('job-a') } }),
    accounts: {},
    sha256: () => '0'.repeat(64),
    principalOf: id => id,
  })
  assert.deepEqual(list.map(p => p.pid), ['job-a', 'job-b'])
})

test('osSettlement matches notaryPolicy without loading peer-session root and validates timing options', () => {
  const voter = 'c'.repeat(64)
  assert.deepEqual(osSettlement(null), OWNER_SETTLEMENT)
  assert.deepEqual(osSettlement({ voterId: voter }, { quietMs: 250 }), notaryPolicy(voter, { quietMs: 250 }))
  assert.throws(() => osSettlement({ voterId: voter }, { bogus: 1 } as never), /OPTION_UNKNOWN:bogus/)
  assert.equal(osTopic('dev'), 'os/dev')
  assert.throws(() => osTopic('../bad'), /OS_NAME_INVALID/)
})

test('friendly-errors lists real presets, explains previously unmatched codes, and selects innermost repeated code', () => {
  const presetErr = explainFailure('SANDBOX_UNKNOWN_PRESET')
  assert.ok(presetErr)
  const listed = presetErr.next.replace(/^Use one of:\s*|\.\s*$/gu, '').split(/,\s*/u)
  for (const name of listed) assert.ok(Object.hasOwn(ENV_PRESETS, name), `recommended preset ${name} must exist in ENV_PRESETS`)

  for (const code of [
    'NETWORK_ACCESS_INVALID', 'HTTP_SECRET_ELSEWHERE', 'OS_RECEIPT_MISMATCH', 'LIVE_PROCESS_ENDED',
    'RUN_BUNDLE_INVALID', 'db:no_database', 'output:mismatch', 'template:stale', 'sudo:denied', 'proc:live_closed',
  ]) {
    const explained = explainFailure(code)
    assert.ok(explained, `expected explanation for ${code}`)
    assert.equal(explained.code, code)
  }
  const repeated = explainFailure('OS_EXEC_REFUSED:proc:compute_denied:OS_EXEC_REFUSED')
  assert.equal(repeated?.code, 'OS_EXEC_REFUSED', 'last occurrence wins when repeated at end')
})

test('cli --help/-h works on all subcommands and env remove reports missing manifest', async t => {
  for (const argv of [['--help'], ['-h'], ['zk', '--help'], ['zk', '-h'], ['os', '--help'], ['run', '--help']]) {
    const out = await runCli(argv)
    assert.equal(typeof out, 'string')
    assert.match(out as string, /chronolog env init/u)
  }
  const dir = tempDir(t, 'cli-empty-')
  await assert.rejects(() => runCli(['env', 'remove', 'jq', '--manifest', `${dir}/chronolog.env.json`]), /ENV_MANIFEST_MISSING/)
})

test('IMAGE_SOURCES tracks bun-image, program-limits, os-name, and start-files', () => {
  for (const file of ['bun-image.mjs', 'program-limits.mjs', 'os-name.mjs', 'start-files.mjs']) {
    assert.ok(IMAGE_SOURCES.includes(file), `IMAGE_SOURCES missing ${file}`)
  }
})
