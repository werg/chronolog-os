// SPDX-License-Identifier: MIT
// Smoke runs: `--version`, then `--help`, under the Chronolog OS runtime. A smoke pass means the
// program started, ran and exited without a trap; it does not mean every feature works.
// (Static rv64 programs run in a reducer machine: packages/nix-autoport/smoke-rv64.mjs.)
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osSettlement, runOnOs } from '../os.ts'
import { COMMAND_SENDERS, RUN_CLOCK } from '../jobs.ts'
import type { Session } from '../shapes.ts'

export type Judged = { pass: boolean, reason?: string, exitCode?: number | null, firstLine?: string, enosys?: boolean }
export type CommandSmoke = { pass: boolean, runtime: string, tries: (Judged & { args: string[] })[] }
/** one package's commands */
export type SmokeSummary = { pass: boolean, commands: Record<string, CommandSmoke> }
export type SmokeRun = { result?: { exitCode: number | null, stdout?: string, stderr?: string } | null, code?: string }

const TRAP = /\b(?:trap|unreachable|RuntimeError|out of bounds|stack overflow|fuel exhausted|out of fuel)\b/iu
const ENOSYS = /function not implemented|not supported|ENOSYS|Operation not permitted/iu

/** Judge one run's result. */
export function judgeRun(result: SmokeRun['result'], code: string | null = null): Judged {
  if (!result) return { pass: false, reason: code ?? 'no result' }
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (TRAP.test(result.stderr ?? '') || result.exitCode === 134) return { pass: false, reason: 'trap', firstLine: (out.split('\n')[0] ?? '').slice(0, 160) }
  const firstLine = out.split('\n').find(l => l.trim())?.slice(0, 160) ?? ''
  // 126 and up are what a shell says of a program that did not start or was killed; 255 is C's exit(-1)
  const status = result.exitCode ?? 0
  const pass = status === 0 || (out.trim().length > 0 && (status < 126 || status === 255))
  return { pass, exitCode: result.exitCode, firstLine, enosys: ENOSYS.test(out) }
}

/** A fresh in-memory log with a drive, for smoke runs and tests. */
export async function openScratchLog(topics: string[] = ['vfs', 'os/smoke', 'os/smoke-eh']) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  // The OS's own settlement; nothing here waits for finality.
  const genesis = await createLog(host, { finality: osSettlement(host.info()), creator: identity,
    domains: [{ domain: 'os', isDefaultDomain: true, topics }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    prefetch: false, derive: { policy: { mode: 'execute' }, attest: false } })
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: (imports['chronolog/vfs'] as string), imports, config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } })
  if (!bound.ok) throw new Error('SMOKE_VFS_BIND_REFUSED')
  await app.sync()
  return { app, host, genesis, identity }
}

/**
 * Smoke-run converted WASI commands. `packages`: `[{ name, pkgRef }]` already in
 * `app.cas` (from packageOutput on the same CAS).
 */
export async function smokeWasi(app: Session, packages: { name: string, pkgRef: string }[], { maxFuel = 2_000_000_000 } = {}) {
  const results: Record<string, CommandSmoke> = {}
  if (!packages.length) return results
  await createOs(app, { name: 'smoke', packages: Object.fromEntries(packages.map(p => [p.name, p.pkgRef])), maxFuel })
  for (const p of packages) {
    const tries: CommandSmoke['tries'] = []
    for (const flag of ['--version', '--help']) {
      const run: SmokeRun = await runOnOs(app, { name: 'smoke', cmd: `/pkg/${p.name} ${flag} </dev/null`, ephemeral: 'always' }).catch(error => ({ code: (error as Error).message }))
      const judged = judgeRun(run.result, run.code)
      tries.push({ args: [flag], ...judged })
      if (judged.pass) break
    }
    const last = (tries.at(-1) as CommandSmoke['tries'][number])
    results[p.name] = { pass: last.pass, runtime: 'wasi-proc-v3', tries }
  }
  return results
}
