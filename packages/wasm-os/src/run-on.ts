// SPDX-License-Identifier: MIT
//! Runs a program here, or has it run by a member whom one names (Chronolog's docs/PRIVATE_COMPUTE_PHASE1.md §5.1 and §7).
//!
//!   const ran = await runHere(program, { maxFuel })
//!   const id = await askRun(desk, program, { on: 'bob', withinMs, asks, confirm })   // sealed to bob, or not sent
//!   const { outcome } = await collectRun(desk, id, { asks })                         // also after a restart
//!   await forgetAsk(asks, id)
//!
//! **Nothing here takes another way by itself.** What can't be sealed isn't sent, what the named member doesn't do is done neither by
//! another one nor by this device, and a result that came out otherwise here is an error and not replaced by this device's own.

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  encodeRunWork, makeOpening, openOutput, openWorkWith, RunFormatError, runRequest, runRequestId, runSalt, saidOf, saidUndelivered, sealWork, unitsOf,
  type RunRequest,
} from '@chronolog/derivations/runs'
import { bytesToHex } from '@chronolog/peer-session/canonical'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef, readBlobDag } from '@chronolog/peer-session/kernel'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { MAX_REQUEST_MS, namedCheckers, RunEntryRefused, type BuildersDesk, type BuildersState, type ExecutorOffer, type RequestStanding } from './builders-desk.ts'
import type { RunJournal } from './executor.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import { outputRootOf, putBundleContent, readRunRecord, resultOfRun, runIdOf, type RunBundle } from './run-record.ts'
import { runSandbox, type RunSandbox } from './run-sandbox.ts'
import { workOf, type RunOutcome } from './run-work.ts'

/** What is to be run. The first of `args` is the program's name. */
export interface RunProgram { readonly module: Uint8Array, readonly args: readonly string[], readonly input: Uint8Array }

/** `over`: nothing more will come of the request, and what was kept for it is gone. */
export class RunOnError extends Error {
  readonly code: string
  readonly over: boolean
  constructor(code: string, why: string, { over = false, cause }: { readonly over?: boolean, readonly cause?: unknown } = {}) {
    super(`${code}: ${why}`, cause === undefined ? undefined : { cause })
    this.name = 'RunOnError'
    this.code = code
    this.over = over
  }
}

// --- Here ----------------------------------------------------------------------------------------

export interface RunHereOptions { readonly maxFuel?: number, readonly maxMemoryBytes?: number, readonly sandbox?: RunSandbox, readonly signal?: AbortSignal }

/** Runs a program on this device, the way an executor would. */
export async function runHere({ module, args, input }: RunProgram, { maxFuel = LEAF_COMMAND_FUEL, maxMemoryBytes, sandbox, signal }: RunHereOptions = {}): Promise<RunOutcome> {
  const memory = maxMemoryBytes === undefined ? {} : { maxMemoryBytes }
  const { work } = await workOf(module, args, input, { maxFuel, ...memory })
  const ran = await (sandbox ?? await runSandbox(maxMemoryBytes === undefined ? {} : { memoryBytes: maxMemoryBytes })).run(work, { maxFuel, ...(signal === undefined ? {} : { signal }) })
  if ('failed' in ran) throw new RunOnError('RUN_IMPOSSIBLE', `it can't be run: ${ran.failed} ${ran.detail}`)
  return ran
}

/** What a run printed and how it ended. `rejected`: why it was stopped, as by the end of its fuel. */
export interface Printed { readonly exitCode: number | null, readonly rejected?: string, readonly stdout: Uint8Array, readonly stderr: Uint8Array }

/** Reads the streams of an outcome. Null where it lacks the content of one. */
export async function printedBy({ output, nodes }: Pick<RunOutcome, 'output' | 'nodes'>): Promise<Printed | null> {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  await putBundleContent({ nodes } as unknown as RunBundle, cas)
  const said = (output ?? {}) as { exitCode?: number, rejected?: string, stdout?: string, stderr?: string, stdoutRef?: string, stderrRef?: string }
  // A long or binary stream is recorded as a blob
  const stream = async (text: string | undefined, ref: string | undefined) => ref === undefined ? new TextEncoder().encode(text ?? '')
    : readBlobDag(cas, parseCasRef(ref), 'any').catch(() => null)
  const [stdout, stderr] = [await stream(said.stdout, said.stdoutRef), await stream(said.stderr, said.stderrRef)]
  if (stdout === null || stderr === null) return null
  return { exitCode: said.exitCode ?? null, ...(said.rejected === undefined ? {} : { rejected: said.rejected }), stdout, stderr }
}

// --- What is kept of a request until its output is here --------------------------------------------

interface KeptAsk {
  readonly v: 1
  readonly logId: string
  readonly topic: string
  readonly request: RunRequest
  readonly deadlineMs: number
  /** The content key in base64, which opens input and output; null for a public request. */
  readonly key: string | null
  readonly check: number
  /** Who was shown to the person as those who could read it in a dispute. Nobody else is given the key. */
  readonly checkers: readonly string[]
}

const KEPT = 'chronolog-run-ask-'

/** Requests kept as files that only their owner can read, one each, so several commands can wait at once. */
export function askFiles(dir: string): RunJournal {
  const at = (key: string) => join(dir, `${key}.json`)
  return {
    get: key => readFile(at(key)).then(bytes => new Uint8Array(bytes), (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    }),
    put: async (key, bytes) => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const made = `${at(key)}.${globalThis.crypto.randomUUID()}`
      try {
        const file = await open(made, 'wx', 0o600)
        try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
        await rename(made, at(key))
      } finally { await rm(made, { force: true }) }
    },
    delete: key => rm(at(key), { force: true }),
  }
}

/** Erases what was kept: after this nobody can open the output with this device's help. */
export const forgetAsk = async (asks: RunJournal, id: string): Promise<void> => { await asks.delete?.(KEPT + id) }

// --- Asking --------------------------------------------------------------------------------------

/** What each party on the way to the log's service gets to know: the `review` of a client of `@chronolog/relay`. */
export interface RunPath {
  readonly parties: readonly { readonly operator: string, readonly part: string, readonly sees: readonly string[] }[]
  readonly warnings: readonly string[]
}

export interface AskRunOptions {
  /** A key id, or the account id of a member who offers to run things. */
  readonly on: string
  readonly withinMs: number
  /** Don't seal: whoever reads the log reads program, input and output. Refused in a private domain. */
  readonly isPublic?: boolean
  readonly maxFuel?: number
  readonly maxMemoryBytes?: number
  /** How likely this device runs it again to compare: 0.02 unless said otherwise. */
  readonly check?: number
  readonly asks: RunJournal
  /** Shown who will be able to read what, before anything is sealed or sent. Only `true` goes on. */
  readonly confirm: (readers: readonly string[]) => boolean | Promise<boolean>
  /** How this session reaches the service, where it goes through a relay. */
  readonly path?: RunPath
  readonly signal?: AbortSignal
}

/** How long to wait for a log that isn't final yet, and after a deadline for what was written before it. */
export const FINAL_MS = 120_000
/** An opening holds the key for so many at most. */
const MAX_CHECKERS = 16

/** Asks the named member to run a program, and gives the request's id once the log took it. Throws `RunOnError` where it isn't sent. */
export async function askRun(desk: BuildersDesk, { module, args, input }: RunProgram, options: AskRunOptions): Promise<string> {
  const { app } = desk, { on, withinMs, isPublic = false, check = 0.02, asks, confirm } = options
  if (isPublic && desk.visibility === 'private') throw new RunOnError('RUN_PUBLIC_REFUSED', 'this log is private, and --public would show the input to all of its readers. Leave it away to seal the run')
  if (!(withinMs > 0 && withinMs <= MAX_REQUEST_MS)) throw new RunOnError('RUN_TIME_INVALID', 'it can be given up to 30 days')
  if (!(check >= 0 && check <= 1)) throw new RunOnError('RUN_CHECK_INVALID', 'the chance to check is between 0 and 1')
  const state = await finalState(desk, options.signal), [id, offer] = executorNamed(desk, state, on)
  const maxFuel = options.maxFuel ?? Math.min(LEAF_COMMAND_FUEL, offer.maxFuel)
  if (maxFuel > offer.maxFuel) throw new RunOnError('RUN_FUEL_OVER', `${on} runs at most ${offer.maxFuel} units of fuel`)
  const checkers = isPublic ? [] : openableTo(desk, state, id)

  if (await confirm(readersOf(desk, { id, isPublic, checkers, ...(options.path === undefined ? {} : { path: options.path }) })) !== true) throw new RunOnError('RUN_NOT_CONFIRMED', 'nothing was sent')

  const { work, runId } = await workOf(module, args, input, { maxFuel, ...(options.maxMemoryBytes === undefined ? {} : { maxMemoryBytes: options.maxMemoryBytes }) })
  const terms = { maxFuel, runs: { mode: 'trusted', executor: id } } as const
  const sealed = isPublic ? null : await sealWork(work, runId, terms, base64ToBytes(offer.key))
  const ref = await desk.store(sealed === null ? encodeRunWork(work) : sealed.box)
  const request = runRequest(sealed === null ? { ...terms, sealed: false, run: runId } : sealed.draft, ref), requestId = runRequestId(request), deadlineMs = Date.now() + withinMs
  const kept: KeptAsk = { v: 1, logId: app.logId, topic: desk.topic, request, deadlineMs, key: sealed === null ? null : bytesToBase64(sealed.key), check, checkers }
  // On disk before it is asked: without the key nobody here can read what comes back
  await asks.put(KEPT + requestId, new TextEncoder().encode(JSON.stringify(kept)), { durability: 'strict' })
  try {
    await desk.enter(`run.request.${requestId}.${deadlineMs}`, 'request', { request, deadlineMs }, [ref])
  } catch (error) {
    if (!(error instanceof RunEntryRefused)) throw error
    await forgetAsk(asks, requestId)
    throw new RunOnError('RUN_REQUEST_REFUSED', `the log doesn't take the request: ${error.code}`, { over: true, cause: error })
  }
  return requestId
}

async function finalState(desk: BuildersDesk, signal: AbortSignal = new AbortController().signal): Promise<BuildersState> {
  const until = Date.now() + FINAL_MS
  for await (const _ of desk.passes(signal)) {
    const state = await desk.state()
    if (state !== null) return state
    if (Date.now() > until) break
  }
  throw new RunOnError('RUN_LOG_NOT_FINAL', `nothing of "${desk.topic}" is final here, so nobody can be asked. Does this log have that topic?`)
}

/** The devices that a key id or an account id means. Somebody's display name isn't taken: everybody chooses their own. */
export const devicesOf = (app: BuildersDesk['app'], name: string): string[] =>
  /^[0-9a-f]{64}$/u.test(name) ? [name] : app.members().filter(({ accountId }) => accountId === name).map(({ principalHex }) => String(principalHex))

/** How a device is shown to a person: its account and its key. */
export function shownIn(app: BuildersDesk['app']): (key: string) => string {
  const accounts = new Map(app.members().map(({ principalHex, accountId }) => [String(principalHex), accountId]))
  return key => accounts.get(key) === undefined ? key : `${accounts.get(key)} (${key})`
}

/** What the way to the service shows, in a line for a person. */
export const pathLine = (path: RunPath | undefined): string => path === undefined ? 'Whoever runs the log\'s service sees your network address: this session goes through no relay.'
  : path.parties.map(({ operator, part, sees }) => `${operator} (${part}) sees: ${sees.join(', ')}.`).concat(path.warnings.map(warning => `Warning: ${warning}.`)).join(' ')

/** Who is meant. */
function executorNamed({ app }: BuildersDesk, state: BuildersState, on: string): readonly [string, ExecutorOffer] {
  const [id, ...more] = devicesOf(app, on).filter(each => Object.hasOwn(state.executors, each)), offer = id === undefined ? undefined : state.executors[id]
  if (id === undefined || offer === undefined) throw new RunOnError('RUN_EXECUTOR_UNKNOWN', `${on} doesn't offer to run anything in this log`)
  if (more.length > 0) throw new RunOnError('RUN_EXECUTOR_AMBIGUOUS', `several devices of ${on} run things. Name one by its key id: ${[id, ...more].join(', ')}`)
  if (Object.hasOwn(state.distrusted, id)) throw new RunOnError('RUN_EXECUTOR_DISTRUSTED', `${on} was found to have claimed a wrong result`)
  if (id === app.id) throw new RunOnError('RUN_EXECUTOR_SELF', 'that is this device. Leave --on away to run it here')
  return [id, offer]
}

/** Who can be shown a sealed request in a dispute: those named to vote who published a key. */
const openableTo = ({ app }: BuildersDesk, state: BuildersState, executor: string): string[] =>
  namedCheckers(state).filter(id => id !== executor && id !== app.id && Object.hasOwn(state.executors, id)).slice(0, MAX_CHECKERS)

/** Who will be able to read what, in lines for a person. */
function readersOf({ app, visibility }: BuildersDesk, { id, isPublic, checkers, path }: { readonly id: string, readonly isPublic: boolean, readonly checkers: readonly string[], readonly path?: RunPath }): string[] {
  const named = shownIn(app), log = visibility === 'public' ? 'Everybody' : 'Every reader of this log'
  return [
    ...(isPublic ? ['NOT SEALED: everybody can read the program, its arguments, its input and its output.', `${named(id)} runs it.`] : [
      `${named(id)} will read the program, its arguments and its input, and makes the output. They could show them to others.`,
      checkers.length === 0 ? 'If you dispute the result: nobody else, but nobody can settle it either, since no checker of this log has a key.'
        : `If you dispute the result, these will read them too: ${checkers.map(named).join(', ')}.`,
      `${log} sees that you asked them and when, how much fuel you allow and they use, and how long input and output are.`,
    ]),
    pathLine(path),
  ]
}

// --- Getting the output --------------------------------------------------------------------------

export interface CollectRunOptions {
  readonly asks: RunJournal
  readonly signal?: AbortSignal
  readonly sandbox?: RunSandbox
  /** Told in words what it waits for. */
  readonly note?: (text: string) => void
}
export interface CollectedRun {
  readonly request: string
  readonly executor: string
  /** How the claim stands: `claimed` can still be disputed, `accepted` can't be any more. */
  readonly state: RequestStanding['state']
  /** What the log has as the executor's word: a hash of the result, and the units. */
  readonly said: string
  readonly outcome: RunOutcome
  /** Whether this device ran it again and got the same. */
  readonly checked: boolean
}

/** Waits for the output of a request that this device made, opens it and compares it with what was claimed. What was kept stays until `forgetAsk`, or until the request is over. */
export async function collectRun(desk: BuildersDesk, id: string, options: CollectRunOptions): Promise<CollectedRun> {
  const bytes = /^[0-9a-f]{64}$/u.test(id) ? await options.asks.get(KEPT + id) : null
  if (bytes === null) throw new RunOnError('RUN_NOT_KEPT', `this device has no open request ${id}`)
  const ask = JSON.parse(new TextDecoder().decode(bytes)) as KeptAsk
  if (ask.logId !== desk.app.logId || ask.topic !== desk.topic) throw new RunOnError('RUN_OTHER_LOG', `the request was made in the topic "${ask.topic}" of the log ${ask.logId}`)
  try { return await collect(desk, id, ask, options) } catch (error) {
    if (error instanceof RunOnError && error.over) await forgetAsk(options.asks, id)
    throw error
  }
}

async function collect(desk: BuildersDesk, id: string, ask: KeptAsk, { signal = new AbortController().signal, sandbox, note = () => undefined }: CollectRunOptions): Promise<CollectedRun> {
  const { request } = ask, { executor } = request.runs, key = ask.key === null ? null : base64ToBytes(ask.key)
  const over = (code: string, why: string) => new RunOnError(code, why, { over: true }), later = 'Ask for it again with: chronolog run fetch ' + id
  let told = '', coin: boolean | null = null
  const tell = (text: string) => { if (text !== told) { told = text; note(text) } }

  /** What this device gets for the same work, as the executor would claim it; null where it can't run it. */
  const own = async (): Promise<string | null> => {
    const content = await desk.content(request.work)
    if (content === null) return null
    const { work, salt } = await openWorkWith(key, request, content, record => runIdOf(readRunRecord(record)))
    const ran = await (sandbox ?? await runSandbox()).run(work, { maxFuel: request.maxFuel, signal })
    return 'failed' in ran ? null : bytesToHex(saidOf(salt, resultOfRun(ran), unitsOf(ran.output, request.maxFuel)))
  }
  const dispute = async (claim: string, recomputedOutput: string, why: string): Promise<RunOnError> => {
    let judges = true
    if (key !== null) {
      const state = await desk.state(), named = state === null ? [] : openableTo(desk, state, executor).filter(each => ask.checkers.includes(each))
      judges = named.length > 0
      if (state !== null && judges) {
        const opening = await desk.store(await makeOpening(id, key, named.map(to => ({ to, key: base64ToBytes(state.executors[to]!.key) }))))
        await desk.enter(`run.open.${id}.${ask.deadlineMs}`, 'open', { request: id, opening }, [opening])
      }
    }
    try { await desk.enter(`run.challenge.${claim}`, 'challenge', { claim, recomputedOutput }) } catch (error) {
      // Somebody else was faster, and the checkers look at it anyway
      if (!(error instanceof RunEntryRefused) || error.code !== 'challenge_exists') throw error
    }
    return over('RUN_DISPUTED', `${why}. The claim ${claim} of ${executor} is disputed now${judges ? '' : ', but no checker can read it, so nobody will settle it'}`)
  }

  for await (const _ of desk.passes(signal)) {
    let row: RequestStanding | null
    try { row = await desk.standing(id) } catch (error) { desk.report('request not read', error); continue }
    if (row === null || row.state === 'open') {
      // The log may be final up to an earlier time than now
      if (Date.now() > ask.deadlineMs + FINAL_MS) throw new RunOnError('RUN_NO_ANSWER', `the deadline passed, and the log doesn't say yet what became of the request. ${later}`)
      tell(row === null ? 'waiting until the request is final' : 'waiting for the run')
      continue
    }
    if (row.state === 'late') throw over('RUN_LATE', `${executor} didn't answer in time. Nobody else was asked`)
    if (row.state === 'refused') throw over('RUN_REFUSED', `${executor} doesn't run it: ${REFUSED[row.code ?? ''] ?? row.code}. Nobody else was asked`)
    const { claim, said } = row
    if (claim === undefined || said === undefined) throw new Error('RUN_CLAIM_UNREADABLE')
    if (row.state === 'refuted') throw over('RUN_REFUTED', `checkers found the result of ${executor} wrong`)
    if (row.state === 'withheld') throw over('RUN_WITHHELD', `${executor} claimed a result and didn't show it when asked`)
    if (row.state === 'disputed' && (await desk.challengeOf(claim))?.challenger === desk.app.id) throw over('RUN_DISPUTED', `this device disputes the claim ${claim} already`)

    try {
      const outcome = await deliveredIn(desk, id, request, key, said)
      if (outcome === null) {
        if (said.asked === 'open') {
          if (Date.now() > said.untilMs + FINAL_MS) throw new RunOnError('RUN_NO_ANSWER', `${executor} didn't show the output yet. ${later}`)
          tell('the output can\'t be had: waiting for the executor to show it')
          continue
        }
        if (said.asked === 'no' && row.state !== 'accepted') {
          await desk.enter(`run.missing.${claim}`, 'missing', { request: id })
          tell('the output can\'t be had: the executor is asked to show it')
          continue
        }
        const mine = await own()
        if (mine === null) throw over('RUN_OUTPUT_MISSING', `${executor} delivered nothing that opens as the claimed output, and this device can't run it to dispute that`)
        throw await dispute(claim, mine === said.outputRef ? bytesToHex(saidUndelivered()) : mine, `${executor} delivered nothing that opens as the claimed output`)
      }
      // Only now, so that nothing tells the executor beforehand
      coin ??= chance(ask.check)
      let checked = false
      if (coin) {
        tell('running it again here to compare')
        const mine = await own()
        if (mine === null) note('this device could not run it, so the result is unchecked')
        else if (mine !== said.outputRef) throw await dispute(claim, mine, 'this device got another result')
        else checked = true
      }
      return { request: id, executor, state: row.state, said: said.outputRef, outcome, checked }
    } catch (error) {
      if (error instanceof RunOnError || signal.aborted) throw error
      if (error instanceof RunEntryRefused && error.code !== 'asked_already' && error.code !== 'late') throw new RunOnError('RUN_NOT_DISPUTED', `the output is not as claimed, and the log doesn't take that: ${error.code}. ${later}`, { cause: error })
      // The network, or this device
      desk.report('output not read', error)
    }
  }
  throw new RunOnError('RUN_STOPPED', `it was stopped here, not at ${executor}. ${later}`)
}

const REFUSED: Readonly<Record<string, string>> = {
  unreadable: 'they can\'t open it', other_run: 'it holds another run than it says', incomplete: 'some of its content is missing',
  too_much: 'it takes more fuel, memory or output than they allow', terms: 'they don\'t agree to it', busy: 'they have too much to do',
}

const chance = (odds: number): boolean => globalThis.crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32 < odds

/** The output as it was delivered, if it is the one that was claimed and brings the content of its streams. */
async function deliveredIn(desk: BuildersDesk, id: string, request: RunRequest, key: Uint8Array | null, said: { readonly output: string, readonly outputRef: string }): Promise<RunOutcome | null> {
  const content = await desk.content(said.output)
  if (content === null) return null
  let opened
  try { opened = await openOutput(key, id, content) } catch (error) {
    if (error instanceof RunFormatError) return null
    throw error
  }
  const { output, nodes } = opened
  try {
    // All of this is in memory, so what fails is what was delivered
    const outputRoot = await outputRootOf(new ContentAddressedStore({ store: new MemoryBytesStore() }), output)
    if (bytesToHex(saidOf(runSalt(key), resultOfRun({ output, outputRoot }), unitsOf(output, request.maxFuel))) !== said.outputRef) return null
    return await printedBy({ output, nodes }) === null ? null : { output, outputRoot, nodes }
  } catch { return null }
}
