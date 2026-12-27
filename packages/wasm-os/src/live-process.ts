/**
 * A process that runs live (Chronolog docs/LIVE_TOPICS.md): what `openLiveTopic` drives instead of the tree's reducer. The process is the one in the log, from
 * its last checkpoint there, and is told its ticks in the same words as when the log runs them again (live-lines.ts). Only here nothing of a tick is
 * signed, hashed or stored.
 */
import type { LiveProgram } from '@chronolog/peer-session'
import { liveAnswer, liveDigest, liveLines } from './live-lines.ts'
import type { TreeState } from './proc-tree-topic.ts'
import type { ProcFrame, ProcRecord } from './shapes.ts'

/** A process held in memory by whatever runs it. */
export interface HeldProcess<S = unknown> {
  /** Give it standard input and let it run until it waits for more. */
  step(input: string): Promise<HeldStep> | HeldStep
  save(): S
  restore(saved: S): Promise<void> | void
  drop(saved: S): void
  /** What its saves hold together, in bytes. */
  readonly held: number
  close(): void
}
export interface HeldStep { readonly stdout: string, readonly frame?: ProcFrame | null }

/** What a page shows of a process: its frame, and what the program says beside it (health, score). */
export interface LivePicture { readonly frame: ProcFrame | null, readonly shown: Readonly<Record<string, unknown>> }
interface Saved<S> { readonly of: HeldProcess<S>, readonly state: S, readonly tick: number }

/** `open` makes the process of a record, at its last checkpoint. `view` is the seat whose view is drawn. */
export function processProgram<S>(open: (proc: ProcRecord) => Promise<HeldProcess<S>>, view: () => number = () => 0): LiveProgram<Saved<S>> & { close(): void } {
  let process: HeldProcess<S> | null = null, tick = 0, seats: readonly (string | null)[] = [], frame: ProcFrame | null = null
  const treeOf = (logged: unknown) => {
    const tree = logged as TreeState | null | undefined, live = tree?.live, proc = live === undefined ? undefined : tree!.procs[live.pid]
    if (live === undefined || proc === undefined) throw new Error('LIVE_PROCESS_NOT_OPEN')
    return { live, proc }
  }
  const running = (): HeldProcess<S> => { if (process === null) throw new Error('LIVE_PROCESS_NOT_OPEN'); return process }
  const digest = async (): Promise<string> => {
    const said = liveAnswer((await running().step(liveLines(tick, [], seats.length, { digest: true }))).stdout)
    if (said?.digest === undefined || said.tick !== tick) throw new Error('LIVE_PROCESS_PROTOCOL')
    return liveDigest(said.digest, seats)
  }
  return {
    async load(logged) {
      const { live, proc } = treeOf(logged)
      process?.close()
      process = null
      process = await open(proc)
      ;({ tick } = live)
      seats = live.seats.map(seat => seat?.key ?? null)
      frame = proc.frame
    },
    logged(logged) {
      const { live } = treeOf(logged)
      const keys = live.seats.map(seat => seat?.key ?? null)
      return { tick: live.tick, digest: liveDigest(live.digest, keys), seats: keys }
    },
    async run(from, runs, ask) {
      const seat = Math.min(Math.max(view(), 0), seats.length - 1)
      const lines = liveLines(from, runs, seats.length, ask === null ? {} : { events: ask.from, ...(ask.picture ? { draw: seat } : {}) })
      for (const [count] of runs) tick += count
      if (lines === '') return undefined
      const out = await running().step(lines)
      if (ask === null) return undefined
      const said = liveAnswer(out.stdout)
      if (said?.tick !== tick && (ask.picture || said !== null)) throw new Error('LIVE_PROCESS_PROTOCOL')
      frame = out.frame ?? frame
      return { events: said?.events ?? [], ...(ask.picture ? { picture: { frame, shown: said?.shown ?? {} } satisfies LivePicture } : {}) }
    },
    save: () => ({ of: running(), state: running().save(), tick }),
    async restore(saved) {
      if (saved.of !== process) throw new Error('LIVE_PROCESS_GONE')
      await saved.of.restore(saved.state)
      ;({ tick } = saved)
    },
    // The program says its digest only while it runs: go there, ask, and come back
    async sum(saved) {
      if (saved.of !== process) throw new Error('LIVE_PROCESS_GONE')
      if (saved.tick === tick) return { tick, digest: await digest(), seats }
      const now = { state: running().save(), tick }
      try {
        await running().restore(saved.state)
        ;({ tick } = saved)
        return { tick, digest: await digest(), seats }
      } finally {
        await running().restore(now.state)
        ;({ tick } = now)
        running().drop(now.state)
      }
    },
    // Those of a process that was loaded anew are gone with it
    drop(saved) { if (saved.of === process) saved.of.drop(saved.state) },
    get held() { return process?.held ?? 0 },
    close() { process?.close(); process = null },
  }
}
