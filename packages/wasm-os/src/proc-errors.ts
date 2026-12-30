// SPDX-License-Identifier: MIT
// Portable zero-dep leaf for process-tree refusal errors, shared by `proc-tree.ts`,
// `proc-interactions.ts`, `live-session.ts`, and `typed-input.ts`.

export class ProcRefused extends Error {}

export function submissionError(refused: boolean, reason: string | null | undefined, operationId: string | undefined) {
  const ErrorType = refused ? ProcRefused : Error
  return Object.assign(new ErrorType(`PROC_TREE_REFUSED:${reason ?? 'refused'}`), {
    reason,
    operationId,
    phase: 'materialized',
    ...(refused && { outcome: 'rejected' }),
  })
}

export function processRefusal(reason: string): Error & { outcome: 'rejected' } {
  return Object.assign(new Error(reason), { outcome: ('rejected' as const) })
}
