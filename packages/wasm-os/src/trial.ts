// SPDX-License-Identifier: MIT
//! What a write says of the trial it follows. Portable: no imports.

/**
 * The part of a submission that names its trial (`app.simulate` of the same updates). Both are then one
 * request, and what the trial ran stands: nothing runs again unless somebody changed what it read. The
 * write is dated when it goes out, and its programs saw the trial's clock (`RUN_CLOCK` in the bindings).
 */
export const afterTrial = <T extends { readonly operationId?: string }>(trial: T): { operationId?: string, from: T } => ({ ...(trial.operationId === undefined ? {} : { operationId: trial.operationId }), from: trial })
