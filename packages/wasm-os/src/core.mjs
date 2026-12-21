// SPDX-License-Identifier: MIT
// Host-side signed presets. The operator supplies the trust anchor separately.
import { canonicalJson, signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session'
import { ENV_PRESETS, lockEnv } from './env.mjs'

const encode = value => canonicalJson(value, 512 * 1024)
const prefix = 'chronolog/core-lock/v1:'
const signingBytes = body => Buffer.from(prefix + encode(body))
const format = 'chronolog-core-lock/v1'

/** Sign the exact graph resolved from this replica's registry view after a sync. */
export async function signCoreLock(app, /** @type {{ preset?: any, versions?: any, topic?: string }} */ { preset, versions, topic = 'packages' }) {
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

async function resolve(app, manifest, topic, cas, mirror) {
  // A metadata-only registry replica can still serve a trusted preset.
  // The channel resolver checks publisher and revocation before requesting
  // bytes. ensurePackages verifies the bytes of every node against its hash.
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
  /** @type {any} */
  let view = null
  const snapshot = async () => typeof app.readView === 'function' ? app.readView() : null
  const source = {
    logId: app.logId, cas: sourceCas,
    async sync() {
      await app.caughtUp()
      view?.release()
      view = await snapshot()
    },
    async query(name, query) {
      view ??= await snapshot()
      return view ? view.query(name, query) : app.session.query(app.session.domainOfTopic(name), name, query)
    },
  }
  try {
    return await lockEnv(manifest, { cas, channels: { core: { app: source, topic, exactVersions: true } } })
  } finally {
    view?.release()
  }
}

export function verifyCoreLock(signed, /** @type {{ publisher?: any, logId?: any, preset?: any, topic?: string }} */ { publisher, logId, preset, topic = 'packages' }) {
  const { signature, ...body } = signed ?? {}
  if (body.format !== format || !logId || body.logId !== logId || body.topic !== topic ||
      body.preset !== preset || body.publisher !== publisher || !/^[0-9a-f]{3904}$/u.test(publisher) ||
      !/^[0-9a-f]{6618}$/u.test(signature) ||
      !verifyMLDSA65Sync(Buffer.from(publisher, 'hex'), signingBytes(body), Buffer.from(signature, 'hex'))) {
    throw new Error('CORE_LOCK_UNTRUSTED')
  }
  return body
}

/**
 * @typedef {object} ResolveCoreLockOptions
 * @property {any} [app]
 * @property {any} [cas]
 * @property {any} [mirror]
 * @property {any} [publisher]
 * @property {any} [logId]
 * @property {any} [preset]
 * @property {string} [topic]
 */
/** Recheck revocation and release refs at use time, even on local CAS hits. */
export async function resolveCoreLock(signed, /** @type {ResolveCoreLockOptions} */ { app, cas, mirror, publisher, logId, preset, topic = 'packages' }) {
  const { manifest, lock } = verifyCoreLock(structuredClone(signed), { publisher, logId, preset, topic })
  if (app.logId !== logId) throw new Error('CORE_LOG_MISMATCH')
  const actual = { ...await resolve(app, manifest, topic, cas, mirror), corePreset: preset }
  if (encode(lock) !== encode(actual)) throw new Error('CORE_GRAPH_CHANGED')
  return actual
}
