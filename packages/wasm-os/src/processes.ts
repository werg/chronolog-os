/**
 * The processes of an OS. Each stands in the state of its tree and nowhere else, so their list is read from the trees when somebody asks
 * (`{ query: 'processes', trees }` of `os/<name>`), and costs a process nothing. Whoever asks names the trees, of the topics that the log has.
 *
 * Everybody sees them all. A signal goes to a process's tree with the write that sends it, and the tree says whether its author may.
 */
import type { OsAccounts, ProcRecord, ProcStep, ProcTreeState, ProcView, SentCommands, StagedCommand } from './shapes.ts'

/** Where a run puts the signals for processes of other trees. No topic: whoever runs it sends each to its tree (`sendSignals`). */
export const SIGNALS_TOPIC = 'chronolog/signals'
/** What a tree knows; the number of each is Linux's. */
export const TREE_SIGNALS: readonly string[] = ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM', 'SIGWINCH']
/** Whether a topic holds processes, by its name. */
export const isTree = (topic: unknown): topic is string => typeof topic === 'string' && (topic === 'procs' || /^(?:procs|proc-tree)\/[A-Za-z0-9._-]{1,64}$/u.test(topic))

/**
 * Strip bulky historical `stdout`/`frame` payloads from `stepHistory` while keeping all
 * rebase, timeline, and scrubber refs (`step`, `stepId`, `checkpointRoot`, `ramRoot`, `timeMs`).
 */
export function slimStepHistory<H extends readonly ProcStep[] | null | undefined>(history: H): H | ProcStep[] {
  if (!Array.isArray(history) || history.length === 0) return history
  let out: ProcStep[] | null = null
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i]
    if (!item || typeof item !== 'object') continue
    if (Object.hasOwn(item, 'stdout') || Object.hasOwn(item, 'frame')) {
      out ??= history.slice()
      const next: ProcStep = { step: item.step }
      if (item.stepId !== undefined) next.stepId = item.stepId
      if (item.checkpointRoot !== undefined) next.checkpointRoot = item.checkpointRoot
      if (item.ramRoot !== undefined) next.ramRoot = item.ramRoot
      if (item.timeMs !== undefined) next.timeMs = item.timeMs
      out[i] = next
    }
  }
  return out ?? history
}

/** Project one process record to slim `stepHistory` refs while keeping its live `stdout`/`frame` intact. */
export function slimProcessRecord<P extends ProcView | null | undefined>(proc: P): P {
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stepHistory) || proc.stepHistory.length === 0) {
    return proc
  }
  const slimmed = slimStepHistory(proc.stepHistory)
  return slimmed === proc.stepHistory ? proc : { ...proc, stepHistory: slimmed }
}

export interface OsProcess {
  /** One for the whole OS, and always the same. The processes within a job count from 1, so theirs is never one of these. */
  readonly number: number
  readonly topic: string
  readonly pid: string
  /** The parent's number, or 0. */
  readonly ppid: number
  readonly user: string
  /** `R`: it has something to do, or somebody plays it now. `S`: it waits. */
  readonly state: 'R' | 'S'
  /** Its command line, or the program in brackets of a copy that the OS keeps ready to start others from. */
  readonly args: string
  /** Whether whoever asked (`as`) may send it a signal, as its tree will say. */
  readonly may: boolean
}
/** Who asks: as `CHRONOLOG_PRINCIPAL` and `CHRONOLOG_IDENTITY` say it, and whether they administer the log. */
export interface Asker { readonly principal?: unknown, readonly identity?: unknown, readonly admin?: unknown }
export interface ProcessSources {
  readonly stateOf: (topic: string) => unknown
  readonly accounts: OsAccounts
  readonly sha256: (text: string) => string
  /** Whose an account or key is, as `accounts` names them. */
  readonly principalOf: (id: string) => string
}

/** The numbers of the shell's own jobs begin at 2^22, those of a job's processes at 1. */
const FIRST = 2 ** 20, LAST = 2 ** 22
/** Of one tree. Whoever writes may begin one, with a reducer that says what it likes. */
const MAX_LISTED = 1024
const MAX_ARGS = 1024

const own = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => Object.hasOwn(map, key) ? map[key] : undefined

function maySignal(proc: ProcRecord, who: Asker, principalOf: ProcessSources['principalOf']): boolean {
  if (who.admin === true) return true
  const rule: unknown = proc.permissions?.signal, member = who.identity === 'member'
  const is = (id: unknown) => typeof id === 'string' && principalOf(id) === who.principal
  if (rule === 'owner') return is(proc.owner) || is(proc.ownerKey)
  const named = (rule as { principals?: unknown } | null | undefined)?.principals
  return rule === 'anyone' || ((rule === 'writers' || rule === 'members') && member) || (Array.isArray(named) && named.some(is))
}

/** The processes of `trees` that have not ended, by number. */
export function processesOf(trees: readonly unknown[], who: Asker, { stateOf, accounts, sha256, principalOf }: ProcessSources): OsProcess[] {
  const numberOf = (topic: string, pid: string) => FIRST + parseInt(sha256(JSON.stringify([topic, pid])).slice(0, 12), 16) % (LAST - FIRST)
  const out: OsProcess[] = []
  for (const topic of new Set(trees.filter(isTree))) {
    const tree = stateOf(topic) as Partial<ProcTreeState> & { live?: { pid?: unknown, seats?: unknown } } | null | undefined
    const procs = tree?.procs
    if (typeof procs !== 'object' || procs === null) continue
    const runs = (pid: string) => { const proc = own(procs, pid); return typeof proc === 'object' && proc !== null && typeof proc.status === 'string' && proc.status !== 'exited' && proc.status !== 'killed' ? proc : null }
    let listed = 0
    for (const pid of Object.keys(procs)) {
      const proc = runs(pid)
      if (proc === null || typeof proc.owner !== 'string') continue
      if (++listed > MAX_LISTED) break
      const played = tree?.live?.pid === pid && Array.isArray(tree.live.seats) && tree.live.seats.some(seat => seat !== null)
      const line = (Array.isArray(proc.argv) && proc.argv.length > 0 ? proc.argv.map(String).join(' ') : pid).slice(0, MAX_ARGS).replace(/[\x00-\x1f\x7f-\x9f]/gu, '?')
      const principal = principalOf(proc.owner), { parentPid } = proc
      out.push({
        number: numberOf(topic, pid), topic, pid,
        ppid: typeof parentPid === 'string' && runs(parentPid) !== null ? numberOf(topic, parentPid) : 0,
        user: own(accounts, principal)?.user ?? principal.slice(0, 8),
        state: played || ['ready', 'running', 'yielded'].includes(proc.status) ? 'R' : 'S',
        args: pid.startsWith('tpl-') ? `[${line.split(' ', 1)[0]!.split('/').at(-1)}]` : line,
        may: maySignal(proc, who, principalOf),
      })
    }
  }
  return out.sort((a, b) => a.number - b.number || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0))
}

/** What a run put at SIGNALS_TOPIC, for each tree; null: not as it should be. */
function signalsFor(staged: unknown): Map<string, StagedCommand[]> | null {
  const trees = new Map<string, StagedCommand[]>()
  for (const write of Array.isArray(staged) ? staged as (Partial<StagedCommand> | null)[] : [null]) {
    const args = write?.arguments as Record<string, unknown> | undefined
    if (write?.command !== 'signal' || !args || typeof args !== 'object' || Object.keys(args).length !== 3 || !isTree(args.topic) ||
        typeof args.pid !== 'string' || typeof args.signal !== 'string' || !TREE_SIGNALS.includes(args.signal)) return null
    trees.set(args.topic, [...(trees.get(args.topic) ?? []), { command: 'signal', arguments: { pid: args.pid, signal: args.signal } }])
  }
  return trees
}

/** `sent` with the signals among it on their way to the trees; null: one is not as it should be. */
export function sendSignals(sent: readonly SentCommands[]): SentCommands[] | null {
  const signals = sent.filter(({ topic }) => topic === SIGNALS_TOPIC)
  if (signals.length === 0) return [...sent]
  const trees = signalsFor(signals.flatMap(({ commands }) => commands))
  if (trees === null) return null
  const out = sent.filter(({ topic }) => topic !== SIGNALS_TOPIC).map(({ topic, commands }) => {
    const more = trees.get(topic) ?? []
    trees.delete(topic)
    return { topic, commands: [...commands, ...more] }
  })
  return [...out, ...[...trees].map(([topic, commands]) => ({ topic, commands }))]
}
