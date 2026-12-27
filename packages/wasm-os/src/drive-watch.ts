// SPDX-License-Identifier: MIT
// Portable: runs unchanged in a browser tab, a Worker and Node.
//
// Wakes the programs that wait to hear of changes to the drive (inotify, so fs.watch; docs/WASI_PROCESSES.md in
// Chronolog, "Watching files"). The record of such a process says which tree of the drive it has seen and which
// paths it watches. When the drive has another tree, this device asks the drive whether they differ at one of these
// paths, and only then makes a step of the process, which finds out by itself what happened.
//
// Nothing runs while nobody watches. Where somebody does, a write elsewhere on the drive costs two small queries.
import { queryOptionalTopic, writeAndWatch } from './operation.ts'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import { stepRefusals } from './step-refusals.ts'
import type { GatewayApp } from './http.ts'
import type { LogSubmission, OsSubmission, ProcRecord, ProcTreeState } from './shapes.ts'

/** What a process waits to hear of: that the drive has another tree than `drive`, at one of `paths`. `/mnt/a/` stands for all below it, `/mnt/a` for itself and what is in it. */
export interface Watching { drive: string | null, paths: readonly string[] }
export type WatchingProcess = ProcRecord & { watching?: Watching }
/** The drive's answer to `changed`; `changed` is null where it knows the older tree no more. */
interface Changed { treeRoot: string | null, changed: readonly string[] | null, more: boolean }

export interface DriveWatchOptions {
  /** Whether this device steps a process. */
  mine: (proc: WatchingProcess) => boolean
  procTopic?: string
  vfsTopic?: string
  /** A process is woken once in this time at most. The last change always wakes it. */
  everyMs?: number
  submitOptions?: Omit<Partial<LogSubmission>, 'updates'>
  onError?: (error: unknown, key: string) => void
}

const DRIVE = '/mnt'
const encoder = new TextEncoder()

interface Job {
  proc: WatchingProcess
  watching: Watching
  /** What was compared last and needs no other look: the two trees and the paths. */
  settled: string | null
  waking: Promise<void> | null
  /** Not to be woken again before then. */
  restsUntil: number
}

export function createDriveWatch(app: GatewayApp, { mine, procTopic = 'procs', vfsTopic = 'vfs', everyMs = 100, submitOptions = {}, onError }: DriveWatchOptions) {
  if (typeof mine !== 'function') throw new Error('DRIVE_WATCH_MINE_REQUIRED')
  const log = writeAndWatch(app)
  const refusals = stepRefusals()
  const jobs = new Map<string, Job>()
  // What may be another than this device knows
  let procsMoved = true, driveMoved = true
  let root: string | null = null
  let unsubscribe: (() => void) | null = null, stopped = false
  let looking: Promise<void> | null = null, again = false
  let timer: ReturnType<typeof setTimeout> | null = null, timerAt = Infinity

  const report = (error: unknown, key: string) => {
    if (stopped) return
    if (onError) try { onError(error, key); return } catch { /* told below */ }
    console.warn('A program could not be told of changes to the drive', key, error)
  }
  /** Look again at a time, for a process that rests or a step that failed. */
  function lookAt(at: number) {
    if (stopped || at >= timerAt) return
    if (timer !== null) clearTimeout(timer)
    timerAt = at
    timer = setTimeout(() => { timer = null; timerAt = Infinity; void lookSoon() }, Math.max(0, at - Date.now()))
  }

  async function readProcs() {
    procsMoved = false
    let state: ProcTreeState | null
    try { state = await queryOptionalTopic(app, procTopic, { query: 'list', arguments: {} }) as ProcTreeState | null } catch (error) { procsMoved = true; throw error }
    const found = new Set<string>()
    for (const proc of Object.values(state?.procs ?? {}) as WatchingProcess[]) {
      const { watching } = proc
      if (!watching || !mine(proc)) continue
      const key = `${proc.pid}/${proc.incarnation}`, known = jobs.get(key)
      found.add(key)
      if (known) Object.assign(known, { proc, watching })
      else jobs.set(key, { proc, watching, settled: null, waking: null, restsUntil: 0 })
    }
    // One that runs watches nothing meanwhile. It is woken no sooner for that when it waits again
    for (const [key, job] of jobs) if (!found.has(key) && !job.waking && job.restsUntil <= Date.now()) jobs.delete(key)
    refusals.keep({ has: key => key === LOOK || found.has(key.replace(/\?$/u, '')) })
    return found
  }
  let waiting = new Set<string>()

  async function look() {
    if (procsMoved) waiting = await readProcs()
    if (stopped || !waiting.size) return
    if (driveMoved) {
      driveMoved = false
      try { root = await queryOptionalTopic(app, vfsTopic, { query: 'treeRoot', arguments: {} }) as string | null } catch (error) { driveMoved = true; throw error }
    }
    await Promise.all([...waiting].map(key => compare(key, jobs.get(key)!)))
  }

  const comparison = ({ watching }: Job, tree: string | null) => canonicalJson([watching.drive, tree, watching.paths])
  async function compare(key: string, job: Job) {
    const { watching, proc } = job
    if (stopped || job.waking || root === watching.drive || job.settled === comparison(job, root)) return
    const basis = String(proc.step), asking = `${key}?`
    const notBefore = Math.max(job.restsUntil, refusals.waits(key, basis) ?? 0, refusals.waits(asking, '') ?? 0)
    if (notBefore > Date.now()) { if (notBefore !== Infinity) lookAt(notBefore); return }
    try {
      const paths = watching.paths.map(path => path.slice(DRIVE.length))
      const { treeRoot, changed } = await app.query(vfsTopic, { query: 'changed', arguments: { since: watching.drive, paths, limit: 1 } }) as Changed
      refusals.keep({ has: other => other !== asking })
      if (stopped) return
      if (changed?.length === 0) { job.settled = comparison(job, treeRoot); return }
      job.restsUntil = Date.now() + everyMs
      job.waking = wake(key, job, treeRoot).finally(() => { job.waking = null; void lookSoon() })
    } catch (error) { unanswered(asking, error) }
  }

  /**
   * One step of the process. All pages of this device that see the same step of it and the same drive write the same operation, so the log has one. The step is part
   * of its name since a drive can get a tree again that it had before, as when a file is made and removed: that is news to who has seen the file.
   */
  async function wake(key: string, job: Job, tree: string | null) {
    const { pid, incarnation, step } = job.proc, basis = String(step), settled = comparison(job, tree)
    try {
      const name = [app.logId, pid, incarnation, step, tree, refusals.count(key, basis)]
      const submission = { ...submitOptions, operationId: 'drive-watch:' + (await sha256Hex(encoder.encode(canonicalJson(name)))).slice(0, 40),
        updates: [{ topic: procTopic, input: { command: 'step', arguments: { pid, wake: 'drive' } } }] } as OsSubmission
      if (stopped) return
      const { accepted, outcome, reason } = await log.write(submission)
      if (accepted) { job.settled = settled; return }
      // It has ended, or somebody has removed it
      if (/^proc:(?:terminated|unknown_pid)$/u.test(reason ?? '')) { job.settled = settled; procsMoved = true; return }
      throw Object.assign(new Error('DRIVE_WAKE_REFUSED:' + (reason ?? outcome)), { outcome, reason: reason ?? outcome })
    } catch (error) { failed(key, basis, error) }
  }

  /** A question that failed is asked again, later each time. */
  const unanswered = (key: string, error: unknown) => failed(key, '', Object.assign(new Error(String((error as Error)?.message ?? error), { cause: error }), { outcome: 'rejected' }))
  function failed(key: string, basis: string, error: unknown) {
    if (stopped) return
    report(error, key)
    const until = refusals.note(key, basis, error)
    if (until !== Infinity) lookAt(until)
  }

  function lookSoon(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (looking) { again = true; return looking }
    looking = (async () => {
      do {
        again = false
        await look().then(() => refusals.keep({ has: key => key !== LOOK }), error => { unanswered(LOOK, error) })
      } while (again && !stopped)
    })().finally(() => { looking = null })
    return looking
  }

  return {
    /** Look at the log now. */
    tick() { procsMoved = driveMoved = true; return lookSoon() },
    /** Wait until nobody has to be woken any more (tests and shutdown). */
    async idle() {
      for (;;) {
        await looking
        const waking = [...jobs.values()].flatMap(job => job.waking ?? []), rests = timerAt - Date.now()
        if (stopped || (!looking && !waking.length && rests > everyMs)) return
        await (waking.length || looking ? Promise.all(waking) : new Promise(resolve => setTimeout(resolve, Math.max(1, rests))))
      }
    },
    start() {
      if (unsubscribe || stopped) return
      unsubscribe = log.watch(change => {
        const moved = (topic: string) => !change?.changedTopics || change.changedTopics.includes(topic)
        const procs = moved(procTopic), drive = moved(vfsTopic)
        procsMoved ||= procs
        driveMoved ||= drive
        if (procs || (drive && waiting.size)) void lookSoon()
      })
      void lookSoon()
    },
    stop() {
      stopped = true
      unsubscribe?.()
      unsubscribe = null
      if (timer !== null) clearTimeout(timer)
      timer = null
      timerAt = Infinity
    },
  }
}
/** The key of a look that failed, among those of the processes. */
const LOOK = ''
