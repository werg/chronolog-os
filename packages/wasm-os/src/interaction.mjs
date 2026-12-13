// SPDX-License-Identifier: MIT
// Local experiments over disposable, host-isolated interpreters. Never submit
// from this module. Only the application's signed reducer can accept a result.
import { operation } from './operation.mjs'

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const projections = ['exact', 'persistent', 'structural', 'visual']

export function observe(input) {
  if (!digest(input?.exact)) throw Error('interaction: missing exact digest')
  const result = {}
  for (const key of projections) {
    if (input[key] === undefined) continue
    if (!digest(input[key])) throw Error('interaction: invalid projection')
    result[key] = input[key]
  }
  return Object.freeze(result)
}

export function interaction({ id, scope, build, basis, intent }) {
  if (!digest(basis) || typeof build !== 'string' || !build || build.length > 4096)
    throw Error('interaction: invalid build or basis')
  const task = operation({ id, scope, basis:{ build, digest:basis }, intent, reads:{ state:basis }, writes:['state'] })
  return Object.freeze({ id, scope, build, basis, intent:task.intent, task })
}

// step must be a sandbox that cannot issue external effects. Its state is
// the complete continuation at rest. Reads from immutable inputs must be
// pinned by the build. Observation digests are computed by the host.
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
  const read = async state => observe(await observer(structuredClone(state)))
  if ((await read(base)).exact !== a.basis) throw Error('interaction: incompatible predecessor')
  let cost = 0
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
  let checked = 0, mismatch = null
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
export async function reconcileHistory({
  proposal, history, load, observer, step, probes = () => [], signal, maxFuel = 1_000_000_000,
}) {
  if (!Array.isArray(history) || !history.length) throw Error('interaction: empty history')
  let basis = proposal.basis, cost = 0, prior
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
  return { ...swaps.at(-1), cost, swaps }
}

// A bounded join over public control classes. Embed this pure function directly
// in a deterministic reducer. Each unordered pair keeps BOTH outcomes (bit 1
// exact, bit 2 different) and the shortest, then lexically first, whole witness.
// -1 is an opaque gesture. Its arguments can never appear in a witness.
export function joinEvidence(scope, ...books) {
  const { build, descriptor, controls } = scope
  if (typeof build !== 'string' || !build || build.length > 256 ||
      typeof descriptor !== 'string' || !descriptor || descriptor.length > 256 ||
      !Number.isInteger(controls) || controls < 0 || controls > 32)
    throw Error('interaction: invalid evidence scope')
  const rows = new Map()
  const button = n => Number.isInteger(n) && n > 0 && n <= controls
  const valid = n => n === -1 || button(n)
  for (const book of books) {
    if (book?.format !== 'controls/v1' || book.build !== build || book.descriptor !== descriptor ||
        book.controls !== controls || !Array.isArray(book.rows) || book.rows.length > 561)
      throw Error('interaction: incompatible evidence')
    for (const row of book.rows) {
      if (!Array.isArray(row) || row.length !== 4) throw Error('interaction: invalid evidence')
      const [a,b,mask,path] = row
      if (!valid(a) || !valid(b) || ![1,2,3].includes(mask) || !Array.isArray(path) ||
          path.length > 8 || !Array.from(path).every(button) || (path.length && !(mask & 2)))
        throw Error('interaction: invalid control evidence')
      const x = Math.min(a,b), y = Math.max(a,b), key = x * 64 + y
      const old = rows.get(key)
      const prev = old?.[3]
      const keep = prev?.length && (!path.length || prev.length < path.length ||
        (prev.length === path.length && JSON.stringify(prev) < JSON.stringify(path)))
      rows.set(key, [x, y, (old?.[2] ?? 0) | mask, keep ? prev : path.slice()])
    }
  }
  return { format:'controls/v1', build, descriptor, controls,
    rows:[...rows.values()].sort((a,b) => a[0]-b[0] || a[1]-b[1]) }
}

export function evidenceProbes(book, a, b) {
  const row = book.rows.find(([x,y]) => x === Math.min(a,b) && y === Math.max(a,b))
  const path = row?.[3] ?? []
  const buttons = Array.from({length:book.controls}, (_,i) => i+1)
  return [...path, ...buttons.filter(n => !path.includes(n))].slice(0,8)
}

// One background lane per execution client. Inputs identify immutable,
// committed observations. Keep the newest example of each pending class.
// The caller owns authorization, reads and the signed publication mechanism.
export function interactionLearner({ inspect, publish, onError, limit = 8 }) {
  if (![inspect, publish, onError].every(f => typeof f === 'function') ||
      !Number.isInteger(limit) || limit < 1 || limit > 64)
    throw Error('interaction: invalid learner')
  const pending = new Map()
  const controller = new AbortController()
  const { signal } = controller
  let draining, running, last
  async function drain() {
    while (pending.size) {
      const [key, job] = pending.entries().next().value
      pending.delete(key)
      running = job.id
      try {
        const result = await inspect(job, signal)
        if (!signal.aborted && result?.novel === true) await publish(job, result, signal)
        last = job.id
      } catch (error) {
        if (!signal.aborted) onError(error, job)
      } finally { running = undefined }
    }
    draining = undefined
  }
  return {
    observe(job) {
      if (signal.aborted || !job?.id || !job.key || job.id === running || job.id === last) return
      pending.delete(job.key)
      pending.set(job.key, structuredClone(job))
      if (pending.size > limit) pending.delete(pending.keys().next().value)
      draining ??= Promise.resolve().then(drain)
    },
    async flush() { while (draining) await draining },
    close() {
      controller.abort()
      pending.clear()
    },
  }
}

// A runtime must supply disposable instances with no external dispatch.
// Equality is scoped to the adapter's named observation. Even a matching
// projection after every probe cannot authorize a signed state transition.
export function replayableProcess({ build, surface, open, discover = () => [], maxCost = 1_000_000_000 }) {
  if (!build || !surface || typeof open !== 'function' || typeof discover !== 'function' ||
      !Number.isSafeInteger(maxCost) || maxCost < 1) throw Error('replay: invalid process')
  async function experiment({ checkpoint, actions, expected = [], swap = false, signal, capture = false }) {
    if (checkpoint?.build !== build || !Array.isArray(actions) || !actions.length || actions.length > 64 ||
        (swap && actions.length !== 2) || !Array.isArray(expected) || expected.length > actions.length + 1)
      throw Error('replay: incompatible checkpoint or actions')
    const inputs = structuredClone(actions)
    const probes = swap ? structuredClone(await discover(structuredClone(checkpoint),structuredClone(inputs))) : []
    if (!Array.isArray(probes) || probes.length > 8) throw Error('replay: invalid probe limit')
    let cost = 0
    async function run(sequence, original) {
      signal?.throwIfAborted()
      const instance = await open({ signal })
      try {
        signal?.throwIfAborted()
        const trace = []
        const record = async result => {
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
    return { build, surface, forward, reverse, cost, checked:probes.length,
      outcome:!swap ? 'replayed' : mismatch < 0 ? 'matched' : 'different',
      divergence:mismatch < 0 ? null : mismatch-inputs.length }
  }
  return Object.freeze({ build, surface, experiment })
}

// Fixed public vocabulary. Join by unordered class pair, never by raw intent.
// A bit records existence, never a frequency or confidence probability.
export function joinTrials(...sets) {
  const rows = new Map()
  for (const set of sets) {
    if (!Array.isArray(set) || set.length > 528) throw Error('replay: invalid observations')
    for (const row of set) {
      if (!Array.isArray(row) || row.length !== 3 ||
          ![row[0],row[1]].every(n=>Number.isInteger(n) && n>=0 && n<32) ||
          !Number.isInteger(row[2]) || row[2]<1 || row[2]>15)
        throw Error('replay: invalid trial')
      const a = Math.min(row[0],row[1]), b = Math.max(row[0],row[1])
      const key = a*32+b
      rows.set(key,[a,b,(rows.get(key)?.[2] ?? 0) | row[2]])
    }
  }
  return [...rows.values()].sort((a,b)=>a[0]-b[0] || a[1]-b[1])
}
