import { QuickJsSandbox } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { bindOsTopics, getSqliteDriver } from '../packages/os-runtime/src/db.mjs'

const TEST_TOPICS = ['vfs', 'proc/1', 'proc/2', 'db']

export async function createOsTestSession({ host: existingHost, identity: existingIdentity, genesis: existingGenesis } = {}) {
  const host = existingHost ?? new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = existingIdentity ?? createLogIdentity({ accountId: 'alice' })
  let genesis = existingGenesis

  if (!genesis) {
    genesis = await createLog(host, {
      creator: identity,
      domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: TEST_TOPICS, order: 'arrival' }],
    })

    const setupCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const sandbox = new QuickJsSandbox({ sqliteDriver: await getSqliteDriver() })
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
    sqliteDriver: await getSqliteDriver(),
  })
  await app.sync()
  return { host, identity, genesis, app }
}
