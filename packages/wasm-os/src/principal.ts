// SPDX-License-Identifier: MIT
// How the log names whoever signs: what a program sees as `tx.author`, what a release or a drive entry
// records and what a grant names is the id of a key, not the key.
import { principalOf as canonicalPrincipalOf } from '@chronolog/peer-session/canonical'
import type { OsApp } from './shapes.ts'

/**
 * The id of a key; an id stays as it is. A session has its own as `app.id`, a tab's client only
 * `app.publicKeyHex`.
 */
export const principalOf = (keyOrId: string | undefined): string => canonicalPrincipalOf((keyOrId as string))

/**
 * The account that what this device signs counts for, as a process's `owner` and `waitsFor` name it: the one it
 * signed in as, else its key's id. A guest who signed in is not found here: their host names the account.
 */
export function deviceAccount(app: Pick<OsApp, 'publicKeyHex' | 'session'>): string | undefined {
  const key = app.publicKeyHex ?? app.session?.identity?.publicKeyHex
  return key === undefined ? undefined : app.session?.authority?.account(key, Date.now()) ?? principalOf(key)
}

export { waitsForAccount } from './waits-for.ts'
