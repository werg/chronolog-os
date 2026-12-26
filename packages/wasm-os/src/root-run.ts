// SPDX-License-Identifier: MIT
// Browser-safe: performing the root run a passed `sudo` vote allows. The vote decides (os-topic.mjs,
// os-services-topic.mjs): this submits exactly the command that was voted on, and the OS refuses it
// for anyone but the requester, for any other command, and without a passed vote.
import { parseCasRef, readWasiProcV3Descriptor, wasiProcV3Packages } from '@chronolog/peer-session/kernel'
import { observeOperation, submitOperation } from './operation.ts'
import { NIX_CATALOGUE_MOUNT, readNixCatalogueNeeds } from './nix-catalogue.ts'
import { osTopic } from './os-browser.ts'
import { resolveTopicDomain } from './internal/util.ts'
import { assertRuntimeProvides } from './wasi-ext.ts'

import type { CasRef, OsApp, OsConfig } from './shapes.ts'

/** The packages a request's command installs (`chronolog pkg install ...`), in either of its forms. */
export function requestedPackages(argv: readonly string[]): CasRef[] {
  if (argv[0] !== 'chronolog' || argv[1] !== 'pkg' || argv[2] !== 'install') return []
  return argv.slice(3).map(arg => /^(?:[^=]+=)?(cas:sha256-[0-9a-f]{64})$/u.exec(arg)?.[1]).filter(ref => ref !== undefined)
}

/**
 * Refuse to install catalogue packages this runtime cannot start (RUNTIME_TOO_OLD). What the OS's list
 * does not name, or this device cannot read, is left to the run.
 */
async function assertStarts(app: OsApp, ref: string | undefined, installs: CasRef[]) {
  const { cas } = app
  if (!cas || !ref || !installs.length) return
  const known = await (async () => {
    const mount = (await wasiProcV3Packages(cas, await readWasiProcV3Descriptor(cas, ref, 'public'), 'public'))[NIX_CATALOGUE_MOUNT]
    return mount ? readNixCatalogueNeeds(cas, mount) : new Map()
  })().catch(() => new Map())
  assertRuntimeProvides(Object.fromEntries(installs.map(install => known.get(install)).filter(entry => entry !== undefined).map(entry => ['nixpkgs:' + entry.attr, entry])))
}

export interface RunApprovedOptions {
  id: string // the request
  name?: string // the OS (default `dev`)
  domain?: string
  sudo?: string // the sudo topic (default: the one the OS's binding names, else `sudo`)
  operationId?: string // the same request runs under the same id, so a retry finds the first run (and a second one the log refuses)
  provide?: ((refs: CasRef[]) => Promise<void>) | null // brings the packages the command installs into `app.cas`, from where they go to the log's host with the run: `refs => provideNixPackages(app.cas, source, refs)` (nix-catalogue-node.mjs). Leave it out where the host holds the catalogue.
}
/**
 * Run an approved request once, as root. Returns what the log made of it: `{ outcome, code }`. A request
 * that is not approved here yet is not submitted: `outcome: 'waiting'`, with its status as the code.
 */
export async function runApproved(app: OsApp, { id, name = 'dev', domain: rawDomain, sudo, provide = null, operationId = `root.${id}${provide ? '.provided' : ''}` }: RunApprovedOptions) {
  const topic = osTopic(name)
  const domain = resolveTopicDomain(app, topic, rawDomain)
  const config = (app.session?.authority?.latest()?.registers?.bindings?.get(topic)?.config as OsConfig | null | undefined)
  const votes = sudo ?? config?.sudo ?? 'sudo'
  const read = async () => (await app.query(votes, { query: 'get', arguments: { id } }) as { argv: string[], cwd: string, status: string } | null)
  let request = await read()
  if (request?.status !== 'approved') { // (the last vote may not have reached this device)
    await app.sync?.()
    request = await read()
  }
  if (!request) throw new Error('SUDO_REQUEST_UNKNOWN:' + id)
  // Submitting now would spend the operation id on a refusal
  if (request.status === 'voting') return { outcome: 'waiting', code: request.status }
  const installs = requestedPackages(request.argv)
  await assertStarts(app, config?.derive?.descriptors?.[0], installs)
  if (provide && installs.length) await provide(installs)
  // The command names the packages inside longer strings, so the write names them again as its content:
  // the host then refuses it (CONTENT_UNAVAILABLE) unless it holds them or this device sends them.
  const op = await submitOperation(app, { domain, operationId, content: installs.map(parseCasRef), updates: [
    { topic, command: 'run', input: { command: { argv: request.argv, cwd: request.cwd } } },
    { topic: votes, command: 'execute', input: { command: 'execute', arguments: { id } } },
  ] })
  let done = await observeOperation(op)
  if (installs.length && done.outcome === 'accepted' && app.sync) {
    await observeOperation(op, 'sync', () => app.sync?.())
    done = await observeOperation(op)
  }
  return { outcome: done.outcome, code: done.rejectionCode ?? null }
}
