// SPDX-License-Identifier: MIT
// What programs ask a person to do with their own key (docs/VERIFIABLE_COMPUTING.md §2). A program
// writes a request to the `requests` topic. A page shows it to its person with the review of the
// domain it is for, made from the bytes that are signed; the request's own words are shown as a program's words.
import { observeOperation, refusalReason, submitOperation } from './operation.ts'
import type { OsApp } from './shapes.ts'
import type { OsRequest } from './os-services-topic.ts'
export type { OsRequest } from './os-services-topic.ts'

/** The open requests, the oldest first. One past its `untilMs` nobody can carry out any more: it can only be declined. */
export async function openRequests(app: OsApp, { topic = 'requests', kind }: { topic?: string, kind?: string } = {}): Promise<OsRequest[]> {
  const open = await app.query(topic, { query: 'open', arguments: {} }) as OsRequest[]
  return kind === undefined ? open : open.filter(request => request.kind === kind)
}

/** Records what the person said: `sent` once their own transaction is entered, with a note of where, or `declined`. */
export async function answerRequest(app: OsApp, { topic = 'requests', id, status, note = null, operationId = `requests.answer.${id}` }:
  { topic?: string, id: string, status: 'declined' | 'sent', note?: unknown, operationId?: string }): Promise<OsRequest> {
  const done = await observeOperation(await submitOperation(app, { operationId, updates: [{ topic, input: { command: 'answer', arguments: { id, status, note } } }] }))
  if (done.outcome !== 'accepted') throw Object.assign(new Error(`OS_REQUEST_REFUSED:${refusalReason(done) ?? 'refused'}`), { code: refusalReason(done) })
  return await app.query(topic, { query: 'get', arguments: { id } }) as OsRequest
}
