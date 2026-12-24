// SPDX-License-Identifier: MIT
//! What a write says of the trial it follows. Portable: no imports.

/**
 * The part of a submission that names its trial (`app.simulate` of the same updates), so that both
 * are the same request: the same random bytes, and one outcome however often it is sent. The date
 * is not the trial's. It is when the write goes out, chosen by the session, which then also writes
 * it again by itself when it came too late.
 * @param {{ readonly operationId?: string }} trial
 * @returns {{ operationId?: string }}
 */
export const afterTrial = trial => trial.operationId === undefined ? {} : { operationId: trial.operationId }
