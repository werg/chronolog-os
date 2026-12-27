// SPDX-License-Identifier: MIT
// Browser-safe: performing the root run a passed `sudo` vote allows. The vote decides (os-topic.ts,
// os-services-topic.ts): this submits exactly the command that was voted on, and the OS refuses it
// for anyone but the requester, for any other command, and without a passed vote.
import type { SudoRequest } from './accounts.ts'
import { osTopic } from './os-browser.ts'
import { submitRun, type ProvidePackages } from './run-write.ts'
import { resolveTopicDomain } from './internal/util.ts'

import type { OsApp, OsConfig } from './shapes.ts'

export interface RunApprovedOptions {
  id: string // the request
  name?: string // the OS (default `dev`)
  domain?: string
  sudo?: string // the sudo topic (default: the one the OS's binding names, else `sudo`)
  operationId?: string // the same request runs under the same id, so a retry finds the first run (and a second one the log refuses)
  provide?: ProvidePackages | null // brings the packages the command installs, where the log's host doesn't hold the catalogue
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
  const read = async () => (await app.query(votes, { query: 'get', arguments: { id } }) as Pick<SudoRequest, 'argv' | 'cwd' | 'status' | 'executed'> | null)
  let request = await read()
  if (request?.status !== 'approved') { // (the last vote may not have reached this device)
    await app.sync?.()
    request = await read()
  }
  if (!request) throw new Error('SUDO_REQUEST_UNKNOWN:' + id)
  // Submitting now would spend the operation id on a refusal
  if (request.status === 'voting') return { outcome: 'waiting', code: request.status }
  // By the same approval as often as it takes: a run that lacks packages changed nothing and didn't use it
  const { done } = await submitRun(app, { domain, operationId, updates: [
    { topic, command: 'run', input: { command: { argv: request.argv, cwd: request.cwd } } },
    { topic: votes, command: 'execute', input: { command: 'execute', arguments: { id } } },
  ] }, { provide })
  // Accepted, and the approval unused: the run lacked packages, and this app didn't find what it answered
  if (done.outcome === 'accepted' && !(await read())?.executed) throw Object.assign(new Error('OS_RECEIPT_MISMATCH'), { code: 'OS_RECEIPT_MISMATCH' })
  return { outcome: done.outcome, code: done.rejectionCode ?? null }
}
