import { utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { QuickJsSandbox, STANDARD_MODULE_SOURCES } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'

export async function createOsTestSession({ host: existingHost, identity: existingIdentity, genesis: existingGenesis } = {}) {
  const host = existingHost ?? new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = existingIdentity ?? createLogIdentity({ accountId: 'alice' })
  let genesis = existingGenesis

  if (!genesis) {
    genesis = await createLog(host, {
      creator: identity,
      domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'proc/1', 'proc/2'], order: 'arrival' }],
    })

    const setupCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const sandbox = new QuickJsSandbox()
    const schemaRef = `cas:sha256-${await setupCas.put(utf8(STANDARD_MODULE_SOURCES['chronolog/schema']), [], 'public')}`
    const reducerRef = `cas:sha256-${await setupCas.put(utf8(STANDARD_MODULE_SOURCES['chronolog/reducer']), [], 'public')}`
    const vfsRef = `cas:sha256-${await setupCas.put(utf8(STANDARD_MODULE_SOURCES['chronolog/vfs']), [], 'public')}`
    const procRef = `cas:sha256-${await setupCas.put(utf8(STANDARD_MODULE_SOURCES['chronolog/proc']), [], 'public')}`
    const sharedImports = {
      'chronolog/schema': schemaRef,
      'chronolog/reducer': reducerRef,
      'chronolog/vfs': vfsRef,
      'chronolog/proc': procRef,
    }
    const setup = new LogSession({
      logId: genesis.logId,
      identity,
      host,
      domains: genesis.domains,
      modules: { cas: setupCas, sandbox },
    })
    await setup.bootFromHost()
    for (const [topic, modRef] of [['vfs', vfsRef], ['proc/1', procRef], ['proc/2', procRef]]) {
      const r = await setup.bindTopic({ domain: 'os', topic, module: modRef, imports: sharedImports })
      if (!r.ok) throw new Error(`BIND_FAILED:${topic}`)
    }
    sandbox.dispose()
  }

  const app = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
  })
  await app.sync()
  return { host, identity, genesis, app }
}
