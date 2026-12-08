import assert from 'node:assert/strict'
import test from 'node:test'
import { ChronologOsRuntime } from '../packages/os-runtime/src/index.mjs'
import { buildUartPrintProgram } from '../packages/linux-image/src/elf.mjs'
import { createOsTestSession } from './helpers.mjs'

test('Datalog OS capabilities (delegation + revocation) and A ∩ B confidentiality flow prevent compartment downgrade', async () => {
  const { app } = await createOsTestSession()
  const runtime = new ChronologOsRuntime({ app })
  try {
    // 1. Datalog OS capability delegation + revocation
    await runtime.policy.grant('root', 'alice', 'bind', 'proc/alice/*')
    await runtime.policy.grant('alice', 'agent-1', 'delegate', 'proc/alice/*')
    assert.equal(runtime.policy.can('alice', 'bind', 'proc/alice/1'), true)
    assert.equal(runtime.policy.can('agent-1', 'bind', 'proc/alice/1'), true)
    assert.equal(runtime.policy.can('agent-1', 'bind', 'proc/bob/1'), false)

    // Revoke delegation -> agent-1 immediately loses access!
    await runtime.policy.revoke('alice', 'agent-1', 'delegate', 'proc/alice/*')
    assert.equal(runtime.policy.can('agent-1', 'bind', 'proc/alice/1'), false)

    // 2. Confidentiality join A ∩ B:
    // Compartment A = {alice, bob}, Compartment B = {bob, carol} -> A ∩ B = {bob}
    // Compartment AB_SAFE = {bob} (allowed!)
    // Compartment LEAK = {bob, mallory} (FORBIDDEN — outside A ∩ B!)
    await runtime.policy.addGroupMember('comp-a', 'alice')
    await runtime.policy.addGroupMember('comp-a', 'bob')
    await runtime.policy.addGroupMember('comp-b', 'bob')
    await runtime.policy.addGroupMember('comp-b', 'carol')
    await runtime.policy.addGroupMember('comp-ab-safe', 'bob')
    await runtime.policy.addGroupMember('comp-leak', 'bob')
    await runtime.policy.addGroupMember('comp-leak', 'mallory')

    // Writing A+B inputs to `public` MUST fail with `os:confidentiality_downgrade`
    await assert.rejects(
      () => runtime.runRiscvProcess({
        procTopic: 'proc/1',
        pid: 'leak-1',
        program: buildUartPrintProgram('nope'),
        inputLabels: ['comp-a', 'comp-b'],
        label: 'public',
      }),
      err => err.code === 'os:confidentiality_downgrade',
    )

    // Writing A+B inputs to `comp-leak` (includes mallory ∉ A ∩ B) MUST fail!
    await assert.rejects(
      () => runtime.runRiscvProcess({
        procTopic: 'proc/1',
        pid: 'leak-2',
        program: buildUartPrintProgram('nope'),
        inputLabels: ['comp-a', 'comp-b'],
        label: 'comp-leak',
      }),
      err => err.code === 'os:confidentiality_downgrade',
    )

    // Writing A+B inputs to `comp-ab-safe` ({bob} ⊆ A ∩ B) SUCCEEDS!
    const okRes = await runtime.runRiscvProcess({
      procTopic: 'proc/2',
      pid: 'safe-1',
      program: buildUartPrintProgram('SAFE'),
      inputLabels: ['comp-a', 'comp-b'],
      label: 'comp-ab-safe',
    })
    assert.equal(okRes.exitCode, 0)
    assert.equal(okRes.uartText, 'SAFE')
  } finally {
    runtime.close()
    await app.close()
  }
})
