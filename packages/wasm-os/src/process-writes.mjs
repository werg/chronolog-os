// SPDX-License-Identifier: MIT
//! Portable.
import { submitAuthorTime } from './author-time.mjs'
import { assertGoesOn } from './stopped.mjs'
// Whatever runs a process (a step, input, a signal, a resize, its start) can make it write files.
// The process tree stages those writes in its state for that one operation, and the drive takes them
// only from an `applyFrom` in the same operation. Without it the program goes on as if its file were
// written, and the file is nowhere. Every submission to a process tree is therefore built here.

/** @typedef {{ readonly topic: string, readonly command?: string, readonly input?: unknown }} Update */
/** @typedef {{ readonly outcome?: string, readonly reason?: string | null, readonly rejectionCode?: string | null }} Outcome */
/** What a simulation or a branch answers. @typedef {{ readonly outcomes?: readonly (Outcome | null)[], readonly states?: Readonly<Record<string, unknown>>, readonly authorTimeMs?: number }} Preview */
/** @typedef {{ readonly procs?: unknown, readonly drive?: unknown, readonly driveOutput?: { readonly commands?: readonly unknown[] } | null }} TreeState */

// A signal runs programs too: a process that ends wakes the ones waiting on its pipes. `exec` is
// `os/<name>`'s: the tree starts its job in the same operation.
const RUNS = new Set(['exec', 'spawn', 'step', 'deliver', 'interact', 'signal', 'resize', 'completeVirtualHttp']);
const PLACEHOLDERS = new Set(['ATOMIC_FACT_ROLLED_BACK', 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE']);

const inputOf = (/** @type {Update} */ update) => /** @type {{ command?: unknown, arguments?: { topic?: unknown } } | null | undefined} */ (update.input);
const commandOf = (/** @type {Update} */ update) => update.command ?? inputOf(update)?.command;

/** Why a preview was refused, or null. @param {Preview | null | undefined} preview @returns {string | null} */
function refusalOf(preview) {
  const refused = (preview?.outcomes ?? []).filter(item => item?.outcome !== 'accepted').map(item => item?.reason ?? item?.rejectionCode ?? 'refused');
  return refused.find(reason => !PLACEHOLDERS.has(reason)) ?? refused[0] ?? null;
}

/**
 * What a submission is tried on: a session or a branch.
 * @template P
 * @typedef {{ simulate(submission: any): Promise<P>, readonly status?: { readonly online?: boolean, readonly syncError?: string | null } }} Target
 */

/**
 * The submission with an `applyFrom` for every process tree in it that writes files. `target` runs
 * it first; with the operation id and author time it ran at, the write reuses that run. One that
 * runs nothing, and a refused one (the reason is in `refused`), comes back as it was.
 *
 * A write the log dates itself is written again when it reaches its signers too late, and one with
 * a time of the caller's is not. So a write without one gets the time it was tried at only while
 * the session syncs; written offline, its program runs a second time.
 * @template {{ readonly updates: readonly Update[], readonly authorTimeMs?: number }} S
 * @template {Preview | null | undefined} P
 * @param {S} submission
 * @param {Target<P>} target
 * @returns {Promise<{ submission: S, refused: string | null, preview: P | null }>}
 */
export async function withProcessWrites(submission, target) {
  const { updates } = submission
  if (!updates.some(update => RUNS.has(String(commandOf(update))))) return { submission, refused: null, preview: null }
  const preview = await target.simulate(submission)
  const refused = refusalOf(preview)
  if (refused !== null) return { submission, refused, preview }
  const added = []
  for (const topic of new Set(updates.map(update => update.topic))) {
    const tree = /** @type {TreeState | undefined} */ (preview?.states?.[topic])
    if (!tree?.procs || !tree.driveOutput?.commands?.length) continue
    const drive = typeof tree.drive === 'string' ? tree.drive : 'vfs'
    if (updates.some(update => update.topic === drive && commandOf(update) === 'applyFrom' && inputOf(update)?.arguments?.topic === topic)) continue
    added.push({ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })
  }
  const { status } = target
  const syncs = !status || (status.online && !status.syncError)
  const base = syncs && submission.authorTimeMs === undefined && preview?.authorTimeMs !== undefined ? { ...submission, authorTimeMs: preview.authorTimeMs } : submission
  return { submission: added.length ? { ...base, updates: [...updates, ...added] } : base, refused: null, preview }
}

/**
 * `withProcessWrites`, for a caller that writes nothing when the preview is refused: it throws the
 * refusal the write would have met.
 * @template {{ readonly updates: readonly Update[], readonly authorTimeMs?: number }} S
 * @param {S} submission
 * @param {Target<Preview | null | undefined>} target
 * @returns {Promise<S>}
 */
export async function preparedProcessWrites(submission, target) {
  const { submission: prepared, refused } = await withProcessWrites(submission, target)
  if (refused !== null) throw Object.assign(new Error(refused), { code: refused, reason: refused, outcome: 'rejected' })
  return prepared
}

/**
 * `withProcessWrites` for `app`. The write reuses the run it was tried with, unless that took so
 * long that it needs a fresh time (`submitAuthorTime`). `sent`: a write already sent under this id,
 * which answers as it did. Fails with `FOLD_STOPPED` where the page stands still.
 * @template {{ readonly operationId: string, readonly updates: readonly Update[], readonly authorTimeMs?: number }} S
 * @param {import('./shapes.mjs').OsApp} app
 * @param {string} domain
 * @param {S} submission
 * @returns {Promise<{ submission: S, refused: string | null, sent: import('./shapes.mjs').LogOperation | null }>}
 */
export async function timedProcessWrites(app, domain, submission) {
  const sent = await app.operations?.get(submission.operationId) ?? null
  if (sent) return { submission, refused: null, sent }
  await assertGoesOn(app, submission)
  const { submission: tried, refused } = await withProcessWrites(submission, /** @type {Target<Preview>} a session and a branch both have it */ (/** @type {unknown} */ (app)))
  const prepared = tried.authorTimeMs === undefined ? tried : { ...tried, authorTimeMs: submitAuthorTime(app, domain, tried.authorTimeMs) }
  return { submission: prepared, refused, sent }
}
