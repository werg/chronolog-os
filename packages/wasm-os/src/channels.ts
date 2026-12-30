// SPDX-License-Identifier: MIT
import semver from 'semver'
import { parseCasRef } from '@chronolog/peer-session/kernel'
import { ensurePackages } from './converge.ts'
import { releaseRevoked } from './release-trust.ts'
import { principalOf } from './principal.ts'

import type { CasSource, TopicReader } from './shapes.ts'
import type { RegistryEntry } from './release-trust.ts'
/** The log a channel's registry topic is read from: a session, or an adapter over one. */
export type ChannelApp = TopicReader & { logId?: string, sync?(): Promise<unknown>, cas?: CasSource }
/**
 * What a host offers for a channel name: the registry's log, alone or with how to read it.
 * `exactVersions`: a spec names an upstream version, never a range
 */
export type Channel = ChannelApp | { app: ChannelApp, topic?: string, exactVersions?: boolean, auditors?: readonly string[] }
/** A channel as an environment manifest declares it. */
export interface ChannelDeclaration {
  name: string
  logId: string
  publisher?: string // the only key whose releases it accepts
  auditQuorum?: number
  auditors?: readonly string[]
}
/** the publisher's key, or a check that answers true */
export type PublisherCheck = string | ((entry: RegistryEntry) => unknown)
/** A release a spec resolved to, as an environment locks it. */
export interface ResolvedRelease {
  ref: string
  source: string // the spec
  channel: string
  version: string
  publisher: string
  description: string | null
  logId?: string
  drvRef?: string
  schema?: unknown
  auditors?: string[] // who approved it, when the channel asks for a quorum
}

async function chooseRelease(app: ChannelApp, topic: string, name: string, range: string | null): Promise<{ version: string | null, candidate?: RegistryEntry }> {
  if (!range || semver.valid(range) || !semver.validRange(range)) return { version: range }
  const releases: Map<string, RegistryEntry> = new Map()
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

export interface ChannelResolverOptions {
  cas: import('./converge.ts').DagStore // where a release's package is copied to
  declarations?: readonly ChannelDeclaration[]
  channels: Readonly<Record<string, Channel>>
  verifyPublishers: Readonly<Record<string, PublisherCheck>>
}
export function channelResolver({ cas, declarations = [], channels, verifyPublishers }: ChannelResolverOptions): (spec: string) => Promise<ResolvedRelease> {
  if (!Array.isArray(declarations)) throw new Error('ENV_CHANNELS_INVALID')
  const policies: Map<string, ChannelDeclaration> = new Map()
  for (const item of declarations) {
    if (!item?.name || policies.has(item.name) || !item.logId) throw new Error('ENV_CHANNEL_INVALID')
    policies.set(item.name, item)
  }
  const synced: Set<ChannelApp> = new Set()
  const resolved: Map<string, ResolvedRelease> = new Map()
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
      const ch = 'app' in offered && offered.app ? offered : { app: (offered as ChannelApp) }
      const { app } = ch
      const topic = ch.topic ?? 'packages'
      if (config && config.logId !== app.logId) throw new Error('ENV_LOG_MISMATCH:' + channel)
      if (!synced.has(app)) {
        const catchable = app as ChannelApp & { caughtUp?: () => Promise<void> }
        await (typeof catchable.caughtUp === 'function' ? catchable.caughtUp() : app.sync?.())
        synced.add(app)
      }
      // Signed presets name exact upstream versions. A PEP 440 version
      // like packaging 25.0 must never become the semver range 25.0.x.
      if (ch.exactVersions && !range) throw new Error('ENV_VERSION_REQUIRED:' + spec)
      const { version, candidate } = ch.exactVersions
        ? { version: range } : await chooseRelease(app, topic, name, range)
      if (range && !version) continue
      const entry = (await app.query(topic, { query: 'resolve', arguments: { name, ...(version ? { version } : {}) } }) as RegistryEntry | null)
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
