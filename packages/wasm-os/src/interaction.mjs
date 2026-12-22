// SPDX-License-Identifier: MIT
// Local experiments over disposable, host-isolated interpreters. Never submit
// from this module. Only the application's signed reducer can accept a result.
import { operation } from './operation.mjs'

/** @param {unknown} value @returns {value is string} */
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const projections = /** @type {const} */ (['exact', 'persistent', 'structural', 'visual'])

/** @typedef {Readonly<{ exact: string, persistent?: string, structural?: string, visual?: string }>} Observation digests of what a state shows, from the whole state (`exact`) to its picture */
/** @typedef {{ build: string, digest: string }} InteractionBasis */
/**
 * One input to a process, proposed from the state its `basis` digests.
 * @template [C=unknown]
 * @typedef {Readonly<{ id: string, scope: string, build: string, basis: string, intent: C, task: import('./operation.mjs').Operation }>} Interaction
 */
/**
 * @template [C=unknown]
 * @typedef {Omit<Interaction<C>, 'task'>} InteractionInput
 */
/**
 * @template S, C
 * @typedef {(state: S, intent: C, options: { signal?: AbortSignal, remaining: number }) =>
 *   StepResult<S> | Promise<StepResult<S>>} StepSandbox
 */
/**
 * @template S
 * @typedef {{ state: S, effects?: readonly unknown[], fuel: number, rest: boolean }} StepResult
 */
/** @param {{ [K in keyof Observation]?: unknown }} input @returns {Observation} */
export function observe(input) {
  if (!digest(input?.exact)) throw Error('interaction: missing exact digest')
  /** @type {{ -readonly [K in keyof Observation]: Observation[K] }} */
  const result = { exact:input.exact }
  for (const key of projections) {
    const value = input[key]
    if (value === undefined) continue
    if (!digest(value)) throw Error('interaction: invalid projection')
    result[key] = value
  }
  return Object.freeze(result)
}

/**
 * @template C
 * @param {InteractionInput<C>} input
 * @returns {Interaction<C>}
 */
export function interaction({ id, scope, build, basis, intent }) {
  if (!digest(basis) || typeof build !== 'string' || !build || build.length > 4096)
    throw Error('interaction: invalid build or basis')
  const task = operation({ id, scope, basis:{ build, digest:basis }, intent, reads:{ state:basis }, writes:['state'] })
  return Object.freeze({ id, scope, build, basis, intent:/** @type {C} */ (task.intent), task })
}

// step must be a sandbox that cannot issue external effects. Its state is
// the complete continuation at rest. Reads from immutable inputs must be
// pinned by the build. Observation digests are computed by the host.
/**
 * @template S, C
 * @typedef {object} ReconcileInteractionsOptions
 * @property {S} initial
 * @property {(state: S) => Observation | Promise<Observation>} observer
 * @property {InteractionInput<C>} left
 * @property {InteractionInput<C>} right
 * @property {StepSandbox<S, C>} step
 * @property {readonly C[]} [successors] inputs to try after both orders, when only a projection matches
 * @property {AbortSignal} [signal]
 * @property {number} [maxFuel]
 */
/**
 * What the two orders of a pair of inputs showed. `mismatch` names the first successor that told them apart.
 * @typedef {object} Reconciliation
 * @property {Observation} leftOnly
 * @property {Observation} rightOnly
 * @property {Observation} forward
 * @property {Observation} reverse
 * @property {boolean} exact
 * @property {(keyof Observation)[]} equal
 * @property {number} checked
 * @property {{ index: number, forward: Observation, reverse: Observation } | null} mismatch
 * @property {number} cost
 */
/**
 * @template S, C
 * @param {ReconcileInteractionsOptions<S, C>} options
 * @returns {Promise<Reconciliation>}
 */
export async function reconcileInteractions({
  initial, observer, left, right, step, successors = [], signal, maxFuel = 1_000_000_000,
}) {
  const a = interaction(left), b = interaction(right)
  if (a.scope !== b.scope || a.build !== b.build || a.id === b.id || a.basis !== b.basis)
    throw Error('interaction: incompatible operations')
  if (!Array.isArray(successors) || successors.length > 8 || !Number.isSafeInteger(maxFuel) || maxFuel < 1)
    throw Error('interaction: invalid probe limit')
  const probes = successors.map((intent, i) => interaction({...a, id:'probe.' + i, intent}).intent)
  const base = structuredClone(initial)
  signal?.throwIfAborted()
  const read = async (/** @type {S} */ state) => observe(await observer(structuredClone(state)))
  if ((await read(base)).exact !== a.basis) throw Error('interaction: incompatible predecessor')
  let cost = 0
  /** @param {S} state @param {C} intent */
  async function advance(state, intent) {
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
  /** @type {Reconciliation['mismatch']} */
  let mismatch = null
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
/**
 * @template C
 * @typedef {{ operation: InteractionInput<C>, digest: string }} HistoryEntry an accepted input and the digest of the state it left
 */
/**
 * @template S, C
 * @template {HistoryEntry<C>} E
 * @typedef {object} ReconcileHistoryOptions
 * @property {InteractionInput<C>} proposal
 * @property {readonly E[]} history
 * @property {(entry: E) => S | Promise<S>} load the state the entry's input was applied to
 * @property {(state: S) => Observation | Promise<Observation>} observer
 * @property {StepSandbox<S, C>} step
 * @property {(left: C, proposal: C) => readonly C[]} [probes]
 * @property {AbortSignal} [signal]
 * @property {number} [maxFuel]
 */
/** @typedef {Reconciliation & { witness: readonly unknown[] }} HistorySwap `witness`: the successors that told the orders apart */
/**
 * @template S, C
 * @template {HistoryEntry<C>} E
 * @param {ReconcileHistoryOptions<S, C, E>} options
 * @returns {Promise<HistorySwap & { swaps: HistorySwap[] }>}
 */
export async function reconcileHistory({
  proposal, history, load, observer, step, probes = () => [], signal, maxFuel = 1_000_000_000,
}) {
  if (!Array.isArray(history) || !history.length) throw Error('interaction: empty history')
  let basis = proposal.basis, cost = 0
  /** @type {string | undefined} */
  let prior
  /** @type {HistorySwap[]} */
  const swaps = []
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
  return { .../** @type {HistorySwap} */ (swaps.at(-1)), cost, swaps } // the history is not empty
}

// A runtime must supply disposable instances with no external dispatch.
// Equality is scoped to the adapter's named observation. Even a matching
// projection after every probe cannot authorize a signed state transition.
/** @typedef {{ rest: boolean, effects: readonly unknown[], cost: number }} ReplayBoundary */
/**
 * @template T
 * @typedef {T | Promise<T>} Awaitable
 */
/**
 * One disposable instance of a program: it answers a boundary after each command and never dispatches an effect.
 * @template S, C
 * @typedef {object} ReplayInstance
 * @property {(state: S) => Awaitable<ReplayBoundary>} restore
 * @property {(command: C, options: { signal?: AbortSignal, remaining: number }) => Awaitable<ReplayBoundary>} apply
 * @property {() => Awaitable<string>} observe a digest
 * @property {() => Awaitable<S>} checkpoint
 * @property {() => unknown} close
 */
/**
 * @template S
 * @typedef {{ build: string, state: S }} ReplayCheckpoint
 */
/**
 * @template S, C
 * @typedef {object} ReplayableProcessOptions
 * @property {string} build
 * @property {string} surface what `observe` digests
 * @property {(options: { signal?: AbortSignal }) => Awaitable<ReplayInstance<S, C>>} open
 * @property {(checkpoint: ReplayCheckpoint<S>, actions: C[]) => Awaitable<readonly C[]>} [discover] follow-up inputs that may tell two orders apart
 * @property {number} [maxCost]
 */
/**
 * @template S, C
 * @typedef {object} ExperimentOptions
 * @property {ReplayCheckpoint<S>} checkpoint
 * @property {readonly C[]} actions
 * @property {readonly string[]} [expected] recorded observations, from the restored state on
 * @property {boolean} [swap] also run the two actions in the other order
 * @property {AbortSignal} [signal]
 * @property {boolean} [capture] return the state it ended in
 */
/**
 * @template S
 * @typedef {{ trace: string[], state: S | undefined }} ReplayTrace the observation at each boundary
 */
/**
 * @template S, C
 * @typedef {object} ReplayReport
 * @property {string} build
 * @property {string} surface
 * @property {ReplayTrace<S>} forward
 * @property {ReplayTrace<S> | null} reverse
 * @property {number} cost
 * @property {number} checked
 * @property {readonly C[]} probes
 * @property {'replayed' | 'matched' | 'different'} outcome
 * @property {number | null} divergence how many probes until the orders differed
 */
/**
 * @template S, C
 * @typedef {Readonly<{ build: string, surface: string, experiment(options: ExperimentOptions<S, C>): Promise<ReplayReport<S, C>> }>} ReplayableProcess
 */
/**
 * @template S, C
 * @param {ReplayableProcessOptions<S, C>} options
 * @returns {ReplayableProcess<S, C>}
 */
export function replayableProcess({ build, surface, open, discover = () => [], maxCost = 1_000_000_000 }) {
  if (!build || !surface || typeof open !== 'function' || typeof discover !== 'function' ||
      !Number.isSafeInteger(maxCost) || maxCost < 1) throw Error('replay: invalid process')
  /** @param {ExperimentOptions<S, C>} options @returns {Promise<ReplayReport<S, C>>} */
  async function experiment({ checkpoint, actions, expected = [], swap = false, signal, capture = false }) {
    if (checkpoint?.build !== build || !Array.isArray(actions) || !actions.length || actions.length > 64 ||
        (swap && actions.length !== 2) || !Array.isArray(expected) || expected.length > actions.length + 1)
      throw Error('replay: incompatible checkpoint or actions')
    const inputs = /** @type {C[]} */ (structuredClone(actions))
    const probes = swap ? structuredClone(await discover(structuredClone(checkpoint),structuredClone(inputs))) : []
    if (!Array.isArray(probes) || probes.length > 8) throw Error('replay: invalid probe limit')
    let cost = 0
    /** @param {readonly C[]} sequence @param {boolean} original @returns {Promise<ReplayTrace<S>>} */
    async function run(sequence, original) {
      signal?.throwIfAborted()
      const instance = await open({ signal })
      try {
        signal?.throwIfAborted()
        /** @type {string[]} */
        const trace = []
        const record = async (/** @type {ReplayBoundary} */ result) => {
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
/** @typedef {import('./shapes.mjs').JsonValue} JsonValue */
/** @typedef {{ name: string, when: readonly JsonValue[], args?: readonly string[] }} ActionClass a null in `when` is an argument */
/** @typedef {number | number[]} ArgPick one argument of a class, or a tuple of them */
/** @typedef {['is', 0 | 1, ArgPick, JsonValue | JsonValue[]] | ['same' | 'differ' | 'disjoint', ArgPick, ArgPick]} Atom */
/** @typedef {JsonValue[]} ActionArgs */
/**
 * @typedef {object} CommutationProfile
 * @property {string} format
 * @property {string} build
 * @property {string} surface
 * @property {ActionClass[]} classes
 * @property {number[]} seeds
 * @property {number} walk
 * @property {number} samples
 * @property {number} minSamples
 * @property {number} cost
 * @property {CommutationVerdict[]} pairs
 */
/**
 * @typedef {object} CommutationDecision
 * @property {'skip' | 'review' | 'experiment'} decision
 * @property {string} reason
 * @property {[string, string]} [pair] the names of the two classes
 * @property {CommutationCounterexample | null} [counterexample]
 */
const text = (/** @type {unknown} */ value) => JSON.stringify(value)

/** @param {unknown} classes @returns {classes is ActionClass[]} */
function validClasses(classes) {
  return Array.isArray(classes) && classes.length > 0 && classes.length <= 64 &&
    classes.every(c => typeof c?.name === 'string' && c.name && c.name.length <= 48 &&
      Array.isArray(c.when) && c.when.length > 0 && c.when.length <= 16 &&
      (c.args === undefined || (Array.isArray(c.args) && c.args.every((/** @type {unknown} */ n) => typeof n === 'string' && n.length <= 24))))
}

// A class fixes some positions of an array command. Each null position is an
// argument, in order. The first matching class wins.
/** @param {readonly ActionClass[]} classes @param {unknown} command @returns {{ index: number, args: ActionArgs } | null} */
export function classifyAction(classes, command) {
  if (!Array.isArray(command)) return null
  for (const [index, { when }] of classes.entries()) {
    if (when.length === command.length && when.every((v, i) => v === null || text(v) === text(command[i])))
      return { index, args:when.flatMap((v, i) => v === null ? [command[i]] : []) }
  }
  return null
}

// Atoms compare the arguments of a pair's two classes, lower class index
// first. An index names one argument or a tuple. An unknown atom never holds.
/** @param {ActionArgs} args @param {ArgPick} i @returns {JsonValue | JsonValue[] | undefined} */
const pick = (args, i) => Array.isArray(i)
  ? (i.every(k => Number.isInteger(k) && k >= 0 && k < args.length) ? i.map(k => args[k]) : undefined)
  : args[i]
/** @param {Atom} atom @param {ActionArgs} a @param {ActionArgs} b */
function atomHolds(atom, a, b) {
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
/** @param {readonly Atom[] | undefined} when @param {ActionArgs} a @param {ActionArgs} b */
const holds = (when, a, b) => Array.isArray(when) && when.length > 0 && when.every(atom => atomHolds(atom, a, b))
// Commutation is symmetric, so a same-class pair may match in either order.
/** @param {readonly Atom[] | undefined} when @param {boolean} same @param {ActionArgs} a @param {ActionArgs} b */
const rowHolds = (when, same, a, b) => holds(when, a, b) || (same && holds(when, b, a))

// What the proposing browser does with a stale input, given the profile
// shipped for this build. 'skip' proposes the rebase without running both
// orders locally. 'review' holds the input for review or a fork. 'experiment'
// runs the live experiment as without a profile. None of these admits a step.
/**
 * @param {CommutationProfile | null | undefined} profile
 * @param {string} build
 * @param {unknown} first
 * @param {unknown} second
 * @returns {CommutationDecision}
 */
export function commutationDecision(profile, build, first, second) {
  // Exchanging two identical inputs yields the identical sequence.
  if (text(first) === text(second)) return { decision:'skip', reason:'identical' }
  if (profile?.format !== commutationFormat || profile.build !== build ||
      !validClasses(profile.classes) || !Array.isArray(profile.pairs))
    return { decision:'experiment', reason:'no profile for this build' }
  const x = classifyAction(profile.classes, first), y = classifyAction(profile.classes, second)
  if (!x || !y) return { decision:'experiment', reason:'unclassified input' }
  const [lo, hi] = x.index <= y.index ? [x, y] : [y, x]
  const row = profile.pairs.find(r => r?.a === lo.index && r.b === hi.index)
  /** @type {[string, string]} */
  const pair = [profile.classes[lo.index].name, profile.classes[hi.index].name]
  if (row?.outcome === 'never') return { decision:'review', reason:'never', pair, counterexample:row.counterexample ?? null }
  if (row?.outcome === 'always') return { decision:'skip', reason:'always', pair }
  if (row?.outcome === 'conditional' && rowHolds(row.when, lo.index === hi.index, lo.args, hi.args))
    return { decision:'skip', reason:'condition', pair }
  return { decision:'experiment', reason:row?.outcome === 'conditional' ? 'condition unmet' : 'unknown', pair }
}

// A stale input crosses every intervening input. One pair that never
// commutes holds it for review. Skip only when every pair may be skipped.
/**
 * @param {CommutationProfile | null | undefined} profile
 * @param {string} build
 * @param {readonly unknown[]} intervening the inputs accepted since the proposal's basis
 * @param {unknown} proposal
 * @returns {CommutationDecision & { index?: number, total?: number }}
 */
export function rebasePlan(profile, build, intervening, proposal) {
  if (!Array.isArray(intervening) || !intervening.length)
    return { decision:'experiment', reason:'no intervening inputs' }
  /** @type {CommutationDecision & { index?: number, total?: number }} */
  let plan = { decision:'skip', reason:'identical', total:intervening.length }
  for (const [index, command] of intervening.entries()) {
    const step = commutationDecision(profile, build, command, proposal)
    if (step.decision === 'review') return { ...step, index, total:intervening.length }
    if (step.decision === 'experiment' && plan.decision === 'skip') plan = { ...step, index, total:intervening.length }
    if (step.decision === 'skip' && step.reason !== 'identical' && plan.decision === 'skip') plan.reason = 'profile'
  }
  return plan
}

/** @typedef {(n: number) => number} Draw an integer below `n` */
// xorshift32. The same seed draws the same commands on every machine.
/** @param {number} seed @returns {Draw} */
function draw(seed) {
  let s = (seed >>> 0) || 0x9e3779b9
  return n => {
    s ^= s << 13; s >>>= 0
    s ^= s >>> 17
    s ^= s << 5; s >>>= 0
    return s % n
  }
}

// Shortest follow-up first, then the lexically first sequence.
/**
 * @typedef {object} CommutationCounterexample
 * @property {number} seed
 * @property {[unknown, unknown]} pair
 * @property {readonly unknown[]} follow the inputs after the pair that told its orders apart
 * @property {boolean} [refused] one order refused the other input
 */
/** @param {CommutationCounterexample | null} prev @param {CommutationCounterexample} next */
function shorter(prev, next) {
  if (!prev) return next
  if (prev.follow.length !== next.follow.length) return prev.follow.length < next.follow.length ? prev : next
  return text([next.pair, next.follow]) < text([prev.pair, prev.follow]) ? next : prev
}

// Candidate conditions come from argument positions and from values seen in
// commuting samples. Keep a conjunction of at most two atoms that holds for
// no differing sample and for at least minSamples commuting ones.
/**
 * The samples of one pair of classes.
 * @typedef {object} PairSamples
 * @property {number} a
 * @property {number} b
 * @property {[ActionArgs, ActionArgs][]} same
 * @property {[ActionArgs, ActionArgs][]} differ
 * @property {number} identical
 * @property {number} skipped
 * @property {CommutationCounterexample | null} counterexample
 */
/** @param {PairSamples} row @param {readonly ActionClass[]} classes @param {number} minSamples @returns {Atom[] | null} */
function learnCondition(row, classes, minSamples) {
  const na = classes[row.a].when.filter(v => v === null).length
  const nb = classes[row.b].when.filter(v => v === null).length
  const same = row.a === row.b
  /** @type {Map<string, Atom>} */
  const atoms = new Map()
  const add = (/** @type {Atom} */ atom) => atoms.size < 64 && atoms.set(text(atom), atom)
  /** @returns {ArgPick[]} */
  const spots = (/** @type {number} */ n) => [...Array.from({ length:n }, (_, i) => i), ...(n > 1 ? [Array.from({ length:n }, (_, i) => i)] : [])]
  const all = [...row.same, ...row.differ]
  for (const i of spots(na)) for (const j of spots(nb)) {
    if (Array.isArray(i) !== Array.isArray(j) || (Array.isArray(i) && Array.isArray(j) && i.length !== j.length)) continue
    add(['same', i, j])
    add(['differ', i, j])
    if (all.every(([x, y]) => Array.isArray(pick(x, i)) && Array.isArray(pick(y, j)))) add(['disjoint', i, j])
  }
  for (const [x, y] of row.same) {
    // A sample's arguments fill every spot of its class
    for (const i of spots(na)) add(['is', 0, i, /** @type {JsonValue} */ (pick(x, i))])
    for (const j of spots(nb)) add(['is', 1, j, /** @type {JsonValue} */ (pick(y, j))])
  }
  const list = [...atoms.values()]
  /** @type {null | { when: Atom[], cover: number }} */
  let best = null
  const consider = (/** @type {Atom[]} */ when) => {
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
  return /** @type {null | { when: Atom[], cover: number }} */ (best)?.when ?? null // `consider` assigns it
}

/**
 * One class pair's verdict, as `profileCommutation` reports it: `when` is the learned condition of a
 * 'conditional' pair, `counterexample` the shortest distinguishing follow-up (when one was seen).
 * @typedef {object} CommutationVerdict
 * @property {number} a
 * @property {number} b
 * @property {{ same: number, different: number, identical: number, skipped: number }} samples
 * @property {string} outcome `always`, `never`, `conditional` or `unknown`
 * @property {Atom[]} [when]
 * @property {CommutationCounterexample} [counterexample]
 */
/** @param {PairSamples} row @param {readonly ActionClass[]} classes @param {number} minSamples @returns {CommutationVerdict} */
function verdict(row, classes, minSamples) {
  const samples = { same:row.same.length, different:row.differ.length, identical:row.identical, skipped:row.skipped }
  const base = { a:row.a, b:row.b, samples }
  const evidence = samples.same + samples.different
  const constant = !classes[row.a].when.includes(null)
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
/**
 * @template S, C
 * @typedef {object} ProfileCommutationOptions
 * @property {ReplayableProcess<S, C>} process
 * @property {string} build a digest
 * @property {readonly ActionClass[]} classes
 * @property {(index: number, draw: Draw, t: number) => C} generate
 * @property {ReplayCheckpoint<S>} start
 * @property {readonly number[]} [seeds]
 * @property {number} [walk]
 * @property {number} [samples]
 * @property {number} [minSamples]
 * @property {AbortSignal} [signal]
 */
/**
 * @template S, C
 * @param {ProfileCommutationOptions<S, C>} options
 * @returns {Promise<CommutationProfile>}
 */
export async function profileCommutation({
  process, build, classes, generate, start, seeds = [1, 2, 3], walk = 4, samples = 8, minSamples = 3, signal,
}) {
  if (typeof process?.experiment !== 'function' || !digest(build) || !validClasses(classes) ||
      typeof generate !== 'function' || start?.build !== process.build ||
      !Array.isArray(seeds) || !seeds.length || seeds.length > 16 || !seeds.every(Number.isSafeInteger) ||
      ![walk, samples, minSamples].every(n => Number.isInteger(n) && n >= 0 && n <= 64) || minSamples < 1)
    throw Error('profile: invalid input')
  const fatal = (/** @type {unknown} */ e) => {
    const error = /** @type {Error | undefined} */ (e)
    return error?.name === 'AbortError' || /^replay:/.test(error?.message ?? '')
  }
  let cost = 0
  const run = async (/** @type {ExperimentOptions<S, C>} */ options) => {
    const result = await process.experiment({ ...options, signal })
    cost += result.cost
    return result
  }
  const valid = async (/** @type {ReplayCheckpoint<S>} */ checkpoint, /** @type {C} */ command) => {
    try { await run({ checkpoint, actions:[command] }); return true }
    catch (e) { if (fatal(e)) throw e; return false }
  }
  const command = (/** @type {number} */ index, /** @type {Draw} */ rand, /** @type {number} */ t) => {
    const value = generate(index, rand, t)
    if (classifyAction(classes, value)?.index !== index) throw Error('profile: generator left its class')
    return value
  }
  // command() returns only values of the class it was asked for
  const argsOf = (/** @type {C} */ value) => /** @type {{ args: ActionArgs }} */ (classifyAction(classes, value)).args
  /** @type {Map<number, PairSamples>} */
  const rows = new Map()
  for (let a = 0; a < classes.length; a++) for (let b = a; b < classes.length; b++)
    rows.set(a * 64 + b, { a, b, same:[], differ:[], identical:0, skipped:0, counterexample:null })
  for (const seed of seeds) {
    const rand = draw(seed)
    let checkpoint = start
    for (let k = 0; k < walk; k++) {
      try {
        const { forward } = await run({ checkpoint, actions:[command(rand(classes.length), rand, k)], capture:true })
        checkpoint = { build:process.build, state:/** @type {S} */ (forward.state) } // `capture` returns it
      } catch (e) { if (fatal(e)) throw e }
    }
    for (const row of rows.values()) {
      for (let t = 0; t < samples; t++) {
        const x = command(row.a, rand, t), y = command(row.b, rand, t)
        if (text(x) === text(y)) { row.identical++; continue }
        /** @type {[ActionArgs, ActionArgs]} */
        const args = [argsOf(x), argsOf(y)]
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

/** @param {ActionClass} cls @param {ArgPick} i */
const label = (cls, i) => Array.isArray(i) ? i.map(k => cls.args?.[k] ?? '#' + k).join(',') : cls.args?.[i] ?? '#' + i
/** @param {readonly Atom[]} when @param {ActionClass} a @param {ActionClass} b */
export function describeCondition(when, a, b) {
  return when.map(([kind, p, q, value]) => kind === 'is'
    ? `${(p ? b : a).name} ${label(p ? b : a, q)} = ${Array.isArray(value) ? value.join(',') : value}`
    : `${kind === 'same' ? 'same' : kind === 'differ' ? 'different' : 'disjoint'} ${label(a, p)}`).join(' and ')
}

// "What this app can do here", derived from the package's capabilities and
// its profile for this build. A profile for another build contributes nothing.
/**
 * @typedef {object} ReportCardOptions
 * @property {string} build
 * @property {CommutationProfile | null} [profile]
 * @property {boolean} [rewind]
 * @property {boolean} [fork]
 * @property {boolean} [merge]
 * @property {boolean} [verify]
 */
export function reportCard(/** @type {ReportCardOptions} */ { build, profile, rewind = false, fork = false, merge = false, verify = false }) {
  const usable = profile?.format === commutationFormat && profile.build === build &&
    validClasses(profile.classes) && Array.isArray(profile.pairs) ? profile : null
  /** @type {Record<string, string[]>} */
  const groups = { commute:[], depends:[], order:[], unknown:[] }
  let merges = merge
  for (const row of usable?.pairs ?? []) {
    const a = usable?.classes[row?.a], b = usable?.classes[row?.b]
    if (!a || !b) continue
    const pair = a.name + ' + ' + b.name
    // Two different inputs that commute can both be kept, in either order.
    if (row.outcome === 'always' || row.outcome === 'conditional') merges ||= row.a !== row.b || row.samples?.same > 0
    if (row.outcome === 'always') groups.commute.push(pair)
    else if (row.outcome === 'never') groups.order.push(pair)
    else if (row.outcome === 'conditional' && Array.isArray(row.when))
      groups.depends.push(pair + ' when ' + describeCondition(row.when, a, b))
    else groups.unknown.push(pair)
  }
  const commutation = !usable ? 'No profile for this build. Desktop compares orders live.' : [
    groups.commute.length && 'Commute: ' + groups.commute.join(', '),
    groups.depends.length && 'Depends: ' + groups.depends.join(', '),
    groups.order.length && 'Order matters: ' + groups.order.join(', '),
    groups.unknown.length && 'Untested: ' + groups.unknown.join(', '),
  ].filter(Boolean).join('. ') + '.'
  return {
    rows:[['Rewind', rewind], ['Fork', fork], ['Merge disjoint edits', !!merges], ['Verified replay', verify]],
    commutation,
  }
}
