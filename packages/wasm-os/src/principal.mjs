// SPDX-License-Identifier: MIT
// How the log names whoever signs: what a program sees as `tx.author`, what a release or a drive entry
// records and what a grant names is the id of a key, not the key.
import { deviceSubjectOf } from '@chronolog/peer-session/rules'

/**
 * The id of a key; an id stays as it is. A session has its own as `app.id`, a tab's client only
 * `app.publicKeyHex`.
 * @param {string | undefined} keyOrId a session always has a key; without one this throws
 * @returns {string}
 */
export const principalOf = keyOrId => deviceSubjectOf(/** @type {string} */ (keyOrId)).slice('pid:'.length)
