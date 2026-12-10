import assert from 'node:assert/strict'
import test from 'node:test'
import { reachedUserWorkFrontier } from '../experiments/linux-reentry/kernel-auto-host.mjs'

test('all adjacent frontiers reached by one paid poll observe that same state', () => {
  const targets = [100_000, 100_001, 100_025, 100_026]
  assert.equal(reachedUserWorkFrontier(targets, 0, 99_999n), null)
  const frontier = reachedUserWorkFrontier(targets, 0, 100_025n)
  assert.deepEqual(frontier, { index: 0, targetUserFuel: 100_000, userFuel: 100_025n,
    reached: [{ index: 0, targetUserFuel: 100_000 }, { index: 1, targetUserFuel: 100_001 },
      { index: 2, targetUserFuel: 100_025 }] })
  assert.equal(reachedUserWorkFrontier(targets, frontier.reached.length, frontier.userFuel), null)
  assert.deepEqual(reachedUserWorkFrontier(targets, frontier.reached.length, 100_050n), {
    index: 3, targetUserFuel: 100_026, userFuel: 100_050n,
    reached: [{ index: 3, targetUserFuel: 100_026 }],
  })
})

test('generated positive target schedules bind every target to its first reaching poll exactly once', () => {
  let seed = 0x43524f4e
  const random = maximum => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % maximum
  }
  for (let run = 0; run < 128; run++) {
    const targets = [], polls = []
    let target = 0, fuel = 0n
    for (let count = 1 + random(64); count > 0; count--) {
      target += 1 + random(37)
      targets.push(target)
    }
    while (fuel < BigInt(target)) { fuel += BigInt(1 + random(100)); polls.push(fuel) }
    const expected = targets.map((targetUserFuel, index) => ({ index, targetUserFuel,
      userFuel: polls.find(poll => poll >= BigInt(targetUserFuel)) }))
    const observed = []
    let next = 0
    for (const poll of polls) {
      const frontier = reachedUserWorkFrontier(targets, next, poll)
      if (frontier === null) continue
      assert.deepEqual(frontier.reached[0], { index: frontier.index, targetUserFuel: frontier.targetUserFuel })
      for (const entry of frontier.reached) observed.push({ ...entry, userFuel: frontier.userFuel })
      next += frontier.reached.length
    }
    assert.deepEqual(observed, expected)
    assert.equal(next, targets.length)
    assert.equal(reachedUserWorkFrontier(targets, next, fuel + 1_000n), null)
  }
})
