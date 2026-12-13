import assert from 'node:assert/strict'
import { QuickJsSandbox } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession, notaryPolicy } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { bindOsTopics, osBuiltins } from '../packages/vm/src/db.mjs'

const TEST_TOPICS = ['vfs', 'proc/1', 'proc/2', 'db']

/** Settlement window of the test logs: long enough for a write to reach the signer on a loaded machine. */
export const TEST_SLACK_MS = 2_500

/**
 * Test logs settle on the in-process service's anchors with a short window, so a test that
 * waits for `finalized()` or reads final state does not wait Chronolog's default 10 minutes.
 * Production OS logs use osSettlement (the host's notary, or OWNER_SETTLEMENT without one) and a two-minute window.
 */
export const quickSettlement = host => notaryPolicy(host.info().anchorKeyHex, { slackMs: TEST_SLACK_MS, intervalMs: 0 })

/**
 * A settlement whose only signer is a key nobody holds: no write ever becomes final. A log on it
 * shows which operations still complete, as every OS operation must, without waiting for finality.
 */
export const neverAnchors = () => notaryPolicy(createLogIdentity().publicKeyHex, { slackMs: 120_000, intervalMs: 10_000 })

/** `promise`, or a failed `witness` assertion if it is still pending after `ms`: a wait for finality never ends. */
export async function promptly(promise, witness, ms = 60_000) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => { try { assert.fail(witness) } catch (error) { reject(error) } }, ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

export async function createOsTestSession({ host: existingHost, identity: existingIdentity, genesis: existingGenesis } = {}) {
  const host = existingHost ?? new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = existingIdentity ?? createLogIdentity({ accountId: 'alice' })
  let genesis = existingGenesis

  if (!genesis) {
    genesis = await createLog(host, { settlement: quickSettlement(host),
      creator: identity,
      domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: TEST_TOPICS }],
    })

    const setupCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const sandbox = new QuickJsSandbox({ builtins: osBuiltins() })
    const setup = new LogSession({
      logId: genesis.logId,
      identity,
      host,
      domains: genesis.domains,
      modules: { cas: setupCas, sandbox },
    })
    await setup.bootFromHost()
    await bindOsTopics(setup, setupCas, TEST_TOPICS)
    sandbox.dispose()
  }

  const app = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    builtins: osBuiltins(),
  })
  await app.sync()
  return { host, identity, genesis, app }
}
