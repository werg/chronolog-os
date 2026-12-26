// SPDX-License-Identifier: MIT
// Local experiments over disposable, host-isolated interpreters. Never submit
// from this module. Only the application's signed reducer can accept a result.
import { operation } from './operation.ts'

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const projections = (['exact', 'persistent', 'structural', 'visual'] as const)

/** digests of what a state shows, from the whole state (`exact`) to its picture */
export type Observation = Readonly<{ exact: string, persistent?: string, structural?: string, visual?: string }>
export type InteractionBasis = { build: string, digest: string }
/** One input to a process, proposed from the state its `basis` digests. */
export type Interaction<C = unknown> = Readonly<{ id: string, scope: string, build: string, basis: string, intent: C, task: import('./operation.ts').Operation }>
export type InteractionInput<C = unknown> = Omit<Interaction<C>, 'task'>
export type StepSandbox<S, C> = (state: S, intent: C, options: { signal?: AbortSignal, remaining: number }) =>
   StepResult<S> | Promise<StepResult<S>>
export type StepResult<S> = { state: S, effects?: readonly unknown[], fuel: number, rest: boolean }
export function observe(input: { [K in keyof Observation]?: unknown }): Observation {
  if (!digest(input?.exact)) throw Error('interaction: missing exact digest')
  const result: { -readonly [K in keyof Observation]: Observation[K] } = { exact:input.exact }
  for (const key of projections) {
    const value = input[key]
    if (value === undefined) continue
    if (!digest(value)) throw Error('interaction: invalid projection')
    result[key] = value
  }
  return Object.freeze(result)
}

export function interaction<C>({ id, scope, build, basis, intent }: InteractionInput<C>): Interaction<C> {
  if (!digest(basis) || typeof build !== 'string' || !build || build.length > 4096)
    throw Error('interaction: invalid build or basis')
  const task = operation({ id, scope, basis:{ build, digest:basis }, intent, reads:{ state:basis }, writes:['state'] })
  return Object.freeze({ id, scope, build, basis, intent:(task.intent as C), task })
}

// step must be a sandbox that cannot issue external effects. Its state is
// the complete continuation at rest. Reads from immutable inputs must be
// pinned by the build. Observation digests are computed by the host.
export interface ReconcileInteractionsOptions<S, C> {
  initial: S
  observer: (state: S) => Observation | Promise<Observation>
  left: InteractionInput<C>
  right: InteractionInput<C>
  step: StepSandbox<S, C>
  successors?: readonly C[] // inputs to try after both orders, when only a projection matches
  signal?: AbortSignal
  maxFuel?: number
}
/** What the two orders of a pair of inputs showed. `mismatch` names the first successor that told them apart. */
export interface Reconciliation {
  leftOnly: Observation
  rightOnly: Observation
  forward: Observation
  reverse: Observation
  exact: boolean
  equal: (keyof Observation)[]
  checked: number
  mismatch: { index: number, forward: Observation, reverse: Observation } | null
  cost: number
}
export async function reconcileInteractions<S, C>({
  initial, observer, left, right, step, successors = [], signal, maxFuel = 1_000_000_000,
}: ReconcileInteractionsOptions<S, C>): Promise<Reconciliation> {
  const a = interaction(left), b = interaction(right)
  if (a.scope !== b.scope || a.build !== b.build || a.id === b.id || a.basis !== b.basis)
    throw Error('interaction: incompatible operations')
  if (!Array.isArray(successors) || successors.length > 8 || !Number.isSafeInteger(maxFuel) || maxFuel < 1)
    throw Error('interaction: invalid probe limit')
  const probes = successors.map((intent, i) => interaction({...a, id:'probe.' + i, intent}).intent)
  const base = structuredClone(initial)
  signal?.throwIfAborted()
  const read = async (state: S) => observe(await observer(structuredClone(state)))
  if ((await read(base)).exact !== a.basis) throw Error('interaction: incompatible predecessor')
  let cost = 0
  async function advance(state: S, intent: C) {
    signal?.throwIfAborted()
    const out = await step(state, intent, { signal, remaining:maxFuel - cost })
    signal?.throwIfAborted()
    if (!Array.isArray(out?.effects) || out.effects.length) throw Error('interaction: impure step')
    if (out.rest !== true) throw Error('interaction: no resting point')
    if (!Number.isSafeInteger(out.fuel) || out.fuel < 1 || out.fuel > maxFuel - cost)
      throw Error('interaction: invalid or exhausted fuel')
    cost += out.fuel
    return structuredClone(out.state)
  }
  const first = await advance(structuredClone(base), a.intent)
  const second = await advance(structuredClone(base), b.intent)
  const leftOnly = await read(first), rightOnly = await read(second)
  let x = await advance(first, b.intent), y = await advance(second, a.intent)
  const forward = await read(x), reverse = await read(y)
  const equal = projections.filter(key => forward[key] && forward[key] === reverse[key])
  const exact = forward.exact === reverse.exact
  let checked = 0
  let mismatch: Reconciliation['mismatch'] = null
  // Follow the same prefix on each branch. An exact match does not require
  // future sampling. A projection match never upgrades to exact.
  if (!exact && equal.length) {
    for (const command of probes) {
      x = await advance(x, command)
      y = await advance(y, command)
      const l = await read(x), r = await read(y)
      if (equal.some(key => !l[key] || l[key] !== r[key])) {
        mismatch = { index:checked, forward:l, reverse:r }
        break
      }
      checked++
    }
  }
  signal?.throwIfAborted()
  return { leftOnly, rightOnly, forward, reverse, exact, equal, checked, mismatch, cost }
}

// Move one proposal across a contiguous history, proving each adjacent swap.
// load reads immutable checkpoints. Never let a later reset conceal a conflict.
/** an accepted input and the digest of the state it left */
export type HistoryEntry<C> = { operation: InteractionInput<C>, digest: string }
export interface ReconcileHistoryOptions<S, C, E extends HistoryEntry<C>> {
  proposal: InteractionInput<C>
  history: readonly E[]
  load: (entry: E) => S | Promise<S> // the state the entry's input was applied to
  observer: (state: S) => Observation | Promise<Observation>
  step: StepSandbox<S, C>
  probes?: (left: C, proposal: C) => readonly C[]
  signal?: AbortSignal
  maxFuel?: number
}
/** `witness`: the successors that told the orders apart */
export type HistorySwap = Reconciliation & { witness: readonly unknown[] }
export async function reconcileHistory<S, C, E extends HistoryEntry<C>>({
  proposal, history, load, observer, step, probes = () => [], signal, maxFuel = 1_000_000_000,
}: ReconcileHistoryOptions<S, C, E>): Promise<HistorySwap & { swaps: HistorySwap[] }> {
  if (!Array.isArray(history) || !history.length) throw Error('interaction: empty history')
  let basis = proposal.basis, cost = 0
  let prior: string | undefined
  const swaps: HistorySwap[] = []
  for (const entry of history) {
    signal?.throwIfAborted()
    const { operation:left, digest:expected } = entry
    const successors = probes(left.intent, proposal.intent)
    const result = await reconcileInteractions({
      initial:await load(entry), observer, step, signal, successors, maxFuel:maxFuel - cost,
      left, right:{ ...proposal, basis },
    })
    if (result.leftOnly.exact !== expected || (prior && result.rightOnly.exact !== prior))
      throw Error('interaction: checkpoint did not reproduce')
    cost += result.cost
    swaps.push({ ...result, witness:result.mismatch ? successors.slice(0, result.mismatch.index + 1) : [] })
    if (!result.exact) break
    prior = result.forward.exact
    basis = expected
  }
  return { ...(swaps.at(-1) as HistorySwap), cost, swaps } // the history is not empty
}

// A runtime must supply disposable instances with no external dispatch.
// Equality is scoped to the adapter's named observation. Even a matching
// projection after every probe cannot authorize a signed state transition.
export type ReplayBoundary = { rest: boolean, effects: readonly unknown[], cost: number }
export type Awaitable<T> = T | Promise<T>
/** One disposable instance of a program: it answers a boundary after each command and never dispatches an effect. */
export interface ReplayInstance<S, C> {
  restore: (state: S) => Awaitable<ReplayBoundary>
  apply: (command: C, options: { signal?: AbortSignal, remaining: number }) => Awaitable<ReplayBoundary>
  observe: () => Awaitable<string> // a digest
  checkpoint: () => Awaitable<S>
  close: () => unknown
}
export type ReplayCheckpoint<S> = { build: string, state: S }
export interface ReplayableProcessOptions<S, C> {
  build: string
  surface: string // what `observe` digests
  open: (options: { signal?: AbortSignal }) => Awaitable<ReplayInstance<S, C>>
  discover?: (checkpoint: ReplayCheckpoint<S>, actions: C[]) => Awaitable<readonly C[]> // follow-up inputs that may tell two orders apart
  maxCost?: number
}
export interface ExperimentOptions<S, C> {
  checkpoint: ReplayCheckpoint<S>
  actions: readonly C[]
  expected?: readonly string[] // recorded observations, from the restored state on
  swap?: boolean // also run the two actions in the other order
  signal?: AbortSignal
  capture?: boolean // return the state it ended in
}
/** the observation at each boundary */
export type ReplayTrace<S> = { trace: string[], state: S | undefined }
export interface ReplayReport<S, C> {
  build: string
  surface: string
  forward: ReplayTrace<S>
  reverse: ReplayTrace<S> | null
  cost: number
  checked: number
  probes: readonly C[]
  outcome: 'replayed' | 'matched' | 'different'
  divergence: number | null // how many probes until the orders differed
}
export type ReplayableProcess<S, C> = Readonly<{ build: string, surface: string, experiment(options: ExperimentOptions<S, C>): Promise<ReplayReport<S, C>> }>
export function replayableProcess<S, C>({ build, surface, open, discover = () => [], maxCost = 1_000_000_000 }: ReplayableProcessOptions<S, C>): ReplayableProcess<S, C> {
  if (!build || !surface || typeof open !== 'function' || typeof discover !== 'function' ||
      !Number.isSafeInteger(maxCost) || maxCost < 1) throw Error('replay: invalid process')
  async function experiment({ checkpoint, actions, expected = [], swap = false, signal, capture = false }: ExperimentOptions<S, C>): Promise<ReplayReport<S, C>> {
    if (checkpoint?.build !== build || !Array.isArray(actions) || !actions.length || actions.length > 64 ||
        (swap && actions.length !== 2) || !Array.isArray(expected) || expected.length > actions.length + 1)
      throw Error('replay: incompatible checkpoint or actions')
    const inputs = (structuredClone(actions) as C[])
    const probes = swap ? structuredClone(await discover(structuredClone(checkpoint),structuredClone(inputs))) : []
    if (!Array.isArray(probes) || probes.length > 8) throw Error('replay: invalid probe limit')
    let cost = 0
    async function run(sequence: readonly C[], original: boolean): Promise<ReplayTrace<S>> {
      signal?.throwIfAborted()
      const instance = await open({ signal })
      try {
        signal?.throwIfAborted()
        const trace: string[] = []
        const record = async (result: ReplayBoundary) => {
          signal?.throwIfAborted()
          if (result?.rest !== true || !Array.isArray(result.effects) || result.effects.length !== 0)
            throw Error('replay: unsafe boundary')
          if (!Number.isSafeInteger(result.cost) || result.cost < 0 || result.cost > maxCost - cost)
            throw Error('replay: budget exceeded')
          cost += result.cost
          const value = await instance.observe()
          if (!digest(value)) throw Error('replay: invalid observation')
          const wanted = original ? expected[trace.length] : expected[0]
          if ((original || !trace.length) && wanted !== undefined && wanted !== value)
            throw Error('replay: recorded observation changed')
          trace.push(value)
        }
        await record(await instance.restore(structuredClone(checkpoint.state)))
        for (const command of [...sequence,...probes]) {
          signal?.throwIfAborted()
          await record(await instance.apply(structuredClone(command), { signal, remaining:maxCost-cost }))
        }
        const state = capture && !probes.length ? structuredClone(await instance.checkpoint()) : undefined
        return { trace, state }
      } finally { await instance.close() }
    }
    const forward = await run(inputs,true)
    const reverse = swap ? await run(inputs.slice().reverse(),false) : null
    signal?.throwIfAborted()
    if (reverse && forward.trace[0] !== reverse.trace[0]) throw Error('replay: inconsistent restoration')
    const mismatch = reverse ? forward.trace.findIndex((v,i)=>i>=inputs.length && v!==reverse.trace[i]) : -1
    return { build, surface, forward, reverse, cost, checked:probes.length, probes,
      outcome:!swap ? 'replayed' : mismatch < 0 ? 'matched' : 'different',
      divergence:mismatch < 0 ? null : mismatch-inputs.length }
  }
  return Object.freeze({ build, surface, experiment })
}

// Commutation profiles. A converter samples a package once and ships the
// result with it, keyed by the build it measured. At runtime a profile is a
// hint for the proposing browser only. It can let Desktop skip its own local
// order experiment, or hold an input for review without running one. It never
// replaces a check that the reducer or admission performs: the reducer still
// re-executes the accepted step and the ordinary admission rules decide.
export const commutationFormat = 'chronolog/commutation/v1'
export type JsonValue = import('./shapes.ts').JsonValue
/** a null in `when` is an argument */
export type ActionClass = { name: string, when: readonly JsonValue[], args?: readonly string[] }
/** one argument of a class, or a tuple of them */
export type ArgPick = number | number[]
export type Atom = ['is', 0 | 1, ArgPick, JsonValue | JsonValue[]] | ['same' | 'differ' | 'disjoint', ArgPick, ArgPick]
export type ActionArgs = JsonValue[]
export interface CommutationProfile {
  format: string
  build: string
  surface: string
  classes: ActionClass[]
  seeds: number[]
  walk: number
  samples: number
  minSamples: number
  cost: number
  pairs: CommutationVerdict[]
}
export interface CommutationDecision {
  decision: 'skip' | 'review' | 'experiment'
  reason: string
  pair?: [string, string] // the names of the two classes
  counterexample?: CommutationCounterexample | null
}
const text = (value: unknown) => JSON.stringify(value)

function validClasses(classes: unknown): classes is ActionClass[] {
  return Array.isArray(classes) && classes.length > 0 && classes.length <= 64 &&
    classes.every(c => typeof c?.name === 'string' && c.name && c.name.length <= 48 &&
      Array.isArray(c.when) && c.when.length > 0 && c.when.length <= 16 &&
      (c.args === undefined || (Array.isArray(c.args) && c.args.every((n: unknown) => typeof n === 'string' && n.length <= 24))))
}

// A class fixes some positions of an array command. Each null position is an
// argument, in order. The first matching class wins.
export function classifyAction(classes: readonly ActionClass[], command: unknown): { index: number, args: ActionArgs } | null {
  if (!Array.isArray(command)) return null
  for (const [index, { when }] of classes.entries()) {
    if (when.length === command.length && when.every((v, i) => v === null || text(v) === text(command[i])))
      return { index, args:when.flatMap((v, i) => v === null ? [command[i]] : []) }
  }
  return null
}

// Atoms compare the arguments of a pair's two classes, lower class index
// first. An index names one argument or a tuple. An unknown atom never holds.
const pick = (args: ActionArgs, i: ArgPick): JsonValue | JsonValue[] | undefined => Array.isArray(i)
  ? (i.every(k => Number.isInteger(k) && k >= 0 && k < args.length) ? i.map(k => args[k] as JsonValue) : undefined)
  : args[i]
function atomHolds(atom: Atom, a: ActionArgs, b: ActionArgs) {
  if (!Array.isArray(atom)) return false
  const [kind, p, q, value] = atom
  if (kind === 'is') {
    const x = (p === 0 || p === 1) ? pick(p ? b : a, q) : undefined
    return x !== undefined && text(x) === text(value)
  }
  const x = pick(a, p), y = pick(b, q)
  if (x === undefined || y === undefined) return false
  if (kind === 'same') return text(x) === text(y)
  if (kind === 'differ') return text(x) !== text(y)
  if (kind === 'disjoint')
    return Array.isArray(x) && Array.isArray(y) && !x.some(v => y.some(w => text(v) === text(w)))
  return false
}
const holds = (when: readonly Atom[] | undefined, a: ActionArgs, b: ActionArgs) => Array.isArray(when) && when.length > 0 && when.every(atom => atomHolds(atom, a, b))
// Commutation is symmetric, so a same-class pair may match in either order.
const rowHolds = (when: readonly Atom[] | undefined, same: boolean, a: ActionArgs, b: ActionArgs) => holds(when, a, b) || (same && holds(when, b, a))

// What the proposing browser does with a stale input, given the profile
// shipped for this build. 'skip' proposes the rebase without running both
// orders locally. 'review' holds the input for review or a fork. 'experiment'
// runs the live experiment as without a profile. None of these admits a step.
export function commutationDecision(profile: CommutationProfile | null | undefined, build: string, first: unknown, second: unknown): CommutationDecision {
  // Exchanging two identical inputs yields the identical sequence.
  if (text(first) === text(second)) return { decision:'skip', reason:'identical' }
  if (profile?.format !== commutationFormat || profile.build !== build ||
      !validClasses(profile.classes) || !Array.isArray(profile.pairs))
    return { decision:'experiment', reason:'no profile for this build' }
  const x = classifyAction(profile.classes, first), y = classifyAction(profile.classes, second)
  if (!x || !y) return { decision:'experiment', reason:'unclassified input' }
  const [lo, hi] = x.index <= y.index ? [x, y] : [y, x]
  const row = profile.pairs.find(r => r?.a === lo.index && r.b === hi.index)
  const loClass = profile.classes[lo.index]
  const hiClass = profile.classes[hi.index]
  if (!loClass || !hiClass) return { decision:'experiment', reason:'unclassified input' }
  const pair: [string, string] = [loClass.name, hiClass.name]
  if (row?.outcome === 'never') return { decision:'review', reason:'never', pair, counterexample:row.counterexample ?? null }
  if (row?.outcome === 'always') return { decision:'skip', reason:'always', pair }
  if (row?.outcome === 'conditional' && rowHolds(row.when, lo.index === hi.index, lo.args, hi.args))
    return { decision:'skip', reason:'condition', pair }
  return { decision:'experiment', reason:row?.outcome === 'conditional' ? 'condition unmet' : 'unknown', pair }
}

// A stale input crosses every intervening input. One pair that never
// commutes holds it for review. Skip only when every pair may be skipped.
export function rebasePlan(profile: CommutationProfile | null | undefined, build: string, intervening: readonly unknown[], proposal: unknown): CommutationDecision & { index?: number, total?: number } {
  if (!Array.isArray(intervening) || !intervening.length)
    return { decision:'experiment', reason:'no intervening inputs' }
  let plan: CommutationDecision & { index?: number, total?: number } = { decision:'skip', reason:'identical', total:intervening.length }
  for (const [index, command] of intervening.entries()) {
    const step = commutationDecision(profile, build, command, proposal)
    if (step.decision === 'review') return { ...step, index, total:intervening.length }
    if (step.decision === 'experiment' && plan.decision === 'skip') plan = { ...step, index, total:intervening.length }
    if (step.decision === 'skip' && step.reason !== 'identical' && plan.decision === 'skip') plan.reason = 'profile'
  }
  return plan
}

/** an integer below `n` */
export type Draw = (n: number) => number
// xorshift32. The same seed draws the same commands on every machine.
function draw(seed: number): Draw {
  let s = (seed >>> 0) || 0x9e3779b9
  return n => {
    s ^= s << 13; s >>>= 0
    s ^= s >>> 17
    s ^= s << 5; s >>>= 0
    return s % n
  }
}

// Shortest follow-up first, then the lexically first sequence.
export interface CommutationCounterexample {
  seed: number
  pair: [unknown, unknown]
  follow: readonly unknown[] // the inputs after the pair that told its orders apart
  refused?: boolean // one order refused the other input
}
function shorter(prev: CommutationCounterexample | null, next: CommutationCounterexample) {
  if (!prev) return next
  if (prev.follow.length !== next.follow.length) return prev.follow.length < next.follow.length ? prev : next
  return text([next.pair, next.follow]) < text([prev.pair, prev.follow]) ? next : prev
}

// Candidate conditions come from argument positions and from values seen in
// commuting samples. Keep a conjunction of at most two atoms that holds for
// no differing sample and for at least minSamples commuting ones.
/** The samples of one pair of classes. */
export interface PairSamples {
  a: number
  b: number
  same: [ActionArgs, ActionArgs][]
  differ: [ActionArgs, ActionArgs][]
  identical: number
  skipped: number
  counterexample: CommutationCounterexample | null
}
function learnCondition(row: PairSamples, classes: readonly ActionClass[], minSamples: number): Atom[] | null {
  const clsA = classes[row.a]
  const clsB = classes[row.b]
  if (!clsA || !clsB) return null
  const na = clsA.when.filter(v => v === null).length
  const nb = clsB.when.filter(v => v === null).length
  const same = row.a === row.b
  const atoms: Map<string, Atom> = new Map()
  const add = (atom: Atom) => atoms.size < 64 && atoms.set(text(atom), atom)
  const spots = (n: number): ArgPick[] => [...Array.from({ length:n }, (_, i) => i), ...(n > 1 ? [Array.from({ length:n }, (_, i) => i)] : [])]
  const all = [...row.same, ...row.differ]
  for (const i of spots(na)) for (const j of spots(nb)) {
    if (Array.isArray(i) !== Array.isArray(j) || (Array.isArray(i) && Array.isArray(j) && i.length !== j.length)) continue
    add(['same', i, j])
    add(['differ', i, j])
    if (all.every(([x, y]) => Array.isArray(pick(x, i)) && Array.isArray(pick(y, j)))) add(['disjoint', i, j])
  }
  for (const [x, y] of row.same) {
    // A sample's arguments fill every spot of its class
    for (const i of spots(na)) add(['is', 0, i, (pick(x, i) as JsonValue)])
    for (const j of spots(nb)) add(['is', 1, j, (pick(y, j) as JsonValue)])
  }
  const list = [...atoms.values()]
  let best: null | { when: Atom[], cover: number } = null
  const consider = (when: Atom[]) => {
    if (row.differ.some(([x, y]) => rowHolds(when, same, x, y))) return
    const cover = row.same.filter(([x, y]) => rowHolds(when, same, x, y)).length
    if (cover < minSamples) return
    if (!best || cover > best.cover || (cover === best.cover && (when.length < best.when.length ||
        (when.length === best.when.length && text(when) < text(best.when))))) best = { when, cover }
  }
  for (const [i, atom] of list.entries()) {
    consider([atom])
    for (const other of list.slice(i + 1)) consider([atom, other])
  }
  return (best as null | { when: Atom[], cover: number })?.when ?? null // `consider` assigns it
}

/**
 * One class pair's verdict, as `profileCommutation` reports it: `when` is the learned condition of a
 * 'conditional' pair, `counterexample` the shortest distinguishing follow-up (when one was seen).
 */
export interface CommutationVerdict {
  a: number
  b: number
  samples: { same: number, different: number, identical: number, skipped: number }
  outcome: string // `always`, `never`, `conditional` or `unknown`
  when?: Atom[]
  counterexample?: CommutationCounterexample
}
function verdict(row: PairSamples, classes: readonly ActionClass[], minSamples: number): CommutationVerdict {
  const samples = { same:row.same.length, different:row.differ.length, identical:row.identical, skipped:row.skipped }
  const base = { a:row.a, b:row.b, samples }
  const evidence = samples.same + samples.different
  const constant = !(classes[row.a]?.when.includes(null) ?? false)
  // Repeating an input with no arguments is the only possible same-class pair.
  if (!evidence) return { ...base, outcome:row.a === row.b && constant && row.identical ? 'always' : 'unknown' }
  const counterexample = row.counterexample ? { counterexample:row.counterexample } : {}
  if (evidence < minSamples) return { ...base, outcome:'unknown', ...counterexample }
  if (!samples.different) return { ...base, outcome:'always' }
  if (!samples.same) return { ...base, outcome:'never', ...counterexample }
  const when = learnCondition(row, classes, minSamples)
  return { ...base, outcome:when ? 'conditional' : 'unknown', ...(when && { when }), ...counterexample }
}

// Fuzz a replayableProcess offline. Each seed walks to its own checkpoint,
// then every unordered class pair runs in both orders from fresh copies, with
// the driver's follow-up probes and isolation checks. generate(index, draw, t)
// returns a command of class index. A refused command is an application
// error. A driver error ('replay: ...') or cancellation stops the profile.
export interface ProfileCommutationOptions<S, C> {
  process: ReplayableProcess<S, C>
  build: string // a digest
  classes: readonly ActionClass[]
  generate: (index: number, draw: Draw, t: number) => C
  start: ReplayCheckpoint<S>
  seeds?: readonly number[]
  walk?: number
  samples?: number
  minSamples?: number
  signal?: AbortSignal
}
export async function profileCommutation<S, C>({
  process, build, classes, generate, start, seeds = [1, 2, 3], walk = 4, samples = 8, minSamples = 3, signal,
}: ProfileCommutationOptions<S, C>): Promise<CommutationProfile> {
  if (typeof process?.experiment !== 'function' || !digest(build) || !validClasses(classes) ||
      typeof generate !== 'function' || start?.build !== process.build ||
      !Array.isArray(seeds) || !seeds.length || seeds.length > 16 || !seeds.every(Number.isSafeInteger) ||
      ![walk, samples, minSamples].every(n => Number.isInteger(n) && n >= 0 && n <= 64) || minSamples < 1)
    throw Error('profile: invalid input')
  const fatal = (e: unknown) => {
    const error = (e as Error | undefined)
    return error?.name === 'AbortError' || /^replay:/.test(error?.message ?? '')
  }
  let cost = 0
  const run = async (options: ExperimentOptions<S, C>) => {
    const result = await process.experiment({ ...options, signal })
    cost += result.cost
    return result
  }
  const valid = async (checkpoint: ReplayCheckpoint<S>, command: C) => {
    try { await run({ checkpoint, actions:[command] }); return true }
    catch (e) { if (fatal(e)) throw e; return false }
  }
  const command = (index: number, rand: Draw, t: number) => {
    const value = generate(index, rand, t)
    if (classifyAction(classes, value)?.index !== index) throw Error('profile: generator left its class')
    return value
  }
  // command() returns only values of the class it was asked for
  const argsOf = (value: C) => (classifyAction(classes, value) as { args: ActionArgs }).args
  const rows: Map<number, PairSamples> = new Map()
  for (let a = 0; a < classes.length; a++) for (let b = a; b < classes.length; b++)
    rows.set(a * 64 + b, { a, b, same:[], differ:[], identical:0, skipped:0, counterexample:null })
  for (const seed of seeds) {
    const rand = draw(seed)
    let checkpoint = start
    for (let k = 0; k < walk; k++) {
      try {
        const { forward } = await run({ checkpoint, actions:[command(rand(classes.length), rand, k)], capture:true })
        checkpoint = { build:process.build, state:(forward.state as S) } // `capture` returns it
      } catch (e) { if (fatal(e)) throw e }
    }
    for (const row of rows.values()) {
      for (let t = 0; t < samples; t++) {
        const x = command(row.a, rand, t), y = command(row.b, rand, t)
        if (text(x) === text(y)) { row.identical++; continue }
        const args: [ActionArgs, ActionArgs] = [argsOf(x), argsOf(y)]
        let report
        try { report = await run({ checkpoint, actions:[x, y], swap:true }) }
        catch (e) {
          if (fatal(e)) throw e
          if (!await valid(checkpoint, x) || !await valid(checkpoint, y)) { row.skipped++; continue }
          // Each input runs alone, so one order refused the other input.
          row.differ.push(args)
          row.counterexample = shorter(row.counterexample, { seed, pair:[x, y], follow:[], refused:true })
          continue
        }
        if (report.outcome === 'matched') { row.same.push(args); continue }
        row.differ.push(args)
        row.counterexample = shorter(row.counterexample,
          { seed, pair:[x, y], follow:report.probes.slice(0, report.divergence ?? undefined) })
      }
    }
  }
  return {
    format:commutationFormat, build, surface:process.surface, classes:structuredClone(classes),
    seeds:[...seeds], walk, samples, minSamples, cost,
    pairs:[...rows.values()].map(row => verdict(row, classes, minSamples)),
  }
}

const label = (cls: ActionClass, i: ArgPick) => Array.isArray(i) ? i.map(k => cls.args?.[k] ?? '#' + k).join(',') : cls.args?.[i] ?? '#' + i
export function describeCondition(when: readonly Atom[], a: ActionClass, b: ActionClass) {
  return when.map(([kind, p, q, value]) => kind === 'is'
    ? `${(p ? b : a).name} ${label(p ? b : a, q)} = ${Array.isArray(value) ? value.join(',') : typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`
    : `${kind === 'same' ? 'same' : kind === 'differ' ? 'different' : 'disjoint'} ${label(a, p)}`).join(' and ')
}

// "What this app can do here", derived from the package's capabilities and
// its profile for this build. A profile for another build contributes nothing.
export interface ReportCardOptions {
  build: string
  profile?: CommutationProfile | null
  rewind?: boolean
  fork?: boolean
  merge?: boolean
  verify?: boolean
}
export function reportCard({ build, profile, rewind = false, fork = false, merge = false, verify = false }: ReportCardOptions) {
  const usable = profile?.format === commutationFormat && profile.build === build &&
    validClasses(profile.classes) && Array.isArray(profile.pairs) ? profile : null
  const commute: string[] = []
  const depends: string[] = []
  const order: string[] = []
  const unknown: string[] = []
  let merges = merge
  for (const row of usable?.pairs ?? []) {
    const a = usable?.classes[row?.a], b = usable?.classes[row?.b]
    if (!a || !b) continue
    const pair = a.name + ' + ' + b.name
    // Two different inputs that commute can both be kept, in either order.
    if (row.outcome === 'always' || row.outcome === 'conditional') merges ||= row.a !== row.b || row.samples?.same > 0
    if (row.outcome === 'always') commute.push(pair)
    else if (row.outcome === 'never') order.push(pair)
    else if (row.outcome === 'conditional' && Array.isArray(row.when))
      depends.push(pair + ' when ' + describeCondition(row.when, a, b))
    else unknown.push(pair)
  }
  const commutation = !usable ? 'No profile for this build. Desktop compares orders live.' : [
    commute.length && 'Commute: ' + commute.join(', '),
    depends.length && 'Depends: ' + depends.join(', '),
    order.length && 'Order matters: ' + order.join(', '),
    unknown.length && 'Untested: ' + unknown.join(', '),
  ].filter(Boolean).join('. ') + '.'
  return {
    rows:[['Rewind', rewind], ['Fork', fork], ['Merge disjoint edits', !!merges], ['Verified replay', verify]],
    commutation,
  }
}
