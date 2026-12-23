// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { createBytesStoreCasMirrorStore, createCasMirrorClient, createCasMirrorHandler } from '@chronolog/peer-session/mirror'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createPackageRegistry, putWasiToolPackage } from '../wasm-os/src/registry.mjs'
import { osSettlement } from '../wasm-os/src/os-browser.mjs'
import { extractZipEntries } from '../wasm-os/src/env.mjs'
import { buildPython } from './python.mjs'
import { presets, publishCore } from './publish.mjs'
import { expectedFiles, jobSources } from '../../scripts/verify-wasi-builds.mjs'
/** @import { Cas } from '../wasm-os/src/shapes.mjs' */

async function localRegistry() {
  const identity = createLogIdentity()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  // The in-process service anchors the trial registry as its notary.
  const genesis = await createLog(host, {
    finality: osSettlement(host.info()),
    creator: identity, creatorAccountId: 'test-publisher',
    domains: [{ domain: 'registry', isDefaultDomain: true, topics: ['packages'] }],
  })
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  await app.sync()
  await createPackageRegistry(app)
  const serve = createCasMirrorHandler({
    store: createBytesStoreCasMirrorStore(new MemoryBytesStore()), allowWrites: true,
  })
  const mirror = createCasMirrorClient('https://trial.invalid', {
    fetch: (url, init) => serve(new Request(url, init)),
  })
  return { app, mirror, close: () => app.close() }
}

export async function assemble(/** @type {Cas} */ cas, /** @type {{ verified: string, python?: string, version: string }} */ { verified, python, version }) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/u.test(version)) throw new Error('CORE_VERSION_REQUIRED')
  const manifest = (await readFile(join(verified, 'SHA256SUMS'), 'utf8')).trim().split('\n')
  if (manifest.length !== expectedFiles.length) throw new Error('CORE_INCOMPLETE_SET')
  const bytes = async (/** @type {string} */ file) => {
    const value = await readFile(join(verified, file))
    const digest = createHash('sha256').update(value).digest('hex')
    if (!manifest.includes(digest + '  ' + file)) throw new Error('CORE_HASH_MISMATCH:' + file)
    return value
  }
  /** @type {import('./publish.mjs').Releases} */
  const releases = {}
  for (const file of expectedFiles.filter(f => f.endsWith('.wasm') && !jobSources.includes(f.slice(0, -5)))) {
    const tool = file.slice(0, -5)
    const wasmBytes = await bytes(file)
    if (!WebAssembly.validate(wasmBytes)) throw new Error('CORE_INVALID_WASM:' + file)
    const lib = tool + '.lib.zip'
    const libFiles = expectedFiles.includes(lib) ? extractZipEntries(await bytes(lib)) : null
    const names = tool === 'tendril-build' ? [tool, 'oxc', 'ast'] : [tool]
    for (const name of names) {
      const { ref } = await putWasiToolPackage(cas, { name, version, wasmBytes, libFiles })
      releases[name] = { version, ref }
    }
  }
  if (python) Object.assign(releases, await buildPython(cas, python))
  return releases
}

if (import.meta.main) {
  const { values } = parseArgs({ options: Object.fromEntries(
    ['verified', 'python', 'version', 'out', 'session', 'presets'].map(k => [k, { type: 'string' }])) })
  const selected = values.presets?.split(',') ?? Object.keys(presets)
  if (!selected.length || selected.some(k => !Object.hasOwn(presets, k))) throw new Error('CORE_PRESET_INVALID')
  const host = values.session ? await (await import(pathToFileURL(resolve(values.session)).href)).openSession() : await localRegistry()
  try {
    const { app, mirror, topic = 'packages' } = values.session ? host.core : host
    if (values.session && (!mirror || app.logId !== host.core.logId || app.publicKeyHex !== host.core.publisher)) {
      throw new Error('CORE_DESTINATION_UNTRUSTED')
    }
    const releases = await assemble(app.cas, /** @type {{ verified: string, python?: string, version: string }} a missing one fails at its first read */ (values))
    const { locks, published, status, settlement } = await publishCore(app, { topic, releases, mirror, selected })
    await mkdir(/** @type {string} mkdir rejects a missing one */ (values.out), { recursive: true })
    for (const [preset, lock] of Object.entries(locks)) {
      await writeFile(join(/** @type {string} mkdir took it */ (values.out), preset + '.json'), JSON.stringify(lock, null, 2) + '\n')
    }
    console.log(JSON.stringify({ local: !values.session, logId: app.logId, published, presets: selected, status }))
    // The releases are usable already; report how the log settles them before the session closes.
    const lost = (await settlement).filter(result => result.status !== 'confirmed')
    for (const result of lost) {
      // `by` and `code` are absent for some outcomes
      const { name, version, status: outcome, by, code } = /** @type {{ name: string, version: string, status: string, by?: string | null, code?: string }} */ (result)
      console.error(outcome === 'taken'
        ? `${name}@${version}: the name is taken by ${by ?? 'another publisher'}, whose claim came first; publish it under another name`
        : `${name}@${version}: ${outcome}${code ? ' (' + code + ')' : ''}`)
    }
    if (lost.length) process.exitCode = 1
  } finally { await host.close?.() }
}
