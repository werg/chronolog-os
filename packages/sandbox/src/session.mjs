//! Durable Local Chronolog Session Factory for Standalone Sandboxes.
//!
//! Backs a standalone sandbox with persistent Node 22 built-in `node:sqlite` (`NativeBytesStore`),
//! reusing its saved `genesis` and ML-DSA-65 identity across `stop` / `start` restarts so
//! `/mnt` files (Prolly `chronolog/vfs`) and `CRVSNP05` / `MerklePageFile` checkpoints survive!
//!
//! Supports an optional 1-slot pre-warmed **unique** seed pool (`seedPoolDir`) so brand-new
//! sandboxes claim a fresh, unused unique `logId` + ML-DSA-65 identity via atomic `renameSync`
//! in `~200 ms` instead of `~1,760 ms` (with zero shared logIds or keys!).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
import { bytesToHex, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'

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

let cachedModulesFingerprint = null
function stdModulesFingerprint(topics) {
  if (!cachedModulesFingerprint) {
    const joined = [
      STANDARD_MODULE_SOURCES['chronolog/schema'],
      STANDARD_MODULE_SOURCES['chronolog/reducer'],
      STANDARD_MODULE_SOURCES['chronolog/vfs'],
      STANDARD_MODULE_SOURCES['chronolog/proc'],
    ].join('\0')
    cachedModulesFingerprint = bytesToHex(sha256Sync(utf8(joined))).slice(0, 16)
  }
  return `${cachedModulesFingerprint}-${topics.join('_').replace(/[^a-zA-Z0-9_-]/g, '')}`
}

async function initializeFreshStore({ hostStore, appStore, stateFile, accountId, topics }) {
  const hostIdentity = createLogIdentity({ accountId: `${accountId}-host` })
  const identity = createLogIdentity({ accountId })
  const host = new LogService({ identity: hostIdentity, store: hostStore })

  const genesis = await createLog(host, {
    creator: identity,
    domains: [
      {
        domain: 'os',
        label: 'public',
        isDefaultDomain: true,
        topics,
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
    const needsProc = topics.some(t => t.startsWith('proc/'))
    const procRef = needsProc
      ? `cas:sha256-${await setupCas.put(utf8(STANDARD_MODULE_SOURCES['chronolog/proc']), [], 'public')}`
      : null
    const sharedImports = {
      'chronolog/schema': schemaRef,
      'chronolog/reducer': reducerRef,
      'chronolog/vfs': vfsRef,
      ...(procRef ? { 'chronolog/proc': procRef } : {}),
    }
    const setup = new LogSession({
      logId: genesis.logId,
      identity,
      host,
      domains: genesis.domains,
      modules: { cas: setupCas, sandbox },
    })
    await setup.bootFromHost()
    for (const topic of topics) {
      const modRef = topic.startsWith('proc/') ? procRef : vfsRef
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
          topics,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )
  }

  const app = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: appStore,
    syncIntervalMs: 0,
  })
  await app.sync()
  return { app, host, identity, genesis }
}

/**
 * Pre-warm one unused unique sandbox SQLite seed inside `seedPoolDir` so the next brand-new
 * sandbox can claim it atomically via `renameSync` in ~200 ms with its own fresh `logId` + keys!
 */
export async function prewarmUniqueSandboxSeed({ seedPoolDir, topics = ['vfs'] }) {
  const key = stdModulesFingerprint(topics)
  const bucketDir = join(seedPoolDir, key)
  const readyDir = join(bucketDir, 'ready')
  if (existsSync(join(readyDir, 'session.json'))) return { readyDir, created: false }

  const tmpDir = join(bucketDir, `tmp-${process.pid}-${Date.now().toString(36)}`)
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const hostStore = await NativeBytesStore.open(join(tmpDir, 'host.sqlite'))
  const appStore = await NativeBytesStore.open(join(tmpDir, 'app.sqlite'))
  try {
    const { app } = await initializeFreshStore({
      hostStore,
      appStore,
      stateFile: join(tmpDir, 'session.json'),
      accountId: 'sandbox-seed',
      topics,
    })
    await app.close()
  } finally {
    try { await appStore.close?.() } catch {}
    try { await hostStore.close?.() } catch {}
  }

  try {
    if (!existsSync(readyDir)) {
      renameSync(tmpDir, readyDir)
      return { readyDir, created: true }
    }
  } catch {}
  try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  return { readyDir, created: false }
}

/**
 * Open or create a durable (or optional in-memory) Chronolog OS session with `vfs` bound.
 *
 * @param {object} [opts]
 * @param {string|null} [opts.dataDir] Directory for durable `host.sqlite`, `app.sqlite`, and `session.json`
 * @param {boolean} [opts.inMemory] Force ephemeral in-memory storage (for fast tests)
 * @param {string} [opts.accountId] Default account id for newly generated ML-DSA-65 identity
 * @param {string[]} [opts.topics] Topics to bind (default `['vfs']`)
 * @param {string|null} [opts.seedPoolDir] Optional 1-slot unique seed pool directory (defaults to `<dataDir>/../.seed-pool`)
 * @param {boolean} [opts.useSeedPool] Claim from & replenish the unique seed pool (default `true` when persistent)
 */
export async function openDurableOsSession({
  dataDir = null,
  inMemory = false,
  accountId = 'sandbox-local',
  topics = ['vfs'],
  seedPoolDir = null,
  useSeedPool = true,
} = {}) {
  const persistent = Boolean(dataDir) && !inMemory
  let claimedFromSeed = false

  if (persistent) {
    mkdirSync(dirname(dataDir), { recursive: true, mode: 0o700 })
    const stateFileCheck = join(dataDir, 'session.json')
    const poolBase = seedPoolDir ?? join(dirname(dataDir), '.seed-pool')
    if (useSeedPool && !existsSync(stateFileCheck)) {
      const readyDir = join(poolBase, stdModulesFingerprint(topics), 'ready')
      if (existsSync(join(readyDir, 'session.json'))) {
        try {
          // Remove empty placeholder dir if present before atomic rename
          if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true })
          renameSync(readyDir, dataDir)
          claimedFromSeed = true
        } catch {}
      }
    }
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  }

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

  let app, host, identity, genesis
  let created = false

  if (!saved?.genesis) {
    created = true
    const init = await initializeFreshStore({
      hostStore,
      appStore,
      stateFile,
      accountId,
      topics,
    })
    app = init.app
    host = init.host
    identity = init.identity
    genesis = init.genesis
  } else {
    const hostIdentity = deserializeIdentity(saved.hostIdentity) ?? createLogIdentity({ accountId: `${accountId}-host` })
    identity = deserializeIdentity(saved.identity) ?? createLogIdentity({ accountId })
    genesis = saved.genesis
    host = new LogService({ identity: hostIdentity, store: hostStore })
    app = await LogApplicationSession.open({
      genesis,
      identity,
      host,
      store: appStore,
      syncIntervalMs: 0,
    })
    await app.sync()
  }

  const close = async () => {
    try { await app.close() } catch {}
    try { await appStore.close?.() } catch {}
    try { await hostStore.close?.() } catch {}
  }

  const replenishSeedPool = () => {
    if (!persistent || !useSeedPool) return null
    const poolBase = seedPoolDir ?? join(dirname(dataDir), '.seed-pool')
    return prewarmUniqueSandboxSeed({ seedPoolDir: poolBase, topics }).catch(() => null)
  }

  return {
    app,
    host,
    identity,
    genesis,
    created: created || claimedFromSeed,
    claimedFromSeed,
    persistent,
    dataDir: persistent ? dataDir : null,
    replenishSeedPool,
    close,
  }
}
