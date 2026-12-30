// SPDX-License-Identifier: MIT
// Browser/Worker safe. A program that a person is likely to open next can be started before they do.
// Starting ahead is the ordinary launch, tried and never sent: it makes no process, and needs no more
// permission than the launch. What the trial computed stays in the session's store under what it
// depends on (the program, its arguments, environment and terminal, the files it read), so the launch
// itself finds the answer there. A program that looked at the clock or at random numbers while it
// started has an answer of its own for each start: there, only its loaded code is saved.
import { launchUpdates, type LaunchOptions } from './jobs.ts'
import type { LogTopicUpdate, OsApp } from './shapes.ts'

/** Try `updates` and keep what they compute. Whether the log would take them now. */
export async function tryAhead(app: Pick<OsApp, 'simulate'>, updates: LogTopicUpdate[], { signal }: { signal?: AbortSignal | null } = {}): Promise<boolean> {
  const { outcomes } = await app.simulate({ updates, ...(signal && { signal }) })
  return outcomes.length === updates.length && outcomes.every(({ outcome }) => outcome === 'accepted')
}

/**
 * Start `argv` of `os/<name>` ahead, with what its launch (`execOnOs`) will name: a launch with another
 * terminal size, directory or environment is another start. Pass the planned `pid` when starting a
 * shell on `proc-tree/` so `CHRONOLOG_PROCESS` matches the real launch. Whether that launch would be taken.
 */
export const startAhead = (app: Pick<OsApp, 'simulate'>, { signal, pid = `ahead-${globalThis.crypto.randomUUID()}`, ...launch }: Omit<LaunchOptions, 'pid'> & { pid?: string, signal?: AbortSignal | null }): Promise<boolean> =>
  tryAhead(app, launchUpdates({ ...launch, pid }), { signal })
