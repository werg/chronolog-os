// SPDX-License-Identifier: MIT
import { decodePackageNode, parseCasRef } from '@chronolog/peer-session/kernel'
import { publishRegistryPackage, settleOwnRelease } from '../wasm-os/src/registry.mjs'
import { signCoreLock } from '../wasm-os/src/core.mjs'
import { pythonLibraries } from './python.mjs'

export const presets = {
  web: ['js', 'jq', 'rg', 'fd', 'tendril-build', 'oxc', 'ast', 'biome'],
  python: ['cpython', ...pythonLibraries, 'tree-sitter', 'jq', 'ast', 'ruff'],
  data: ['duckdb', 'sqlite3', 'typst', 'resvg', 'dot', 'jq'],
  systems: ['cc', 'llvm', 'wasm-tools', 'tree-sitter', 'jq', 'ast'],
}

// Traverse public links only. Send bounded batches, sharing a visited set
// across packages so aliases do not retransmit large binaries or libraries.
export async function mirrorPackages(cas, mirror, refs) {
  if (typeof mirror.fetchNode !== 'function' || typeof mirror.pushSubgraph !== 'function') {
    throw new Error('CORE_MIRROR_CLIENT_REQUIRED')
  }
  const queue = new Set(refs.map(parseCasRef))
  let batch = [], size = 0
  async function flush() {
    if (batch.length && !await mirror.pushSubgraph(batch[0].hash, batch)) throw new Error('CORE_MIRROR_REFUSED')
    // An accepted upload is insufficient evidence that a reader can
    // retrieve every descendant. Bound concurrent reads and retain only
    // one batch until its bytes have been checked.
    for (let i = 0; i < batch.length; i += 16) {
      await Promise.all(batch.slice(i, i + 16).map(async ({ hash, bytes }) => {
        const node = await mirror.fetchNode(hash)
        if (node?.hash !== hash || !(node.bytes instanceof Uint8Array) || Buffer.compare(bytes, node.bytes) !== 0) {
          throw new Error('CORE_MIRROR_READBACK_FAILED:' + hash)
        }
      }))
    }
    batch = []
    size = 0
  }
  for (const hash of queue) {
    const node = await cas.get(hash, 'public')
    if (!node) throw new Error('CORE_PUBLIC_NODE_MISSING')
    for (const link of node.links) queue.add(link)
    const bytes = await cas.getRaw(hash, 'public')
    if (!bytes) throw new Error('CORE_PUBLIC_NODE_MISSING')
    if (batch.length >= 512 || size + bytes.byteLength > 6 * 1024 * 1024) await flush()
    batch.push({ hash, bytes })
    size += bytes.byteLength
  }
  await flush()
  return queue.size
}

export async function publishCore(app, { releases, mirror, topic = 'packages', selected = Object.keys(presets) }) {
  const domain = app.session.domainOfTopic(topic)
  if (!app.session.domains.some(d => d.domain === domain && d.label === 'public')) throw new Error('CORE_PUBLIC_LOG_REQUIRED')
  const plans = new Map()
  for (const preset of selected) {
    if (!Object.hasOwn(presets, preset)) throw new Error('CORE_PRESET_INVALID')
    const versions = {}
    for (const name of presets[preset]) {
      if (!Object.hasOwn(releases, name)) throw new Error('CORE_PACKAGE_MISSING:' + name)
      versions[name] = { name, version: releases[name].version }
    }
    if (preset === 'python') versions.python3 = versions.cpython
    plans.set(preset, versions)
  }
  await app.sync()
  const pending = []
  const settling = []
  for (const [name, { version, ref }] of Object.entries(releases)) {
    const raw = await app.cas.get(parseCasRef(ref), 'public')
    const pkg = raw && decodePackageNode(raw.bytes)
    if (pkg?.runtime !== 'wasi-proc-v3' || pkg.name !== name || pkg.version !== version) throw new Error('CORE_WRONG_PACKAGE:' + name)
    // This replica's view after the sync: a release it already holds (settled, or an earlier
    // run's own provisional publish) is checked, not published again. A new publish waits for the
    // log to settle its claim (publishRegistryPackage)
    const entry = await app.query(topic, { query: 'resolve', arguments: { name, version } })
    if (!entry) pending.push({ name, version, pkgRef: ref, description: pkg.tool?.description ?? '' })
    else if (entry.pkgRef !== ref || entry.revoked || entry.publisher !== app.publicKeyHex ||
        entry.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked')) throw new Error('CORE_VERSION_CONFLICT:' + name)
    else settling.push(() => settleOwnRelease(app, { topic, name, version, pkgRef: ref }))
  }
  if (mirror) await mirrorPackages(app.cas, mirror, Object.values(releases).map(p => p.ref))
  // Submit every release at once and wait for their settlement together (and for this device's
  // own earlier publishes still settling), not once per package
  const results = await Promise.allSettled([...settling.map(settle => settle()), ...pending.map(item => publishRegistryPackage(app, { ...item, domain, topic }))])
  const failed = results.find(r => r.status === 'rejected')
  if (failed) throw failed.reason
  const locks = {}
  for (const [preset, versions] of plans) locks[preset] = await signCoreLock(app, { preset, versions, topic })
  return { locks, published: pending.map(p => p.name) }
}
