// SPDX-License-Identifier: MIT
// Portable zero-dep leaf shared by `stopped.ts` and `friendly-errors.ts` so `operation.ts`
// and `stopped.ts` never pull the full 66 KiB error catalogue into light page bundles.

export type StopMessage = {
  readonly kind: 'unavailable' | 'denied' | 'conflict'
  readonly title: string
  readonly next: string
}

/**
 * Whether an interruption of the fold ends without anybody doing something: what is missing comes, or
 * the connection the read ran on closed and a new one is opened. Any other `host-fault` stays.
 */
export const passesByItself = ({ reason, message }: { reason?: string, message?: string }): boolean =>
  reason !== 'host-fault' || /\b(?:CONTENT_CLOSED|CONTENT_KEY_MISSING|CONTENT_READER_REQUIRED|SESSION_CLOSED|AbortError)\b/u.test(message ?? '')

export const STOP_MESSAGES: Readonly<Record<string, StopMessage>> = Object.freeze({
  FOLD_STOPPED: Object.freeze({
    kind: 'unavailable',
    title: 'This page stopped at a command this device cannot finish. Changes after it wait.',
    next: 'It is tried again now and then, and at once when the page is reloaded. An update of the page may fix it. Someone who may moderate this page can also take that one command back.',
  }),
  OS_RUN_FAULT: Object.freeze({
    kind: 'unavailable',
    title: 'This device could not finish this command. Nothing was changed or recorded.',
    next: 'An update of the page may fix it. Until then, try another way to do the same.',
  }),
  OS_TAKE_BACK_DENIED: Object.freeze({
    kind: 'denied',
    title: 'You may not take back commands on this page.',
    next: 'Ask the owner or an administrator of this page.',
  }),
  OS_TAKE_BACK_NOT_STOPPED: Object.freeze({
    kind: 'conflict',
    title: 'This page is not stopped at that command, so there is nothing to take back.',
    next: 'Look again at what the page is stopped at.',
  }),
})
