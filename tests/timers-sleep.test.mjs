import assert from 'node:assert/strict'
import test from 'node:test'
import { extractClaimAssertions } from '@chronolog/derivations'
import { ChronologOsRuntime, evaluateClaimFacts } from '../packages/os-runtime/src/index.mjs'
import { buildWfiTimerSleepProgram } from '../packages/linux-image/src/elf.mjs'
import { createOsTestSession } from './helpers.mjs'

test('RV64GC WFI sleep suspends durably, wakes via MultiplexedWakeScheduler -> CLINT mtimecmp timer interrupt, and emits verifiable SignedFact claim', async () => {
  const { app } = await createOsTestSession()
  const runtime = new ChronologOsRuntime({ app })
  try {
    const res = await runtime.runRiscvProcess({
      procTopic: 'proc/1',
      pid: 'timer-demo',
      profile: 'rv64gc-lp64d',
      program: buildWfiTimerSleepProgram(500),
      autoWakeTimers: true,
    })

    assert.equal(res.exitCode, 0)
    assert.equal(res.uartText, 'WOKE')
    assert.ok(res.mtime >= 500n)
    assert.equal(res.derivation.profile, 'wasi-proc-v2')
    assert.deepEqual(extractClaimAssertions(res.claimFact).map(claim => claim.runtime), [res.derivation.profile])

    // Verify the emitted SignedFact execution claim against independent replay!
    const evalRes = evaluateClaimFacts(
      res.derivation,
      [res.claimFact],
      { mode: 'replay' },
      () => res.outputRoot,
    )
    assert.equal(evalRes.accepted, true)
    assert.equal(evalRes.basis, 'replay')
    assert.equal(evalRes.outputRoot, res.outputRoot)
    assert.equal(evalRes.sanctions.length, 0)
  } finally {
    runtime.close()
    await app.close()
  }
})
