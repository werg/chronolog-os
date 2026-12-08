//! Durable Local Chronolog Session Factory for Standalone Sandboxes.
//!
//! Backs a standalone sandbox with persistent Node 22 built-in `node:sqlite` (`NativeBytesStore`),
//! reusing its saved `genesis` and ML-DSA-65 identity across `stop` / `start` restarts so
//! `/mnt` files (Prolly `chronolog/vfs`) and `CRVSNP05` / `MerklePageFile` checkpoints survive!

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { QuickJsSandbox, STANDARD_MODULE_SOURCES } from '@chronolog/materializer'
import {
  createLog,
  createLogIdentity,
  LogApplicationSession,
  LogService,
  LogSession,
} from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { NativeBytesStore } from '@chronolog/records/native'
import { utf8 } from '../../os-runtime/src/bytes.mjs'

function serializeIdentity(id) {
  return {
    accountId: id.accountId ?? null,
    publicKeyHex: id.publicKeyHex,
    publicKey: Buffer.from(id.publicKey).toString('base64'),
    signingSeed: Buffer.from(id.signingSeed).toString('base64'),
    wrapPublicKey: Buffer.from(id.wrapPublicKey).toString('base64'),
    wrapSecretKey: Buffer.from(id.wrapSecretKey).toString('base64'),
  }
}

function deserializeIdentity(raw) {
  if (!raw) return null
  return {
    accountId: raw.accountId ?? null,
    publicKeyHex: raw.publicKeyHex,
    publicKey: new Uint8Array(Buffer.from(raw.publicKey, 'base64')),
    signingSeed: new Uint8Array(Buffer.from(raw.signingSeed, 'base64')),
    wrapPublicKey: new Uint8Array(Buffer.from(raw.wrapPublicKey, 'base64')),
    wrapSecretKey: new Uint8Array(Buffer.from(raw.wrapSecretKey, 'base64')),
  }
}

/**
 * Open or create a durable (or optional in-memory) Chronolog OS session with `vfs` + `proc/*` bound.
 *
 * @param {object} [opts]
 * @param {string|null} [opts.dataDir] Directory for durable `host.sqlite`, `app.sqlite`, and `session.json`
 * @param {boolean} [opts.inMemory] Force ephemeral in-memory storage (for fast tests)
 * @param {string} [opts.accountId] Default account id for newly generated ML-DSA-65 identity
 */
export async function openDurableOsSession({
  dataDir = null,
  inMemory = false,
  accountId = 'sandbox-local',
} = {}) {
  const persistent = Boolean(dataDir) && !inMemory
  if (persistent) mkdirSync(dataDir, { recursive: true, mode: 0o700 })

  const stateFile = persistent ? join(dataDir, 'session.json') : null
  const saved = stateFile && existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, 'utf8'))
    : null

  const hostStore = persistent
    ? await NativeBytesStore.open(join(dataDir, 'host.sqlite'))
    : new MemoryBytesStore()
  const appStore = persistent
    ? await NativeBytesStore.open(join(dataDir, 'app.sqlite'))
    : new MemoryBytesStore()

  const hostIdentity = deserializeIdentity(saved?.hostIdentity) ?? createLogIdentity({ accountId: `${accountId}-host` })
  const identity = deserializeIdentity(saved?.identity) ?? createLogIdentity({ accountId })
  const host = new LogService({ identity: hostIdentity, store: hostStore })

  let genesis = saved?.genesis ?? null
  let created = false

  if (!genesis) {
    created = true
    genesis = await createLog(host, {
      creator: identity,
      domains: [
        {
          domain: 'os',
          label: 'public',
          isDefaultDomain: true,
          topics: ['vfs', 'proc/1', 'proc/2'],
          order: 'arrival',
        },
      ],
    })

    const setupCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const sandbox = new QuickJsSandbox()
    try {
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
    } finally {
      sandbox.dispose()
    }

    if (stateFile) {
      writeFileSync(
        stateFile,
        JSON.stringify(
          {
            genesis,
            identity: serializeIdentity(identity),
            hostIdentity: serializeIdentity(hostIdentity),
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      )
    }
  }

  const app = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: appStore,
    syncIntervalMs: 0,
  })
  await app.sync()

  const close = async () => {
    try { await app.close() } catch {}
    try { await appStore.close?.() } catch {}
    try { await hostStore.close?.() } catch {}
  }

  return {
    app,
    host,
    identity,
    genesis,
    created,
    persistent,
    dataDir: persistent ? dataDir : null,
    close,
  }
}
