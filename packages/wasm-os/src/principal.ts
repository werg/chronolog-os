// SPDX-License-Identifier: MIT
// How the log names whoever signs: what a program sees as `tx.author`, what a release or a drive entry
// records and what a grant names is the id of a key, not the key.
import { deviceSubjectOf } from '@chronolog/peer-session/rules'
import type { OsApp, ProcView } from './shapes.ts'

/**
 * The id of a key; an id stays as it is. A session has its own as `app.id`, a tab's client only
 * `app.publicKeyHex`.
 */
export const principalOf = (keyOrId: string | undefined): string => deviceSubjectOf((keyOrId as string)).slice('pid:'.length)

/**
 * The account that what this device signs counts for, as a process's `owner` and `waitsFor` name it: the one it
 * signed in as, else its key's id. A guest who signed in is not found here: their host names the account.
 */
export function deviceAccount(app: Pick<OsApp, 'publicKeyHex' | 'session'>): string | undefined {
  const key = app.publicKeyHex ?? app.session?.identity?.publicKeyHex
  return key === undefined ? undefined : app.session?.authority?.account(key, Date.now()) ?? principalOf(key)
}

/**
 * Whether processes of this job wait for a step that a device of `account` signs. Such a device sends it
 * at once: a step's writes go out as its signer's, so nobody else's moves them.
 */
export const waitsForAccount = (proc: Pick<ProcView, 'waitsFor'> | null | undefined, account: string | null | undefined): boolean =>
  typeof account === 'string' && proc?.waitsFor?.includes(account) === true
