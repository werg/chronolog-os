// SPDX-License-Identifier: MIT
// Browser-safe: what somebody does to a process (types, resizes, clicks), as drafts of the log. The others see at once what it
// comes to. When it goes out, who sees it, when it ends and what a closed tab leaves is Chronolog's to say (`app.draft`).
import { createTypedInput, isLongInput } from './typed-input.ts'
import { expectedProcess, interactionUpdates, isCookedLineTty, type InteractionStep } from './proc-interactions.ts'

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
  amend(text: { readonly updates: readonly CommandUpdate[] }): boolean
  end(): Promise<Written>
  drop(): void
  readonly ended: Promise<Written | null>
}
/** What it needs of an open log (`LogApplicationSession`). */
export interface InputApp { draft(text: { readonly updates: readonly CommandUpdate[] }): OpenDraft }

export interface RefusedInput { readonly acts: readonly ProcessAct[], readonly code: string }

export interface ProcessInputOptions {
  readonly app: InputApp
  readonly pid: string
  readonly topic?: string
  /** The process as the log has it, without drafts. */
  readonly proc: () => ProcView | null | undefined
  /** The process as it is shown, with everybody's drafts (`app.drafts.view()`). */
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

/** The commands for `acts` as one write. The program runs once, on all of them. `after`: they count only if the last input before them is this one (null: none). */
export function actUpdates(pid: string, acts: readonly ProcessAct[], topic = 'procs', after?: string | null): CommandUpdate[] {
  const end = acts.at(-1), first = acts.findIndex(a => a.kind === 'text' || a.kind === 'message')
  if (end?.kind === 'steps') {
    return interactionUpdates(pid, acts.map(a => a.kind === 'steps' ? { opKind: 'interaction', steps: [...a.steps] } : { opKind: 'stdin', data: a.kind === 'text' ? a.data : '' }), topic)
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

/** Whether what is typed into it now is a line that the program gets when it is finished: until then nothing of it is worth a run. */
const takesLines = (proc: ProcView | null | undefined) => isCookedLineTty(proc?.tty) && proc?.tty?.blockingStdin !== false
/** Whether the terminal shows what is typed: a passphrase is never shown to others before it is sent. */
const showsText = (proc: ProcView | null | undefined) => proc?.tty == null || proc.tty.raw === true || proc.tty.echo !== false

/** What isn't written yet: a draft that others see, or acts that wait here. */
interface Open { acts: readonly ProcessAct[], draft: OpenDraft | null, readonly after: string | null | undefined }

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
  let later: (readonly [act: ProcessAct, now: boolean, hold: boolean])[] = []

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
  const written = (write: Written) => {
    const id = write.commandIds.at(-1)
    if (id !== undefined) {
      own = { id, over: proc()?.lastInput ?? null }
      ownIds.add(id)
      if (ownIds.size > 256) ownIds.delete(ownIds.values().next().value!)
    }
    onWritten(write)
  }

  /** Shows the others what `it` says, or says something else than before. False: it had ended. */
  function show(it: Open): boolean {
    const updates = actUpdates(pid, it.acts, topic, it.after)
    if (it.draft !== null) return it.draft.amend({ updates })
    const draft = it.draft = app.draft({ updates })
    void draft.ended.then(write => {
      if (write !== null) written(write)
      over(it)
      if (write === null) return
      // Something written earlier may come later: then it is refused after all
      void write.materialized().then(async now => { outcomeOf(now); outcomeOf(await write.finalized()) }).catch(error => {
        // It typed nothing: what is typed next follows what the log has
        if (own !== null && write.commandIds.includes(own.id)) own = null
        refuse(it.acts, error)
      })
    }, error => { over(it); refuse(it.acts, error) })
    return true
  }

  function over(it: Open) {
    if (open === it) open = null
    if (ending === it) ending = null
    for (const [act, now, hold] of later.splice(0)) take(act, now, hold)
    onChange()
  }

  function finish() {
    const it = open
    if (it === null) return
    open = null
    ending = it
    if (it.draft === null) show(it)
    void it.draft!.end().catch(() => {})
  }

  /** A piece of a long text, or what there was no room for: written at once, after the one before it. */
  const send = async (piece: ProcessAct) => {
    const write = await app.draft({ updates: actUpdates(pid, [piece], topic) }).end()
    written(write)
    outcomeOf(await write.materialized())
  }
  const typed = createTypedInput({
    send: data => send({ kind: 'text', data }),
    interrupt: () => send({ kind: 'signal', signal: 'SIGINT' }),
    getProc: () => proc() ?? null,
    onWaiting: now => { waiting = now; onChange() },
    onStop: (error, unsent) => { if (unsent !== '') { refused = { acts: [{ kind: 'text', data: unsent }], code: (error as Error).message }; onChange() } },
  })

  function take(act: ProcessAct, now: boolean, hold: boolean) {
    if (ending !== null) { later.push([act, now, hold]); return }
    const last = open?.acts.at(-1)
    if (act.kind === 'text' && !hold && (typed.busy || isLongInput((last?.kind === 'text' ? last.data : '') + act.data))) {
      // It follows what was typed before it
      finish()
      typed.type(act.data)
      return
    }
    const seen = shown(), plain = act.kind === 'text' && !now && (takesLines(seen) || !showsText(seen))
    const begin = (): Open => ({ acts: [], draft: null, after: act.kind === 'text' && !takesLines(seen) && !together() ? lastInput() : undefined })
    const it = open ??= begin(), before = it.acts
    it.acts = withAct(before, act)
    if (it.draft !== null || !hold && !plain) {
      if (!show(it)) {
        // It ended a moment ago, without this
        it.acts = before
        open = null
        ending = it
        later.push([act, now, hold])
        return
      }
    }
    if (now) finish()
    onChange()
  }

  return {
    /**
     * Somebody did this. `now`: it is finished (Enter, a control key, a signal). `hold`: it stays here until somebody finishes it. So does by itself what
     * the terminal doesn't show, and a line that isn't complete.
     */
    act(act: ProcessAct, { now = false, hold = false }: { readonly now?: boolean, readonly hold?: boolean } = {}) {
      if (refused !== null && act.kind !== 'resize') { refused = null; onChange() }
      if (typed.busy && (act.kind === 'signal' ? act.signal === 'SIGINT' : act.kind === 'text' && act.data === '\x03')) typed.drop()
      take(act, now, hold)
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
    get busy() { return open !== null || later.length > 0 || typed.busy },
  }
}
export type ProcessInput = ReturnType<typeof openProcessInput>
