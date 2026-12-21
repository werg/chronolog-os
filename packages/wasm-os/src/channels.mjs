// SPDX-License-Identifier: MIT
import semver from 'semver'
import { parseCasRef } from '@chronolog/peer-session/kernel'
import { ensurePackages } from './converge.mjs'
import { releaseRevoked } from './release-trust.mjs'

async function chooseRelease(app, topic, name, range) {
  if (!range || semver.valid(range) || !semver.validRange(range)) return { version: range }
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
  return { version, candidate: releases.get(version) }
}

/**
 * @typedef {object} ChannelResolverOptions
 * @property {any} [cas]
 * @property {any[]} [declarations]
 * @property {any} [channels]
 * @property {any} [verifyPublishers]
 */
export function channelResolver(/** @type {ChannelResolverOptions} */ { cas, declarations = [], channels, verifyPublishers }) {
  if (!Array.isArray(declarations)) throw new Error('ENV_CHANNELS_INVALID')
  const policies = new Map()
  for (const item of declarations) {
    if (!item?.name || policies.has(item.name) || !item.logId) throw new Error('ENV_CHANNEL_INVALID')
    policies.set(item.name, item)
  }
  const synced = new Set()
  const resolved = new Map()
  return async spec => {
    if (resolved.has(spec)) return resolved.get(spec)
    const colon = spec.indexOf(':')
    const candidates = colon === -1 ? [...policies.keys()] : [spec.slice(0, colon)]
    const rest = spec.slice(colon + 1)
    const at = rest.lastIndexOf('@')
    const name = at > 0 ? rest.slice(0, at) : rest
    const range = at > 0 ? rest.slice(at + 1) : null
    if (!name || range === '' || !candidates.length) throw new Error('ENV_PKG_SPEC_INVALID:' + spec)
    for (const channel of candidates) {
      const config = policies.get(channel)
      const ch = Object.hasOwn(channels, channel) ? channels[channel] : null
      if (!ch || (policies.size && !config)) throw new Error('ENV_CHANNEL_MISSING:' + channel)
      const app = ch.app ?? ch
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
      const entry = await app.query(topic, { query: 'resolve', arguments: { name, ...(version ? { version } : {}) } })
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
      if ((typeof check === 'string' && entry.publisher !== check) ||
          (typeof check === 'function' && await check(entry) !== true) ||
          (config?.publisher !== undefined && config.publisher !== entry.publisher)) {
        throw new Error('ENV_PUBLISHER_UNTRUSTED:' + channel)
      }
      const quorum = config?.auditQuorum ?? 0
      const trusted = config?.auditors ?? ch.auditors
      if (!Number.isSafeInteger(quorum) || quorum < 0 || (quorum > 0 && !Array.isArray(trusted))) {
        throw new Error('ENV_AUDIT_POLICY_INVALID:' + channel)
      }
      const signers = [...new Set(audits.filter(a => a.verdict === 'approved' && trusted?.includes(a.signer) &&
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
