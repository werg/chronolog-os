#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { check, parseConfig } from 'tla-ts'
import { processWakeup, receiptProjection } from '../verification/tla/observations.mjs'

// Every invariant must catch a specific damaged transition. Each pair of
// fragments edits exactly one occurrence in an otherwise unchanged model.
const models = {
  NativeReentry: {
    states: 222,
    mutations: [
      ['BoundCheckpoint', 'phase = "paused" /\\ bound', 'phase = "paused"'],
      ['ResumePreservesWork', "work' = work\n", "work' = 0\n"],
      ['CancellationFencesWorkers', 'predecessor = head', 'TRUE'],
      ['CancellationFencesWorkers', 'head = base /\\ fence = Open', 'head = base'],
      ['ExactlyOneChargePerEdge', 'head = base /\\ fence = Open', 'fence = Open'],
      ['CompletionAtEnd', 'IF cursor = finish THEN cursor ELSE 0', 'cursor'],
    ],
  },
  ReceiptDelivery: {
    states: 11,
    mutations: [
      ['SettledOnly', '/\\ prefix = "settled"', '/\\ TRUE'],
      ['LocalPayloadOnly', 'intention # "copiedLog"', 'TRUE'],
      ['LocalPayloadOnly', 'intention # "wrongDigest"', 'TRUE'],
      ['UniqueRelease', 'IF releases = 0 THEN 1 ELSE releases', 'releases + 1'],
      ['AtMostOnce', 'IF stored THEN applied ELSE applied + 1', 'applied + 1'],
      ['AtomicReceipt', "stored' = TRUE", "stored' = FALSE"],
      ['CompletionHasReceipt', 'phase = "unknown" /\\ stored', 'phase = "unknown"'],
    ],
  },
  MachineFact: {
    states: 96,
    mutations: [
      ['AuthorizedCommand', 'pending # "wrongOwner"', 'TRUE'],
      ['AuthorizedCommand', 'pending # "undeclared"', 'TRUE'],
      ['AtomicFact', 'required = step', 'TRUE'],
      ['AtomicFact', "drive' = drive\n", "drive' = drive + 1\n"],
      ['AtomicFact', "step' = required + 1 /\\ drive' = drive + 1 /\\ db' = db + 1",
        "step' = required + 1 /\\ drive' = drive + 1 /\\ db' = db"],
      ['CurrentReadSet', 'IF claim = revision THEN claim ELSE revision', 'claim'],
    ],
  },
  SignedOsServices: {
    states: 160,
    mutations: [
      ['SameSignedFact', 'phase = "staged" /\\ source = "sameFact"', 'phase = "staged"'],
      ['WritersNotAnyone', '(action # "signalWriters" \\/ ~IsGuest(author))', 'TRUE'],
      ['QuorumApproval', "IF yes' >= Quorum THEN", "IF yes' >= 1 THEN"],
      ['NoLateBallot', '/\\ status = "voting" /\\ clock = "open"', '/\\ status = "voting"'],
      ['RootOnlyApproved', '/\\ status = "approved" /\\ executions < 1', '/\\ executions < 1'],
      ['SingleRoot', 'executions < 1', 'executions < 2'],
      ['RootByRequester', '/\\ actor = "requester" /\\ matches', '/\\ matches'],
      ['RootByRequester', '/\\ actor = "requester" /\\ matches', '/\\ actor = "requester"'],
      ['EligibleBallots', '/\\ (action # "sudo" \\/ Eligible("requester"))', ''],
      ['EligibleBallots', '{w \\in Voters \\ voted : Eligible(w)}', 'Voters \\ voted'],
      ['EligibleBallots', '[] policy = "signed-in" -> Kind(v) # "anonymous"', '[] policy = "signed-in" -> TRUE'],
      ['EligibleBallots', '[] OTHER -> Kind(v) = "member"', '[] OTHER -> Kind(v) # "anonymous"'],
    ],
  },
  ProcessWakeup: {
    states: 384, observe: processWakeup,
    mutations: [
      ['MatchesDriver', 'status # "waiting" \\/ http', 'status # "waiting"'],
      ['MatchesDriver', '{"before", "now"}', '{"before"}'],
      ['MatchesDriver', 'step = 0', 'TRUE'],
    ],
  },
  ServiceRendezvous: {
    states: 80,
    mutations: [
      ['OneWakePerCursor', 'basis = cursor', 'TRUE'],
      ['SingleDispatch', 'phase = "claimed" /\\ live', 'phase \\in {"claimed", "unknown"} /\\ live'],
      ['LiveCompletion', 'phase = "retained" /\\ live', 'phase = "retained"'],
    ],
  },
  ReceiptProjection: {
    states: 240, observe: receiptProjection,
    mutations: [
      ['MatchesReceipt', 'sequence <= 3', 'TRUE'],
      ['MatchesReceipt', 'sequence = 3', 'TRUE'],
      ['MatchesReceipt', 'mismatch = "none"', 'TRUE'],
    ],
  },
}

const dir = new URL('../verification/tla/', import.meta.url)
const files = (await readdir(dir)).filter(f => /\.(tla|cfg)$/.test(f)).sort()
assert.deepEqual(files, Object.keys(models).flatMap(name => [name + '.tla', name + '.cfg']).sort(),
  'Each model requires a matching configuration and negative controls')

function verifyBudget({ distinctStates, depth }) {
  assert.ok(distinctStates <= 10_000 && depth <= 64, 'TLA+ exploration exceeded its budget')
}
async function explore(source, config) {
  const result = await check({
    source, config, workers: 1, seed: 0n, coverage: 1,
    onProgress(event) {
      if (event.kind === 'progress') verifyBudget(event.statistics)
      if (event.kind === 'constant-level-invariant') assert.fail('Skipped invariant ' + event.name)
    },
  })
  verifyBudget(result)
  return result
}

function detail(result) {
  return result.failure?.message ?? JSON.stringify(result.violation ?? result.status,
    (_, value) => typeof value === 'bigint' ? String(value) : value, 2)
}

for (const [name, { states, mutations, observe }] of Object.entries(models)) {
  const [source, settings, observed] = await Promise.all([
    readFile(new URL(name + '.tla', dir), 'utf8'),
    readFile(new URL(name + '.cfg', dir), 'utf8'),
    observe?.() ?? '',
  ])
  const config = parseConfig(settings + observed)
  assert.ok(config.checkDeadlock && config.invariants.length > 0, name + ' must check deadlock and invariants')
  assert.deepEqual(new Set(config.invariants), new Set(mutations.map(([invariant]) => invariant)),
    name + ' needs a negative control for each invariant')
  const result = await explore(source, config)
  assert.equal(result.status, 'success', name + ' ' + detail(result))
  assert.equal(result.distinctStates, states, name + ' reachable states changed, review the bounds')
  assert.equal(result.queuedStates, 0)
  const actions = result.coverage.relations.filter(r => r.kind === 'next')
  assert.ok(actions.length > 0)
  for (const action of actions) assert.ok(action.generated > 0, 'Unreachable action ' + action.label)
  for (const [invariant, from, to] of mutations) {
    const context = name + ' replacing ' + JSON.stringify(from) + ' with ' + JSON.stringify(to)
    assert.equal(source.split(from).length, 2, context + ' must match exactly once')
    const mutant = await explore(source.replace(from, () => to), config)
    assert.equal(mutant.status, 'invariant-violation', context + ' ' + detail(mutant))
    assert.equal(mutant.violation.name, invariant, context + ' ' + detail(mutant))
    assert.ok(mutant.violation.trace.length >= 2, context + ' needs a transition witness')
  }
  console.log(name + ' passed with ' + states + ' states, ' + config.invariants.length +
    ' invariants and ' + mutations.length + ' negative controls')
}
