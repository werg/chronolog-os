// SPDX-License-Identifier: MIT
// A module of its own, which loads nothing: a page asks this before it shows anything, and `principal.ts`
// would bring the session with it (tests/page-static-imports.test.ts).
import type { ProcView } from './shapes.ts'

/**
 * Whether processes of this job wait for a step that a device of `account` signs. Such a device sends it
 * at once: a step's writes go out as its signer's, so nobody else's moves them.
 */
export const waitsForAccount = (proc: (Pick<ProcView, 'waitsFor'> & { status?: string }) | null | undefined, account: string | null | undefined): boolean =>
  typeof account === 'string' && proc?.status !== 'exited' && proc?.status !== 'killed' && proc?.waitsFor?.includes(account) === true
