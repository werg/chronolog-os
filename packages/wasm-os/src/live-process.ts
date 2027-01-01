/**
 * A process that runs live (Chronolog docs/LIVE_TOPICS.md): what a live run drives instead of the tree's reducer. The process is the one in the log, from its
 * last checkpoint there, in the same engine, and is told its ticks in the same words as when the log runs them again (live-lines.ts). Only here nothing of a
 * tick is signed, hashed or stored. A worker has this file and serves it (`serveLiveProcesses`); a page opens a run with live-session.ts.
 */
import { serveLiveTopic, type LivePort, type LiveProgram } from '@chronolog/peer-session'
import { openLiveProcess, readWasiProcV3Descriptor, type CasPartition, type ContentAddressedStore, type LiveProcess, type LiveSave } from '@chronolog/peer-session/kernel'
import { liveAnswer, liveDigest, liveLines } from './live-lines.ts'
import type { TreeState } from './proc-tree-topic.ts'
import type { ProcFrame, ProcRecord } from './shapes.ts'

/** The name a worker has this program by. */
export const LIVE_PROCESS = 'process'
export interface LiveProcessArgs {
  /** Whose device this is, by the id of its key: the picture is what its seat sees, or the first where it has none. */
  readonly self: string
  /** Where the domain keeps its processes. */
  readonly partition: CasPartition
}
/** What a page shows of a process: its frame, and what the program says beside it (health, score). */
export interface LivePicture { readonly frame: ProcFrame | null, readonly shown: Readonly<Record<string, unknown>> }
interface Saved { readonly of: LiveProcess, readonly state: LiveSave, readonly tick: number, readonly frame: ProcFrame | null }

const refuse = (code: string): never => { throw new Error(`LIVE_PROCESS_${code}`) }

/** The process of a record as the reducer would go on with it (`stepInputs` of `chronolog/proc-tree`), but for the drive and other topics, which a tick can't reach. */
async function openRecord(proc: ProcRecord, cas: ContentAddressedStore, partition: CasPartition): Promise<LiveProcess> {
  const { capabilities, halt } = proc
  return openLiveProcess({
    cas, partition, context: {},
    descriptor: await readWasiProcV3Descriptor(cas, proc.descriptorRef, 'any'),
    inputs: JSON.parse(JSON.stringify({
      quantum: {
        ...capabilities, entry: proc.entry, args: proc.args, fuelPolicy: halt.fuelPolicy, maxFuel: halt.maxFuel, quantumFuel: halt.maxFuel, checkpointRoot: proc.checkpointRoot,
        ...(proc.wasi ? { wasi: true, argv: proc.argv, env: proc.env, ...(proc.tty ? { tty: proc.tty } : {}) } : {}),
      },
      ...(proc.packages ? { packages: proc.packages } : {}),
      timeMs: 0, elapsedMs: 0, intentId: '0'.repeat(64),
    })),
  })
}

export function processProgram({ self, partition }: LiveProcessArgs, cas: ContentAddressedStore): LiveProgram<Saved> & { close(): void } {
  let process: LiveProcess | null = null, tick = 0, seats: readonly (string | null)[] = [], frame: ProcFrame | null = null
  const treeOf = (logged: unknown) => {
    const tree = logged as TreeState | null | undefined, live = tree?.live, proc = live === undefined ? undefined : tree!.procs[live.pid]
    if (proc?.status === 'killed' || proc?.status === 'exited') refuse(`ENDED:${proc.exitCode ?? ''}`)
    return live === undefined || proc === undefined ? refuse('NOT_OPEN') : { live, proc }
  }
  const running = (): LiveProcess => process ?? refuse('NOT_OPEN')
  /** Give it `lines` and let it run until it waits for more. */
  const told = async (lines: string): Promise<string> => {
    const held = running()
    let stdout = '', deliveries: { readonly kind: 'stdin', readonly data: string }[] = [{ kind: 'stdin', data: lines }]
    for (;;) {
      const out = await held.step(deliveries)
      if (out.status === 'exited') refuse(`ENDED:${out.exitCode ?? ''}`)
      stdout += out.stdoutDelta
      frame = (out.frame as ProcFrame | undefined) ?? frame
      if (out.waitReason !== 'quantum') return stdout
      deliveries = []
    }
  }
  const digest = async (): Promise<string> => {
    const said = liveAnswer(await told(liveLines(tick, [], seats.length, { digest: true })))
    return said?.digest === undefined || said.tick !== tick ? refuse('PROTOCOL') : liveDigest(said.digest, seats)
  }
  return {
    async load(logged) {
      const { live, proc } = treeOf(logged)
      process?.close()
      process = null
      process = await openRecord(proc, cas, partition)
      ;({ tick } = live)
      seats = live.seats.map(seat => seat?.key ?? null)
      ;({ frame } = proc)
    },
    logged(logged) {
      const { live } = treeOf(logged)
      const keys = live.seats.map(seat => seat?.key ?? null)
      return { tick: live.tick, digest: liveDigest(live.digest, keys), seats: keys }
    },
    async run(from, runs, ask) {
      const lines = liveLines(from, runs, seats.length, ask === null ? {} : { events: ask.from, ...(ask.picture ? { draw: Math.max(seats.indexOf(self), 0) } : {}) })
      const stdout = lines === '' ? '' : await told(lines)
      for (const [count] of runs) tick += count
      if (ask === null) return undefined
      const said = liveAnswer(stdout)
      if (said?.tick !== tick && (ask.picture || said !== null)) refuse('PROTOCOL')
      return { events: said?.events ?? [], ...(ask.picture ? { picture: { frame, shown: said?.shown ?? {} } satisfies LivePicture } : {}) }
    },
    save: () => ({ of: running(), state: running().save(), tick, frame }),
    restore(saved) {
      if (saved.of !== process) refuse('GONE')
      saved.of.restore(saved.state)
      ;({ tick, frame } = saved)
    },
    // The program says its digest only while it runs: go there, ask, and come back
    async sum(saved) {
      if (saved.of !== process) refuse('GONE')
      const here = running(), now = { state: here.save(), tick, frame }
      try {
        here.restore(saved.state)
        ;({ tick } = saved)
        return { tick, digest: await digest(), seats }
      } finally {
        here.restore(now.state)
        ;({ tick, frame } = now)
        here.drop(now.state)
      }
    },
    // Those of a process that was loaded anew are gone with it
    drop(saved) { if (saved.of === process) saved.of.drop(saved.state) },
    get held() { return process?.held ?? 0 },
    close() { process?.close(); process = null },
  }
}

/** Called once by a worker: it runs the processes that the page on the other side opens. */
export function serveLiveProcesses(port: LivePort = globalThis as unknown as LivePort): void {
  serveLiveTopic(port, { [LIVE_PROCESS]: (args, cas) => processProgram(args as LiveProcessArgs, cas) })
}
