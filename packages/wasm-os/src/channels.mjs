// SPDX-License-Identifier: MIT
import semver from 'semver'
import { parseCasRef } from '@chronolog/peer-session/kernel'
import { ensurePackages } from './converge.mjs'
import { releaseRevoked } from './release-trust.mjs'
import { principalOf } from './principal.mjs'

/** @import { CasSource, TopicReader } from './shapes.mjs' */
/** @import { RegistryEntry } from './release-trust.mjs' */
/**
 * The log a channel's registry topic is read from: a session, or an adapter over one.
 * @typedef {TopicReader & { logId?: string, sync?(): Promise<unknown>, cas?: CasSource }} ChannelApp
 */
/**
 * What a host offers for a channel name: the registry's log, alone or with how to read it.
 * @typedef {ChannelApp | { app: ChannelApp, topic?: string, exactVersions?: boolean, auditors?: readonly string[] }} Channel `exactVersions`: a spec names an upstream version, never a range
 */
/**
 * A channel as an environment manifest declares it.
 * @typedef {object} ChannelDeclaration
 * @property {string} name
 * @property {string} logId
 * @property {string} [publisher] the only key whose releases it accepts
 * @property {number} [auditQuorum]
 * @property {readonly string[]} [auditors]
 */
/** @typedef {string | ((entry: RegistryEntry) => unknown)} PublisherCheck the publisher's key, or a check that answers true */
/**
 * A release a spec resolved to, as an environment locks it.
 * @typedef {object} ResolvedRelease
 * @property {string} ref
 * @property {string} source the spec
 * @property {string} channel
 * @property {string} version
 * @property {string} publisher
 * @property {string | null} description
 * @property {string} [logId]
 * @property {string} [drvRef]
 * @property {unknown} [schema]
 * @property {string[]} [auditors] who approved it, when the channel asks for a quorum
 */

/** @param {ChannelApp} app @param {string} topic @param {string} name @param {string | null} range
 * @returns {Promise<{ version: string | null, candidate?: RegistryEntry }>} */
async function chooseRelease(app, topic, name, range) {
  if (!range || semver.valid(range) || !semver.validRange(range)) return { version: range }
  /** @type {Map<string, RegistryEntry>} */
  const releases = new Map()
  let after = ''
  for (;;) {
    const rows = await app.query(topic, { query: 'versions', arguments: { name, limit: 100, after } })
    if (!Array.isArray(rows)) throw new Error('ENV_VERSIONS_UNAVAILABLE:' + name)
    for (const row of rows) {
      if (row.name !== name || typeof row.version !== 'string' || row.version <= after) throw new Error('ENV_VERSIONS_INVALID')
      after = row.version
      if (!row.revoked && row.runtime === 'wasi-proc-v3') releases.set(row.version, row)
    }
    if (rows.length < 100) break
  }
  const version = semver.maxSatisfying([...releases.keys()], range)
  return { version, candidate: version === null ? undefined : releases.get(version) }
}

/**
 * @typedef {object} ChannelResolverOptions
 * @property {import('./converge.mjs').DagStore} cas where a release's package is copied to
 * @property {readonly ChannelDeclaration[]} [declarations]
 * @property {Readonly<Record<string, Channel>>} channels
 * @property {Readonly<Record<string, PublisherCheck>>} verifyPublishers
 */
/**
 * @param {ChannelResolverOptions} options
 * @returns {(spec: string) => Promise<ResolvedRelease>}
 */
export function channelResolver({ cas, declarations = [], channels, verifyPublishers }) {
  if (!Array.isArray(declarations)) throw new Error('ENV_CHANNELS_INVALID')
  /** @type {Map<string, ChannelDeclaration>} */
  const policies = new Map()
  for (const item of declarations) {
    if (!item?.name || policies.has(item.name) || !item.logId) throw new Error('ENV_CHANNEL_INVALID')
    policies.set(item.name, item)
  }
  /** @type {Set<ChannelApp>} */
  const synced = new Set()
  /** @type {Map<string, ResolvedRelease>} */
  const resolved = new Map()
  return async spec => {
    const known = resolved.get(spec)
    if (known) return known
    const colon = spec.indexOf(':')
    const candidates = colon === -1 ? [...policies.keys()] : [spec.slice(0, colon)]
    const rest = spec.slice(colon + 1)
    const at = rest.lastIndexOf('@')
    const name = at > 0 ? rest.slice(0, at) : rest
    const range = at > 0 ? rest.slice(at + 1) : null
    if (!name || range === '' || !candidates.length) throw new Error('ENV_PKG_SPEC_INVALID:' + spec)
    for (const channel of candidates) {
      const config = policies.get(channel)
      const offered = Object.hasOwn(channels, channel) ? channels[channel] : null
      if (!offered || (policies.size && !config)) throw new Error('ENV_CHANNEL_MISSING:' + channel)
      const ch = 'app' in offered && offered.app ? offered : { app: /** @type {ChannelApp} */ (offered) }
      const { app } = ch
      const topic = ch.topic ?? 'packages'
      if (config && config.logId !== app.logId) throw new Error('ENV_LOG_MISMATCH:' + channel)
      if (!synced.has(app)) {
        await app.sync?.()
        synced.add(app)
      }
      // Signed presets name exact upstream versions. A PEP 440 version
      // like packaging 25.0 must never become the semver range 25.0.x.
      if (ch.exactVersions && !range) throw new Error('ENV_VERSION_REQUIRED:' + spec)
      const { version, candidate } = ch.exactVersions
        ? { version: range } : await chooseRelease(app, topic, name, range)
      if (range && !version) continue
      const entry = /** @type {RegistryEntry | null} */ (await app.query(topic, { query: 'resolve', arguments: { name, ...(version ? { version } : {}) } }))
      // Never switch channels or change the selected graph between the paged
      // candidate query and the exact lookup that supplies signed metadata.
      if (candidate && (!entry || candidate.pkgRef !== entry.pkgRef || (candidate.drvRef ?? null) !== (entry.drvRef ?? null))) {
        throw new Error('ENV_RELEASE_MISMATCH:' + spec)
      }
      if (!entry) continue
      if (entry.name !== name || (version && version !== entry.version) || entry.runtime !== 'wasi-proc-v3') {
        throw new Error('ENV_RELEASE_MISMATCH:' + spec)
      }
      const audits = (entry.attestations ?? []).filter(a => a.kind === 'audit')
      if (releaseRevoked(entry)) throw new Error('ENV_PACKAGE_REVOKED:' + spec)
      const check = verifyPublishers[channel]
      if ((typeof check === 'string' && entry.publisher !== principalOf(check)) ||
          (typeof check === 'function' && await check(entry) !== true) ||
          (config?.publisher !== undefined && principalOf(config.publisher) !== entry.publisher)) {
        throw new Error('ENV_PUBLISHER_UNTRUSTED:' + channel)
      }
      const quorum = config?.auditQuorum ?? 0
      const trusted = config?.auditors ?? ch.auditors
      if (!Number.isSafeInteger(quorum) || quorum < 0 || (quorum > 0 && !Array.isArray(trusted))) {
        throw new Error('ENV_AUDIT_POLICY_INVALID:' + channel)
      }
      const auditorIds = new Set(trusted?.map(principalOf))
      const signers = [...new Set(audits.filter(a => a.verdict === 'approved' && auditorIds.has(principalOf(a.signer)) &&
        (entry.drvRef ?? null) === (a.drvRef ?? null)).map(a => a.signer))].sort()
      if (signers.length < quorum) throw new Error('ENV_AUDIT_QUORUM:' + spec)
      if (entry.drvRef) parseCasRef(entry.drvRef)
      await ensurePackages(cas, [entry.pkgRef], app.cas)
      const item = {
        ref: entry.pkgRef, source: spec, channel, version: entry.version, publisher: entry.publisher,
        description: entry.description ?? null, ...(app.logId ? { logId: app.logId } : {}),
        ...(entry.drvRef ? { drvRef: entry.drvRef } : {}), ...(entry.describeSchema ? { schema: entry.describeSchema } : {}),
        ...(quorum ? { auditors: signers } : {}),
      }
      resolved.set(spec, item)
      return item
    }
    throw new Error('ENV_PACKAGE_NOT_FOUND:' + spec)
  }
}
