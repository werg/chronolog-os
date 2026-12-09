//! Shared machines: a Linux machine that belongs to the log, as the `vm/<name>` topic
//! (`machine-host/vm-topic.mjs`). It sleeps as state and wakes only for a command, which every
//! replica folds: from the submitter's attestation when it trusts the submitter, or by running it.
//!
//!   const m = await createMachine(app, { name: 'build', checkpointRoot })   // a booted machine's checkpoint
//!   const r = await runOnMachine(app, { name: 'build', cmd: 'make test' })   // { operationId, result }
//!
//! A command runs on the machine's image as the signer's own account and reads and writes the
//! shared drive; `session` continues a computation in memory (see `vm-topic.mjs`). Who a device
//! believes, and whether it attests what it runs for others, is its session's derive policy
//! (`LogApplicationSession.open({ derive })`).

import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  MACHINE_BUILTIN_ID, MACHINE_DESCRIPTOR_FORMAT, MACHINE_PROFILE, putMachineDescriptor,
  seedStandardModules, seedStandardPackages,
} from '@chronolog/materializer'
import { MerklePageFile, putPackageDag } from '@chronolog/records'
import { getCasBlob, readMachineCheckpoint } from '../../riscv-core/ts/index.mjs'
import { REACTOR_WASM_PATH } from '../../riscv-core/ts/reactor.mjs'
import { fromBridgeState } from './machine-host/server.mjs'

const HOST_DIR = resolve(import.meta.dirname, 'machine-host')
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const FIRST_PORT = 40_000
const MACHINE_RAM_BYTES = 1 << 30
const MACHINE_FUEL = 1_000_000_000

/** The topic of the shared machine `name`. */
export function machineTopic(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`VM_NAME_INVALID:${name}`)
  return `vm/${name}`
}

/**
 * A machine checkpoint (`TendrilMachine.checkpoint().checkpointRoot`) as the state a shared machine
 * starts from (`chronolog-machine/v1`): its device snapshot as a page file, its RAM pages, and the
 * 9P server's open files.
 */
export async function machineFromCheckpoint(cas, checkpointRoot) {
  const manifest = await readMachineCheckpoint({ cas, checkpointRoot })
  const snap = await getCasBlob(cas, manifest.deviceSnapRoot)
  const file = new MerklePageFile({ dbRoot: null, cas, partition: 'public', pageSize: 65536, onMissingCas: h => { throw new Error(`VM_CHECKPOINT_MISSING:${h}`) } })
  file.writeFrom(0, snap)
  return {
    format: 'chronolog-machine/v1',
    snapshot: `cas:sha256-${file.commit()}`,
    ramRoot: `cas:sha256-${manifest.ramRoot}`,
    ramSize: manifest.ramSize,
    profile: 1,
    device: { ninep: fromBridgeState(manifest.bridgeState, h => Buffer.from(h, 'hex').toString('base64')), nextPort: FIRST_PORT },
  }
}

const installed = new WeakMap()

/**
 * Put the machine host in `cas`: the canonical emulator, the device host package and the
 * descriptor that names them (`chronolog-machine-descriptor/v1`), and the `vm/<name>` topic's
 * program. Returns refs: `descriptor`; the topic program's `module` and `imports`; and what the
 * descriptor names, `emulator` (a bare hash, as `chronolog:machine` grants it), `host` and `hostImports`.
 */
export function installMachineHost(cas) {
  let done = installed.get(cas)
  if (done === undefined) {
    done = (async () => {
      const emulator = await cas.put(new Uint8Array(readFileSync(REACTOR_WASM_PATH)), [], 'public')
      const files = Object.fromEntries(readdirSync(HOST_DIR).filter(n => n.endsWith('.mjs') && n !== 'vm-topic.mjs').map(n => [n, readFileSync(resolve(HOST_DIR, n), 'utf8')]))
      const host = await putPackageDag(cas, { name: 'chronolog/machine-host', version: '1.0.0', runtime: 'esm-quickjs', files, exports: { '.': 'entry.mjs' }, builtins: ['chronolog:machine', 'chronolog:crypto'] }, 'public')
      const hostImports = await seedStandardPackages(cas)
      const descriptor = await putMachineDescriptor(cas, {
        format: MACHINE_DESCRIPTOR_FORMAT, profile: MACHINE_PROFILE, emulator: `cas:sha256-${emulator}`, builtin: MACHINE_BUILTIN_ID,
        host: { module: host.ref, imports: hostImports }, maxRamBytes: MACHINE_RAM_BYTES, maxFuel: MACHINE_FUEL,
      })
      const topic = await putPackageDag(cas, { name: 'chronolog-os/vm-topic', version: '1.0.0', runtime: 'esm-quickjs', files: { 'index.mjs': readFileSync(resolve(HOST_DIR, 'vm-topic.mjs'), 'utf8') }, exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive', 'chronolog:crypto'] }, 'public')
      return { descriptor, module: topic.ref, imports: await seedStandardModules(cas), emulator, host: host.ref, hostImports }
    })()
    installed.set(cas, done)
  }
  return done
}

/**
 * Bind and start the shared machine `name` from a booted machine's checkpoint. The topic lives in
 * the drive's domain (`domain`, `drive`), so a command and its drive writes are one atomic fact.
 * The binding and the `init` fact declare what they name (descriptor, emulator, host, the machine's
 * pages), and the session publishes it with them.
 */
export async function createMachine(app, { name, checkpointRoot, domain = 'os', drive = 'vfs' }) {
  const topic = machineTopic(name)
  const { descriptor, module, imports } = await installMachineHost(app.cas)
  const bound = await app.session.bindTopic({ domain, topic, module, imports, config: { derive: { descriptors: [descriptor] } } })
  if (!bound.ok) throw new Error(`VM_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  const machine = await machineFromCheckpoint(app.cas, checkpointRoot)
  const init = await app.session.authorCommand({ domain, topic, command: 'init', input: { machine, drive } })
  if (init.provisionalOutcome?.status !== 'accepted') throw new Error(`VM_INIT_REJECTED:${init.provisionalOutcome?.reason ?? 'rejected'}`)
  await app.sync()
  return { topic, state: await app.query(topic, null) }
}

/**
 * Run a command on the shared machine `name` as this device's member, attested by this device, and
 * wait until it is settled. `stdin` is text or bytes; `session` continues a computation in memory,
 * `requires: { step }` makes the session's position a precondition. Returns `{ operationId, result }`
 * (`result`: `{ exitCode, stdout, stderr, user }`, or null when the command was refused, with `code`).
 */
export async function runOnMachine(app, { name, cmd = null, argv = null, stdin = null, cwd = null, env = null, timeoutMs = null, accountName = null, session = null, requires = null, maxCycles = null, domain = 'os', drive = 'vfs', operationId = null }) {
  const topic = machineTopic(name)
  const id = operationId ?? `vm.${globalThis.crypto.randomUUID()}`
  const command = {
    ...(argv !== null ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
    ...(stdin !== null ? { stdin: Buffer.from(stdin).toString('base64') } : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(timeoutMs !== null ? { timeoutMs } : {}),
    ...(accountName !== null ? { name: accountName } : {}),
  }
  const written = await app.session.authorCommand({
    domain, topic, command: 'run', commandId: id, attest: true,
    input: { command, ...(session !== null ? { session } : {}), ...(requires !== null ? { requires } : {}), ...(maxCycles !== null ? { maxCycles } : {}) },
    more: [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }],
  })
  await app.sync()
  const found = await machineResult(app, { name, operationId: id })
  if (found !== null) return { operationId: id, result: found.result }
  return { operationId: id, result: null, code: written.provisionalOutcome?.reason ?? 'vm:not_settled' }
}

/** A recent command's settled result on the shared machine `name`, or null (refused, or no longer kept). */
export async function machineResult(app, { name, operationId }) {
  return app.query(machineTopic(name), { query: 'result', operationId })
}
