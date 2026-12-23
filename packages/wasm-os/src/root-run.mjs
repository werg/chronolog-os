// SPDX-License-Identifier: MIT
// Browser-safe: performing the root run a passed `sudo` vote allows. The vote decides (os-topic.mjs,
// os-services-topic.mjs): this submits exactly the command that was voted on, and the OS refuses it
// for anyone but the requester, for any other command, and without a passed vote.
import { parseCasRef, readWasiProcV3Descriptor, wasiProcV3Packages } from '@chronolog/peer-session/kernel'
import { observeOperation, submitOperation } from './operation.mjs'
import { NIX_CATALOGUE_MOUNT, readNixCatalogueNeeds } from './nix-catalogue.mjs'
import { osTopic } from './os-browser.mjs'
import { assertRuntimeProvides } from './wasi-ext.mjs'

/** @import { CasRef, OsApp, OsConfig } from './shapes.mjs' */

/** The packages a request's command installs (`chronolog pkg install ...`), in either of its forms. @param {readonly string[]} argv @returns {CasRef[]} */
export function requestedPackages(argv) {
  if (argv[0] !== 'chronolog' || argv[1] !== 'pkg' || argv[2] !== 'install') return []
  return argv.slice(3).map(arg => /^(?:[^=]+=)?(cas:sha256-[0-9a-f]{64})$/u.exec(arg)?.[1]).filter(ref => ref !== undefined)
}

/**
 * Refuse to install catalogue packages this runtime cannot start (RUNTIME_TOO_OLD). What the OS's list
 * does not name, or this device cannot read, is left to the run.
 * @param {OsApp} app @param {string | undefined} ref the OS's descriptor @param {CasRef[]} installs
 */
async function assertStarts(app, ref, installs) {
  const { cas } = app
  if (!cas || !ref || !installs.length) return
  const known = await (async () => {
    const mount = (await wasiProcV3Packages(cas, await readWasiProcV3Descriptor(cas, ref, 'public'), 'public'))[NIX_CATALOGUE_MOUNT]
    return mount ? readNixCatalogueNeeds(cas, mount) : new Map()
  })().catch(() => new Map())
  assertRuntimeProvides(Object.fromEntries(installs.map(install => known.get(install)).filter(entry => entry !== undefined).map(entry => ['nixpkgs:' + entry.attr, entry])))
}

/**
 * @typedef {object} RunApprovedOptions
 * @property {string} id the request
 * @property {string} [name] the OS (default `dev`)
 * @property {string} [domain]
 * @property {string} [sudo] the sudo topic (default: the one the OS's binding names, else `sudo`)
 * @property {string} [operationId] the same request runs under the same id, so a retry finds the first run (and a second one the log refuses)
 * @property {((refs: CasRef[]) => Promise<void>) | null} [provide] brings the packages the command installs into `app.cas`,
 *   from where they go to the log's host with the run: `refs => provideNixPackages(app.cas, source, refs)`
 *   (nix-catalogue-node.mjs). Leave it out where the host holds the catalogue.
 */
/**
 * Run an approved request once, as root. Returns what the log made of it: `{ outcome, code }`. A request
 * that is not approved here yet is not submitted: `outcome: 'waiting'`, with its status as the code.
 * @param {OsApp} app the requester's session
 * @param {RunApprovedOptions} options
 */
export async function runApproved(app, { id, name = 'dev', domain = 'os', sudo, provide = null, operationId = `root.${id}${provide ? '.provided' : ''}` }) {
  const topic = osTopic(name)
  const config = /** @type {OsConfig | null | undefined} */ (app.session?.authority?.latest()?.registers?.bindings?.get(topic)?.config)
  const votes = sudo ?? config?.sudo ?? 'sudo'
  const read = async () => /** @type {{ argv: string[], cwd: string, status: string } | null} */ (await app.query(votes, { query: 'get', arguments: { id } }))
  let request = await read()
  if (request?.status !== 'approved') { // (the last vote may not have reached this device)
    await app.sync?.()
    request = await read()
  }
  if (!request) throw new Error('SUDO_REQUEST_UNKNOWN:' + id)
  // Submitting now would spend the operation id on a refusal
  if (request.status === 'voting') return { outcome: 'waiting', code: request.status }
  const { drive } = /** @type {{ drive: string }} */ (await app.query(topic, { query: 'environment' }))
  const installs = requestedPackages(request.argv)
  await assertStarts(app, config?.derive?.descriptors?.[0], installs)
  if (provide && installs.length) await provide(installs)
  // The command names the packages inside longer strings, so the write names them again as its content:
  // the host then refuses it (CONTENT_UNAVAILABLE) unless it holds them or this device sends them.
  const op = await submitOperation(app, { domain, operationId, content: installs.map(parseCasRef), updates: [
    { topic, command: 'run', input: { command: { argv: request.argv, cwd: request.cwd } } },
    { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    { topic: votes, command: 'execute', input: { command: 'execute', arguments: { id } } },
  ] })
  let done = await observeOperation(op)
  if (installs.length && done.outcome === 'accepted' && app.sync) {
    await observeOperation(op, 'sync', () => app.sync?.())
    done = await observeOperation(op)
  }
  return { outcome: done.outcome, code: done.rejectionCode ?? null }
}
