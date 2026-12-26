// SPDX-License-Identifier: MIT
import { decodePackageNode, parseCasRef } from '@chronolog/peer-session/kernel'
import { ownPublication, publishRegistryPackage } from '../wasm-os/src/registry.mjs'
import { principalOf } from '../wasm-os/src/principal.mjs'
import { signCoreLock } from '../wasm-os/src/core.mjs'
import { releaseRevoked } from '../wasm-os/src/release-trust.mjs'
import { pythonLibraries } from './python.mjs'
/** @import { Cas, Session } from '../wasm-os/src/shapes.mjs' */
/** @import { SignedCoreLock } from '../wasm-os/src/core.mjs' */

/** @typedef {Record<string, { version: string, ref: string }>} Releases by package name */
/** @typedef {Pick<import('@chronolog/peer-session/mirror').CasMirrorClient, 'fetchNode' | 'pushSubgraph'>} Mirror */

export const presets = {
  web: ['js', 'jq', 'rg', 'fd', 'tendril-build', 'oxc', 'ast', 'biome'],
  python: ['cpython', ...pythonLibraries, 'tree-sitter', 'jq', 'ast', 'ruff'],
  data: ['duckdb', 'sqlite3', 'typst', 'resvg', 'dot', 'jq'],
  systems: ['cc', 'llvm', 'wasm-tools', 'tree-sitter', 'jq', 'ast'],
}

// Traverse public links only. Send bounded batches, sharing a visited set
// across packages so aliases do not retransmit large binaries or libraries.
/**
 * @param {Pick<Cas, 'get' | 'getRaw'>} cas
 * @param {Mirror} mirror
 * @param {string[]} refs
 */
export async function mirrorPackages(cas, mirror, refs) {
  if (typeof mirror.fetchNode !== 'function' || typeof mirror.pushSubgraph !== 'function') {
    throw new Error('CORE_MIRROR_CLIENT_REQUIRED')
  }
  const queue = new Set(refs.map(parseCasRef))
  /** @type {{ hash: string, bytes: Uint8Array }[]} */
  let batch = []
  let size = 0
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

export async function publishCore(/** @type {Session} */ app, /** @type {{ releases: Releases, mirror?: Mirror, topic?: string, selected?: string[] }} */ { releases, mirror, topic = 'packages', selected = Object.keys(presets) }) {
  const domain = /** @type {string} an unbound topic has none, and no public log */ (app.session.domainOfTopic(topic))
  if (!app.session.domains.some(d => d.domain === domain && d.privacy?.content === 'public')) throw new Error('CORE_PUBLIC_LOG_REQUIRED')
  const plans = new Map()
  for (const preset of selected) {
    if (!Object.hasOwn(presets, preset)) throw new Error('CORE_PRESET_INVALID')
    /** @type {Record<string, { name: string, version: string }>} */
    const versions = {}
    for (const name of presets[/** @type {keyof typeof presets} checked above */ (preset)]) {
      if (!Object.hasOwn(releases, name)) throw new Error('CORE_PACKAGE_MISSING:' + name)
      versions[name] = { name, version: releases[name].version }
    }
    if (preset === 'python') versions.python3 = versions.cpython
    plans.set(preset, versions)
  }
  await app.sync()
  /** @type {{ name: string, version: string, pkgRef: string, description: string }[]} */
  const pending = []
  /** @type {(() => ReturnType<typeof ownPublication>)[]} */
  const settling = []
  for (const [name, { version, ref }] of Object.entries(releases)) {
    const raw = await app.cas.get(parseCasRef(ref), 'public')
    const pkg = raw && decodePackageNode(raw.bytes)
    if (pkg?.runtime !== 'wasi-proc-v3' || pkg.name !== name || pkg.version !== version) throw new Error('CORE_WRONG_PACKAGE:' + name)
    // This replica's view after the sync: a release it already holds (settled, or an earlier
    // run's own provisional publish) is checked, not published again. A new publish is pending
    // until the log settles its claim (publishRegistryPackage)
    const entry = await app.query(topic, { query: 'resolve', arguments: { name, version } })
    if (!entry) pending.push({ name, version, pkgRef: ref, description: pkg.tool?.description ?? '' })
    else if (entry.pkgRef !== ref || releaseRevoked(entry) || entry.publisher !== principalOf(app.publicKeyHex)) throw new Error('CORE_VERSION_CONFLICT:' + name)
    else settling.push(() => ownPublication(app, { topic, name, version, pkgRef: ref }))
  }
  if (mirror) await mirrorPackages(app.cas, mirror, Object.values(releases).map(p => p.ref))
  // One release after another, each written and voted on before the next. Written all at once, the
  // last of many reach the voters after their time: they are written again, are not here meanwhile,
  // and may be refused as late. This is no wait for finality: the locks name releases that resolve
  // here already, and `settlement` reports, per release, how the log settled its claim.
  const results = []
  for (const own of settling) results.push(await own())
  for (const item of pending) {
    results.push(await publishRegistryPackage(app, { ...item, domain, topic }))
    await app.sync()
  }
  /** @type {Record<string, SignedCoreLock>} */
  const locks = {}
  for (const [preset, versions] of plans) locks[preset] = await signCoreLock(app, { preset: /** @type {keyof typeof presets} */ (preset), versions, topic })
  const claims = results.filter(claim => claim != null) // a release published elsewhere from this key has no claim here
  const settlement = Promise.all(claims.map(claim => claim.settlement.then(result => ({ name: claim.name, version: claim.version, ...result }))))
  return { locks, published: pending.map(p => p.name), status: claims.length ? 'pending' : 'confirmed', settlement }
}
