// SPDX-License-Identifier: MIT
// Host-side signed presets. The operator supplies the trust anchor separately.
import { canonicalJson, signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session'
import { ENV_PRESETS, lockEnv } from './env.mjs'

/** @import { CasSource, Session } from './shapes.mjs' */
/** @import { ChannelApp } from './channels.mjs' */
/** @import { EnvLock, EnvManifest } from './env.mjs' */
/** @typedef {keyof typeof ENV_PRESETS} CorePreset */
/**
 * The log a preset's releases are read from: a session, or an adapter with only the session's fold (`session`).
 * @typedef {Pick<Session, 'logId' | 'caughtUp'> & { cas: CasSource, session: Pick<Session['session'], 'domainOfTopic' | 'query'>,
 *   readView?: Session['readView'] }} CoreApp
 */
/** @typedef {Awaited<ReturnType<Session['readView']>> | null} RegistryView */
/** @typedef {{ fetchNode(hash: string): Promise<{ hash: string, bytes: Uint8Array } | null> }} CasMirror */
/**
 * What a signed preset pins. The signature covers every field.
 * @typedef {object} CoreLockBody
 * @property {string} format
 * @property {string} preset
 * @property {string} logId
 * @property {string} publisher
 * @property {string} topic
 * @property {EnvManifest} manifest
 * @property {EnvLock & { corePreset: string }} lock
 */
/** @typedef {CoreLockBody & { signature: string }} SignedCoreLock */

const encode = (/** @type {unknown} */ value) => canonicalJson(value, 512 * 1024)
const prefix = 'chronolog/core-lock/v1:'
const signingBytes = (/** @type {CoreLockBody} */ body) => Buffer.from(prefix + encode(body))
const format = 'chronolog-core-lock/v1'

/**
 * Sign the exact graph resolved from this replica's registry view after a sync.
 * @param {Session} app
 * @param {{ preset: CorePreset, versions: Record<string, { name: string, version: string }>, topic?: string }} options `versions` by mount
 * @returns {Promise<SignedCoreLock>}
 */
export async function signCoreLock(app, { preset, versions, topic = 'packages' }) {
  if (!['web', 'python', 'data', 'systems'].includes(preset)) throw new Error('CORE_PRESET_INVALID')
  const publisher = app.publicKeyHex
  const logId = app.logId
  const manifest = {
    ...ENV_PRESETS[preset],
    channels: [{ name: 'core', logId, publisher }],
    packages: Object.fromEntries(Object.entries(versions).map(([mount, { name, version }]) =>
      [mount, 'core:' + name + '@' + version])),
  }
  const lock = { ...await resolve(app, manifest, topic, app.cas), corePreset: preset }
  const body = { format, preset, logId, publisher, topic, manifest, lock }
  return { ...body, signature: Buffer.from(signMLDSA65Sync(app.identity.signingSeed, signingBytes(body))).toString('hex') }
}

/** @param {CoreApp} app @param {EnvManifest} manifest @param {string} topic @param {import('./env.mjs').LockEnvOptions['cas']} cas @param {CasMirror} [mirror] */
async function resolve(app, manifest, topic, cas, mirror) {
  // A metadata-only registry replica can still serve a trusted preset.
  // The channel resolver checks publisher and revocation before requesting
  // bytes. ensurePackages verifies the bytes of every node against its hash.
  /** @type {CasSource} */
  const sourceCas = mirror ? {
    async getRaw(hash, partition) {
      if (partition !== 'public') throw new Error('CORE_PUBLIC_NODE_REQUIRED')
      const local = await app.cas.getRaw(hash, partition)
      if (local) return local
      const node = await mirror.fetchNode(hash)
      if (!node || node.hash !== hash) throw new Error('CORE_MIRROR_NODE_MISSING')
      return node.bytes
    },
  } : app.cas
  // Every release is read from one snapshot of this replica's fold, taken after
  // the channel resolver's sync. The lock pins exact refs and its publisher, so
  // it needs no service-final view: a release this replica has not seen fails
  // the comparison, and a revocation it has seen (settled or not) refuses.
  // A metadata-only adapter that exposes just `session` reads the session's fold directly.
  /** @type {RegistryView} */
  let view = null
  const snapshot = async () => typeof app.readView === 'function' ? app.readView() : null
  /** @type {ChannelApp} */
  const source = {
    logId: app.logId, cas: sourceCas,
    async sync() {
      await app.caughtUp()
      view?.release()
      view = await snapshot()
    },
    async query(name, query) {
      view ??= await snapshot()
      return view ? view.query(name, query) : app.session.query(/** @type {string} */ (app.session.domainOfTopic(name)), name, query)
    },
  }
  try {
    return await lockEnv(manifest, { cas, channels: { core: { app: source, topic, exactVersions: true } } })
  } finally {
    /** @type {RegistryView} */ (view)?.release() // `source` assigns it
  }
}

/** @typedef {{ publisher: string, logId: string, preset: string, topic?: string }} CoreTrust the anchor the operator supplies */
/**
 * @param {SignedCoreLock | null | undefined} signed as read from outside: this checks it
 * @param {CoreTrust} trust
 * @returns {CoreLockBody}
 */
export function verifyCoreLock(signed, { publisher, logId, preset, topic = 'packages' }) {
  const { signature, ...body } = signed ?? /** @type {SignedCoreLock} */ ({})
  if (body.format !== format || !logId || body.logId !== logId || body.topic !== topic ||
      body.preset !== preset || body.publisher !== publisher || !/^[0-9a-f]{3904}$/u.test(publisher) ||
      !/^[0-9a-f]{6618}$/u.test(signature) ||
      !verifyMLDSA65Sync(Buffer.from(publisher, 'hex'), signingBytes(body), Buffer.from(signature, 'hex'))) {
    throw new Error('CORE_LOCK_UNTRUSTED')
  }
  return body
}

/** @typedef {CoreTrust & { app: CoreApp, cas: import('./env.mjs').LockEnvOptions['cas'], mirror?: CasMirror }} ResolveCoreLockOptions */
/**
 * Recheck revocation and release refs at use time, even on local CAS hits.
 * @param {SignedCoreLock} signed
 * @param {ResolveCoreLockOptions} options
 */
export async function resolveCoreLock(signed, { app, cas, mirror, publisher, logId, preset, topic = 'packages' }) {
  const { manifest, lock } = verifyCoreLock(structuredClone(signed), { publisher, logId, preset, topic })
  if (app.logId !== logId) throw new Error('CORE_LOG_MISMATCH')
  const actual = { ...await resolve(app, manifest, topic, cas, mirror), corePreset: preset }
  if (encode(lock) !== encode(actual)) throw new Error('CORE_GRAPH_CHANGED')
  return actual
}
