// SPDX-License-Identifier: MIT
// Smoke runs: `--version`, then `--help`, under the Chronolog OS runtime (WASI) or in a reducer
// machine (static rv64). A smoke pass means the program started, ran and exited without a trap;
// it does not mean every feature works.
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osSettlement, runOnOs } from '../wasm-os/src/os.mjs'
/** @import { Session } from '../wasm-os/src/shapes.mjs' */

/** @typedef {{ pass: boolean, reason?: string, exitCode?: number | null, firstLine?: string, enosys?: boolean }} Judged */
/** @typedef {{ pass: boolean, runtime: string, tries: (Judged & { args: string[] })[] }} CommandSmoke */
/** @typedef {{ pass: boolean, commands: Record<string, CommandSmoke> }} SmokeSummary one package's commands */
/** @typedef {{ result?: { exitCode: number | null, stdout?: string, stderr?: string } | null, code?: string }} SmokeRun */

const TRAP = /\b(?:trap|unreachable|RuntimeError|out of bounds|stack overflow|fuel exhausted|out of fuel)\b/iu
const ENOSYS = /function not implemented|not supported|ENOSYS|Operation not permitted/iu

/**
 * Judge one run's result.
 * @param {SmokeRun['result']} result
 * @param {string | null} [code]
 * @returns {Judged}
 */
export function judgeRun(result, code = null) {
  if (!result) return { pass: false, reason: code ?? 'no result' }
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (TRAP.test(result.stderr ?? '') || result.exitCode === 134) return { pass: false, reason: 'trap', firstLine: out.split('\n')[0].slice(0, 160) }
  const firstLine = out.split('\n').find(l => l.trim())?.slice(0, 160) ?? ''
  const pass = result.exitCode === 0 || (out.trim().length > 0 && /** @type {number} null compares as 0 */ (result.exitCode) < 126)
  return { pass, exitCode: result.exitCode, firstLine, enosys: ENOSYS.test(out) }
}

/** A fresh in-memory log with a drive, for smoke runs and tests. */
export async function openScratchLog(/** @type {string[]} */ topics = ['vfs', 'os/smoke', 'os/smoke-eh']) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  // The OS's own settlement; nothing here waits for finality.
  const genesis = await createLog(host, { finality: osSettlement(host.info()), creator: identity,
    domains: [{ domain: 'os', isDefaultDomain: true, topics }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    prefetch: false, derive: { policy: { mode: 'execute' }, attest: false } })
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })
  if (!bound.ok) throw new Error('SMOKE_VFS_BIND_REFUSED')
  await app.sync()
  return { app, host, genesis, identity }
}

/**
 * Smoke-run converted WASI commands. `packages`: `[{ name, pkgRef, exceptions }]` already in
 * `app.cas` (from packageOutput on the same CAS). One OS per exception profile.
 * @param {Session} app
 * @param {{ name: string, pkgRef: string, exceptions?: string | null }[]} packages
 */
export async function smokeWasi(app, packages, { maxFuel = 2_000_000_000 } = {}) {
  /** @type {Record<string, CommandSmoke>} */
  const results = {}
  for (const eh of [false, true]) {
    const group = packages.filter(p => (p.exceptions === 'wasm-eh-v1') === eh)
    if (!group.length) continue
    const name = eh ? 'smoke-eh' : 'smoke'
    await createOs(app, { name, packages: Object.fromEntries(group.map(p => [p.name, p.pkgRef])), maxFuel,
      ...(eh ? { exceptions: 'wasm-eh-v1' } : {}) })
    for (const p of group) {
      /** @type {CommandSmoke['tries']} */
      const tries = []
      for (const flag of ['--version', '--help']) {
        /** @type {SmokeRun} */
        const run = await runOnOs(app, { name, cmd: `/pkg/${p.name} ${flag} </dev/null`, ephemeral: 'always' }).catch(error => ({ code: /** @type {Error} */ (error).message }))
        const judged = judgeRun(run.result, run.code)
        tries.push({ args: [flag], ...judged })
        if (judged.pass) break
      }
      const last = /** @type {CommandSmoke['tries'][number]} both flags were tried or one passed */ (tries.at(-1))
      results[p.name] = { pass: last.pass, runtime: 'wasi-proc-v3', tries }
    }
  }
  return results
}

/**
 * Smoke-run converted static rv64 commands in a reducer machine `vm/<machine>` on `app`'s log
 * (which needs that topic and a drive). `packages`: `[{ name, pkgRef }]` (chronolog-tree/v1 refs in
 * `app.cas`). Each is written to the drive at /pkg/<name>/ and run as an ephemeral machine command.
 * @param {Session} app
 * @param {{ name: string, pkgRef: string }[]} packages
 */
export async function smokeRv64(app, packages, { machine = 'smoke' } = {}) {
  const { createMachine, runOnMachine } = await import('../vm/src/machines.mjs')
  const { installMachineCommand, runMachineCommand } = await import('../wasm-os/src/registry.mjs')
  await createMachine(app, { name: machine })
  /** @type {Record<string, CommandSmoke>} */
  const results = {}
  for (const p of packages) {
    await installMachineCommand(app, { name: p.name, ref: p.pkgRef })
    /** @type {CommandSmoke['tries']} */
    const tries = []
    for (const flag of ['--version', '--help']) {
      const run = /** @type {SmokeRun} */ (await runMachineCommand(app, { machine, name: p.name, args: [flag], runOnMachine, stdin: '', ephemeral: 'always' })
        .catch(error => ({ code: /** @type {Error} */ (error).message })))
      const judged = judgeRun(run.result, run.code)
      tries.push({ args: [flag], ...judged })
      if (judged.pass) break
    }
    results[p.name] = { pass: /** @type {CommandSmoke['tries'][number]} */ (tries.at(-1)).pass, runtime: 'linux-rv64-static', tries }
  }
  return results
}
