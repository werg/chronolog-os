// SPDX-License-Identifier: MIT
// Host-side signed presets. The operator supplies the trust anchor separately.
import { signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session/signing'
import { canonicalJson } from './internal/util.ts'
import { ENV_PRESETS, lockEnv } from './env.ts'

import type { CasSource, Session } from './shapes.ts'
import type { ChannelApp } from './channels.ts'
import type { EnvLock, EnvManifest } from './env.ts'
export type CorePreset = keyof typeof ENV_PRESETS
/** The log a preset's releases are read from: a session, or an adapter with only the session's fold (`session`). */
export type CoreApp = Pick<Session, 'logId' | 'caughtUp'> & { cas: CasSource, session: Pick<Session['session'], 'query'>,
   readView?: Session['readView'] }
export type RegistryView = Awaited<ReturnType<Session['readView']>> | null
export type CasMirror = { fetchNode(hash: string): Promise<{ hash: string, bytes: Uint8Array } | null> }
/** What a signed preset pins. The signature covers every field. */
export interface CoreLockBody {
  format: string
  preset: string
  logId: string
  publisher: string
  topic: string
  manifest: EnvManifest
  lock: EnvLock & { corePreset: string }
}
export type SignedCoreLock = CoreLockBody & { signature: string }

const encode = (value: unknown) => canonicalJson(value, 512 * 1024)
const prefix = 'chronolog/core-lock/v1:'
const signingBytes = (body: CoreLockBody) => Buffer.from(prefix + encode(body))
const format = 'chronolog-core-lock/v1'

/** Sign the exact graph resolved from this replica's registry view after a sync. */
export async function signCoreLock(app: Session, { preset, versions, topic = 'packages' }: { preset: CorePreset, versions: Record<string, { name: string, version: string }>, topic?: string }): Promise<SignedCoreLock> {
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

async function resolve(app: CoreApp, manifest: EnvManifest, topic: string, cas: import('./env.ts').LockEnvOptions['cas'], mirror?: CasMirror) {
  // A metadata-only registry replica can still serve a trusted preset.
  // The channel resolver checks publisher and revocation before requesting
  // bytes. ensurePackages verifies the bytes of every node against its hash.
  const sourceCas: CasSource = mirror ? {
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
  let view: RegistryView = null
  const snapshot = async () => typeof app.readView === 'function' ? app.readView() : null
  const source: ChannelApp = {
    logId: app.logId, cas: sourceCas,
    async sync() {
      await app.caughtUp()
      view?.release()
      view = await snapshot()
    },
    async query(name, query) {
      view ??= await snapshot()
      const input = query as Parameters<typeof app.session.query>[1]
      return view ? view.query(name, input) : app.session.query(name, input)
    },
  }
  try {
    return await lockEnv(manifest, { cas, channels: { core: { app: source, topic, exactVersions: true } } })
  } finally {
    (view as RegistryView)?.release() // `source` assigns it
  }
}

/** the anchor the operator supplies */
export type CoreTrust = { publisher: string, logId: string, preset: string, topic?: string }
export function verifyCoreLock(signed: SignedCoreLock | null | undefined, { publisher, logId, preset, topic = 'packages' }: CoreTrust): CoreLockBody {
  const { signature, ...body } = signed ?? ({} as SignedCoreLock)
  if (body.format !== format || !logId || body.logId !== logId || body.topic !== topic ||
      body.preset !== preset || body.publisher !== publisher || !/^[0-9a-f]{3904}$/u.test(publisher) ||
      !/^[0-9a-f]{6618}$/u.test(signature) ||
      !verifyMLDSA65Sync(Buffer.from(publisher, 'hex'), signingBytes(body), Buffer.from(signature, 'hex'))) {
    throw new Error('CORE_LOCK_UNTRUSTED')
  }
  return body
}

export type ResolveCoreLockOptions = CoreTrust & { app: CoreApp, cas: import('./env.ts').LockEnvOptions['cas'], mirror?: CasMirror }
/** Recheck revocation and release refs at use time, even on local CAS hits. */
export async function resolveCoreLock(signed: SignedCoreLock, { app, cas, mirror, publisher, logId, preset, topic = 'packages' }: ResolveCoreLockOptions) {
  const { manifest, lock } = verifyCoreLock(structuredClone(signed), { publisher, logId, preset, topic })
  if (app.logId !== logId) throw new Error('CORE_LOG_MISMATCH')
  const actual = { ...await resolve(app, manifest, topic, cas, mirror), corePreset: preset }
  if (encode(lock) !== encode(actual)) throw new Error('CORE_GRAPH_CHANGED')
  return actual
}
