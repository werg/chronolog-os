// SPDX-License-Identifier: MIT
// Host-side signed presets. The operator supplies the trust anchor separately.
import { canonicalJson, signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session'
import { ENV_PRESETS, lockEnv } from './env.mjs'

const encode = value => canonicalJson(value, 512 * 1024)
const prefix = 'chronolog/core-lock/v1:'
const signingBytes = body => Buffer.from(prefix + encode(body))
const format = 'chronolog-core-lock/v1'

/** Sign the exact graph resolved from a settled registry view. */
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

async function resolve(app, manifest, topic, cas) {
  const source = {
    logId: app.logId, cas: app.cas,
    sync: () => app.sync(),
    async query(name, query) {
      const view = await app.session.queryFinal(app.session.domainOfTopic(name), name, query)
      if (view.kind !== 'final') throw new Error('CORE_NOT_SETTLED')
      return view.value
    },
  }
  return lockEnv(manifest, { cas, channels: { core: { app: source, topic, exactVersions: true } } })
}

export function verifyCoreLock(signed, { publisher, logId, preset, topic = 'packages' }) {
  const { signature, ...body } = signed ?? {}
  if (body.format !== format || !logId || body.logId !== logId || body.topic !== topic ||
      body.preset !== preset || body.publisher !== publisher || !/^[0-9a-f]{3904}$/u.test(publisher) ||
      !/^[0-9a-f]{6618}$/u.test(signature) ||
      !verifyMLDSA65Sync(Buffer.from(publisher, 'hex'), signingBytes(body), Buffer.from(signature, 'hex'))) {
    throw new Error('CORE_LOCK_UNTRUSTED')
  }
  return body
}

/** Recheck revocation and release refs at use time, even on local CAS hits. */
export async function resolveCoreLock(signed, { app, cas, publisher, logId, preset, topic = 'packages' }) {
  const { manifest, lock } = verifyCoreLock(structuredClone(signed), { publisher, logId, preset, topic })
  if (app.logId !== logId) throw new Error('CORE_LOG_MISMATCH')
  const actual = { ...await resolve(app, manifest, topic, cas), corePreset: preset }
  if (encode(lock) !== encode(actual)) throw new Error('CORE_GRAPH_CHANGED')
  return actual
}
