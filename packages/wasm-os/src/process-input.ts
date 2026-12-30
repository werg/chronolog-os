// SPDX-License-Identifier: MIT
// Browser-safe: what somebody does to a process (types, resizes, clicks), as drafts of the log. The others see at once what it
// comes to. When it goes out, who sees it, when it ends and what a closed tab leaves is Chronolog's to say (`app.draft`).
import { createTypedInput, isLongInput } from './typed-input.ts'
import { expectedProcess, guardProcessInput, interactionUpdates, isCookedLineTty, type InteractionStep } from './proc-interactions.ts'

import type { CommandUpdate, ProcView } from './shapes.ts'

/** One thing somebody did. Of two messages with the same `replaces` in one draft the later one counts. */
export type ProcessAct =
  | { readonly kind: 'text', readonly data: string }
  | { readonly kind: 'resize', readonly cols: number, readonly rows: number }
  | { readonly kind: 'signal', readonly signal: string }
  | { readonly kind: 'message', readonly data: unknown, readonly replaces?: string }
  | { readonly kind: 'steps', readonly steps: readonly InteractionStep[] }

interface Written {
  readonly operationId: string
  readonly commandIds: readonly string[]
  materialized(): Promise<{ readonly outcome?: string, readonly rejectionCode?: string | null }>
  finalized(): Promise<{ readonly outcome?: string, readonly rejectionCode?: string | null }>
}
interface OpenDraft {
  readonly operationId: string
  amend(text: { readonly updates: readonly CommandUpdate[] }): Promise<boolean>
  end(): Promise<Written>
  drop(): void
  readonly ended: Promise<Written | null>
}
/** What it needs of an open log (`LogApplicationSession`). */
export interface InputApp { draft(text: { readonly updates: readonly CommandUpdate[], readonly untilEnd?: boolean }): OpenDraft }

/**
 * The input to a process that nobody else sees, as on a private branch: each act is written as soon as the one before is, and what was done meanwhile goes together.
 * `write` gives the ids of its commands, or rejects.
 */
export const writtenAtOnce = (write: (updates: readonly CommandUpdate[]) => Promise<readonly string[]>): InputApp => ({
  draft(text) {
    let { updates } = text, begun = false, dropped = false
    const operationId = globalThis.crypto.randomUUID()
    const ended = Promise.resolve().then(async (): Promise<Written | null> => {
      begun = true
      if (dropped) return null
      const commandIds = await write(updates), done = () => Promise.resolve({ outcome: 'accepted' })
      return { operationId, commandIds, materialized: done, finalized: done }
    })
    ended.catch(() => {})
    return {
      operationId, ended,
      amend: next => { if (!begun) ({ updates } = next); return Promise.resolve(!begun) },
      end: async () => (await ended)!,
      drop: () => { dropped = true },
    }
  },
})

export interface RefusedInput { readonly acts: readonly ProcessAct[], readonly code: string }

export interface ProcessInputOptions {
  readonly app: InputApp
  readonly pid: string
  readonly topic?: string
  /** The process as the log has it, without drafts. */
  readonly proc: () => ProcView | null | undefined
  /** The process as it is shown, with everybody's drafts (`app.drafts.query`). */
  readonly shown?: () => ProcView | null | undefined
  /** Plain text may land though somebody else typed meanwhile. */
  readonly together?: () => boolean
  /** Something of the input changed: `open`, `refused`, `waiting`. */
  readonly onChange?: () => void
  /** Each write that it became, for whoever asks who typed something. */
  readonly onWritten?: (write: Written) => void
}

const noRoom = /\bproc:(?:inbox_full|http_pending)\b/u

/** `acts` with `act` after them: text goes on, and of two sizes in a row the last one counts. */
export function withAct(acts: readonly ProcessAct[], act: ProcessAct): ProcessAct[] {
  const last = acts.at(-1)
  if (act.kind === 'text' && last?.kind === 'text') return [...acts.slice(0, -1), { kind: 'text', data: last.data + act.data }]
  if (act.kind === 'resize' && last?.kind === 'resize') return [...acts.slice(0, -1), act]
  if (act.kind === 'message' && act.replaces !== undefined) return [...acts.filter(a => a.kind !== 'message' || a.replaces !== act.replaces), act]
  return [...acts, act]
}

/**
 * The commands for `acts` as one write. The program runs once, on all of them. `after`: they count only if the last input before them is this one (null: none).
 * `read`: the process a checked answer was chosen on. The program takes the answer only while it is that one, and takes none without it.
 */
export function actUpdates(pid: string, acts: readonly ProcessAct[], topic = 'procs', after?: string | null, read?: ProcView): CommandUpdate[] {
  const end = acts.at(-1), first = acts.findIndex(a => a.kind === 'text' || a.kind === 'message')
  if (end?.kind === 'steps') {
    const checked = interactionUpdates(pid, acts.map(a => a.kind === 'steps' ? { opKind: 'interaction', steps: [...a.steps] } : { opKind: 'stdin', data: a.kind === 'text' ? a.data : '' }), topic)
    return read === undefined ? checked : guardProcessInput(checked, { pid, proc: read, topic })
  }
  return acts.map((act, i) => {
    const step = i === acts.length - 1
    const [command, args] = act.kind === 'resize' ? ['resize', { cols: act.cols, rows: act.rows, step }] as const
      : act.kind === 'signal' ? ['signal', { signal: act.signal, ...(act.signal !== 'SIGKILL' && { step }) }] as const
        : ['deliver', {
            kind: act.kind === 'text' ? 'stdin' : 'message', data: act.kind === 'steps' ? '' : typeof act.data === 'string' ? act.data : JSON.stringify(act.data ?? {}), step,
            ...(i === first && after !== undefined && { inputAfter: after }),
          }] as const
    return { topic, command, input: { command, arguments: { pid, ...args } } }
  })
}

/** Whether a command is input that the process names as its last (`lastInput`): a delivery, checked interaction, or interrupt key, not a size or another signal. */
const isInput = ({ command, input }: CommandUpdate) => command === 'deliver' || command === 'interact' ||
  command === 'signal' && /^SIG(INT|QUIT)$/.test(String((input as { arguments?: { signal?: unknown } }).arguments?.signal))

/** Whether what is typed into it now is a line that the program gets when it is finished: until then nothing of it is worth a run. */
const takesLines = (proc: ProcView | null | undefined) => isCookedLineTty(proc?.tty) && proc?.tty?.blockingStdin !== false
/** Whether the terminal shows what is typed: a passphrase is never shown to others before it is sent. */
const showsText = (proc: ProcView | null | undefined) => proc?.tty == null || proc.tty.raw === true || proc.tty.echo !== false

type Done = readonly [act: ProcessAct, now: boolean, hold: boolean, whole: boolean]
/** What isn't written yet: a draft that others see, or acts that wait here. */
interface Open {
  acts: readonly ProcessAct[]
  draft: OpenDraft | null
  readonly after: string | null | undefined
  readonly whole: boolean
  /** The process a checked answer in it was chosen on */
  read?: ProcView
  /** What was added to the draft and what it said before. It may have ended a moment earlier, where the log is: then this isn't in it. */
  readonly unsure: { readonly done: Done, readonly before: readonly ProcessAct[], readonly took: Promise<boolean> }[]
}

/** One person's input to one process. */
export function openProcessInput({ app, pid, topic = 'procs', proc, shown = proc, together = () => false, onChange = () => {}, onWritten = () => {} }: ProcessInputOptions) {
  let open: Open | null = null
  let refused: RefusedInput | null = null
  let waiting: { left: number } | null = null
  // What was typed here last, and what the log had as the last input when it was: whoever goes on typing answers what they typed themselves
  let own: { readonly id: string, readonly over: string | null } | null = null
  const ownIds = new Set<string>()
  // What ends just now, and what was done since: that follows it by its name, which it gets when it is signed
  let ending: Open | null = null
  let later: Done[] = []

  const lastInput = () => {
    const last = proc()?.lastInput ?? null
    return own !== null && (last === own.over || last !== null && ownIds.has(last)) ? own.id : last
  }
  const refuse = (acts: readonly ProcessAct[], error: unknown) => {
    const text = acts.map(a => a.kind === 'text' ? a.data : '').join('')
    const { reason, code, message } = (error ?? {}) as { reason?: string, code?: string, message?: string }, why = reason ?? code ?? message ?? String(error)
    // It fits in when the program has read
    if (noRoom.test(why) && text !== '' && acts.every(a => a.kind === 'text')) typed.type(text)
    else { refused = { acts, code: why }; onChange() }
  }
  const outcomeOf = ({ outcome, rejectionCode }: Awaited<ReturnType<Written['materialized']>>) => {
    if (outcome === 'rejected') throw Object.assign(new Error(rejectionCode ?? 'proc:refused'), { reason: rejectionCode ?? 'proc:refused' })
  }
  const written = (write: Written, acts: readonly ProcessAct[]) => {
    // It has one id for each command of the write, in their order
    const id = write.commandIds[actUpdates(pid, acts, topic).findLastIndex(isInput)]
    if (id !== undefined) {
      own = { id, over: proc()?.lastInput ?? null }
      ownIds.add(id)
      if (ownIds.size > 256) ownIds.delete(ownIds.values().next().value!)
    }
    onWritten(write)
  }

  /** Shows the others what `it` says, for the first time or once more, with `done` in it. */
  function show(it: Open, done: Done, before: readonly ProcessAct[]) {
    const updates = actUpdates(pid, it.acts, topic, it.after, it.read)
    if (it.draft !== null) {
      // One that couldn't be opened says so itself
      const added = { done, before, took: it.draft.amend({ updates }).catch(() => true) }
      it.unsure.push(added)
      void added.took.then(took => { if (took && it.unsure[0] === added) it.unsure.shift() })
      return
    }
    begin(it)
  }

  function begin(it: Open) {
    const draft = it.draft = app.draft({ updates: actUpdates(pid, it.acts, topic, it.after, it.read), ...(it.whole && { untilEnd: true }) })
    void (async () => {
      let write: Written | null
      try {
        write = await draft.ended
        // What came too late for it is done again after it
        const took = await Promise.all(it.unsure.map(added => added.took)), first = took.indexOf(false)
        const missed = first < 0 ? [] : it.unsure.slice(first)
        if (missed.length > 0) it.acts = missed[0]!.before
        if (write !== null) written(write, it.acts)
        over(it, missed.map(added => added.done))
      } catch (error) {
        over(it)
        refuse(it.acts, error)
        return
      }
      if (write === null) return
      try {
        outcomeOf(await write.materialized())
        // Something written earlier may come later: then it is refused after all
        outcomeOf(await write.finalized())
      } catch (error) {
        // It typed nothing: what is typed next follows what the log has
        if (own !== null && write.commandIds.includes(own.id)) own = null
        refuse(it.acts, error)
      }
    })()
  }

  function over(it: Open, missed: readonly Done[] = []) {
    if (open === it) open = null
    if (ending === it) ending = null
    for (const done of [...missed, ...later.splice(0)]) take(...done)
    onChange()
  }

  function finish() {
    const it = open
    if (it === null) return
    open = null
    ending = it
    if (it.draft === null) begin(it)
    void it.draft!.end().catch(() => {})
  }

  /** A piece of a long text, or what there was no room for: written at once, after the one before it. */
  const send = async (piece: ProcessAct) => {
    const write = await app.draft({ updates: actUpdates(pid, [piece], topic) }).end()
    written(write, [piece])
    outcomeOf(await write.materialized())
  }
  const typed = createTypedInput({
    send: data => send({ kind: 'text', data }),
    interrupt: () => send({ kind: 'signal', signal: 'SIGINT' }),
    getProc: () => proc() ?? null,
    onWaiting: now => { waiting = now; onChange() },
    onStop: (error, unsent) => { if (unsent !== '') { refused = { acts: [{ kind: 'text', data: unsent }], code: (error as Error).message }; onChange() } },
  })

  function take(...done: Done) {
    const [act, now, hold, whole] = done
    // A shape that is being drawn is a write of its own
    if (open !== null && open.whole !== whole) finish()
    if (ending !== null) { later.push(done); return }
    const last = open?.acts.at(-1)
    if (act.kind === 'text' && !hold && (typed.busy || isLongInput((last?.kind === 'text' ? last.data : '') + act.data))) {
      // It follows what was typed before it
      finish()
      typed.type(act.data)
      return
    }
    const seen = shown(), plain = act.kind === 'text' && !now && (takesLines(seen) || !showsText(seen))
    const it = open ??= { acts: [], draft: null, unsure: [], whole, after: act.kind === 'text' && !takesLines(seen) && !together() ? lastInput() : undefined }, before = it.acts
    it.acts = withAct(before, act)
    const chosenOn = act.kind === 'steps' ? proc() : null
    if (chosenOn) it.read = { ...chosenOn, lastInput: lastInput() ?? undefined }
    if (it.draft !== null || !hold && !plain) show(it, done, before)
    if (now) finish()
    onChange()
  }

  return {
    /**
     * Somebody did this. `now`: it is finished (Enter, a control key, a signal). `hold`: it stays here until somebody finishes it. So does by itself what
     * the terminal doesn't show, and a line that isn't complete. `whole`: half of it means nothing, like a shape that is being dragged. The others see it
     * grow, and it is written with the act that comes with `now`, never before.
     */
    act(act: ProcessAct, { now = false, hold = false, whole = false }: { readonly now?: boolean, readonly hold?: boolean, readonly whole?: boolean } = {}) {
      if (refused !== null && act.kind !== 'resize') { refused = null; onChange() }
      if (typed.busy && (act.kind === 'signal' ? act.signal === 'SIGINT' : act.kind === 'text' && act.data === '\x03')) typed.drop()
      take(act, now, hold, whole)
    },
    finish,
    /** Takes back what isn't finished. */
    discard() {
      typed.drop()
      const it = open
      open = null
      later = []
      refused = null
      it?.draft?.drop()
      onChange()
    },
    /** The process may have changed: text there was no room for is tried again. */
    changed() { typed.changed() },
    /** What isn't written yet. */
    get open(): readonly ProcessAct[] { return later.reduce<readonly ProcessAct[]>((acts, [act]) => withAct(acts, act), open?.acts ?? []) },
    /** The last that the process didn't take, until somebody types again or `seen`. */
    get refused(): RefusedInput | null { return refused },
    seen() { refused = null; onChange() },
    /** The program doesn't read: so many characters wait. */
    get waiting() { return waiting },
    get busy() { return open !== null || ending !== null || later.length > 0 || typed.busy },
    /** Something is on its way to the log, and isn't only held here. */
    get sending() { return ending !== null || typed.busy },
  }
}
export type ProcessInput = ReturnType<typeof openProcessInput>
