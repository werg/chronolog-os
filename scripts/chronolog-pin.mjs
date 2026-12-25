#!/usr/bin/env node
/**
 * Manage chronolog-os's pinned `@chronolog/*` dependencies via `vendor/chronolog/PIN.json`
 * (committed, with exact npm URLs + SHA-256 digests) and gitignored `vendor/chronolog/external/`
 * tarballs fetched on demand by `scripts/fetch-chronolog.mjs`. Zero `.tgz` blobs are committed
 * to git.
 *
 *   npm run chronolog:pin -- --from-local ../chronolog [--rev <commit>] [--allow-dirty]
 *       Builds every package from a clean detached worktree of <commit> (default: HEAD) into
 *       gitignored `vendor/chronolog/external/`. Local pins carry `url: null` so `--check`
 *       refuses committing them as a release without `--allow-dirty`.
 *   npm run chronolog:pin -- --from-npm <version>
 *       Pins published npm releases (all packages at one version) with their registry URLs and
 *       SHA-256 digests in PIN.json, caching tarballs in ~/.cache/chronolog-os-artifacts/.
 *   npm run chronolog:fetch
 *       Fetches the tarballs pinned in PIN.json into `vendor/chronolog/external/`, verified by
 *       SHA-256.
 *   npm run chronolog:check
 *       CI/deploy gate: every dependency resolves inside `vendor/chronolog/external/`, matches
 *       PIN.json (sha256 + https url), and carries werg/chronolog provenance from ONE clean commit.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { cacheDir } from './fetch-chronolog.mjs'
import { ownedTempDir } from './owned-temp-dir.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const VENDOR = join(ROOT, 'vendor', 'chronolog')
const EXTERNAL = join(VENDOR, 'external')
const PIN_PATH = join(VENDOR, 'PIN.json')
// The published OS runs on the version it was tested with and no other: a patch of Chronolog may change
// what both sides of an operation agree on
const OS_PACKAGE = join(ROOT, 'packages', 'wasm-os', 'package.json')

/**
 * npm name -> where chronolog's packaging tools emit it (relative to the chronolog checkout). Signing
 * and the signed-record codec ship in peer-session (`@chronolog/peer-session/signing`); Chronolog
 * builds no separate authority archive.
 */
export const PACKAGES = Object.freeze({
  '@chronolog/peer-session': { slug: 'chronolog-peer-session', unscoped: 'peer-session', out: 'artifacts/peer-session' },
  '@chronolog/crypto': { slug: 'chronolog-crypto', unscoped: 'crypto', out: 'artifacts/standalone/crypto' },
  '@chronolog/datalog': { slug: 'chronolog-datalog', unscoped: 'datalog', out: 'artifacts/standalone/datalog' },
  '@chronolog/derivations': { slug: 'chronolog-derivations', unscoped: 'derivations', out: 'artifacts/standalone/derivations' },
  '@chronolog/kernel': { slug: 'chronolog-kernel', unscoped: 'kernel', out: 'artifacts/standalone/kernel' },
  '@chronolog/materializer': { slug: 'chronolog-materializer', unscoped: 'materializer', out: 'artifacts/standalone/materializer' },
  '@chronolog/protocol': { slug: 'chronolog-protocol', unscoped: 'protocol', out: 'artifacts/standalone/protocol' },
  '@chronolog/records': { slug: 'chronolog-records', unscoped: 'records', out: 'artifacts/standalone/records' },
})

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Minimal ustar reader (regular files only) for package.json + provenance.json. */
function tarEntries(tgz) {
  const tar = gunzipSync(tgz, { maxOutputLength: 256 * 1024 * 1024 })
  const files = new Map()
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512)
    if (h.every(b => b === 0)) break
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '')
    const size = parseInt(str(124, 136).trim() || '0', 8)
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '')
    const type = str(156, 157)
    off += 512
    if (type === '' || type === '0') files.set(name, tar.subarray(off, off + size))
    off += Math.ceil(size / 512) * 512
  }
  return files
}

export function inspectTarball(path) {
  const bytes = readFileSync(path)
  const files = tarEntries(bytes)
  const pkg = files.get('package/package.json')
  assert(pkg, `TARBALL_MISSING_PACKAGE_JSON:${path}`)
  const prov = files.get('package/provenance.json')
  return {
    sha256: sha256(bytes),
    pkg: JSON.parse(pkg.toString('utf8')),
    provenance: prov ? JSON.parse(prov.toString('utf8')) : null,
  }
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...opts })
}

function buildFromLocal(chronologDir, /** @type {{ rev?: any, allowDirty?: any }} */ { rev, allowDirty }) {
  const repo = resolve(chronologDir)
  if (allowDirty) {
    for (const [script, extra] of [['tools/package-standalone.mjs', ['--all', '--output', 'artifacts/standalone']], ['tools/package-peer-session.mjs', []]]) {
      run('node', [script, ...extra, '--allow-dirty'], { cwd: repo, stdio: 'inherit' })
    }
    return { dir: repo, cleanup: () => {} }
  }
  const commit = run('git', ['rev-parse', '--verify', `${rev}^{commit}`], { cwd: repo }).trim()
  const wt = ownedTempDir('chronolog-pin-')
  run('git', ['worktree', 'add', '--detach', wt, commit], { cwd: repo })
  const cleanup = () => {
    try { run('git', ['worktree', 'remove', '--force', wt], { cwd: repo }) } catch { rmSync(wt, { recursive: true, force: true }) }
  }
  try {
    run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'], { cwd: wt, stdio: 'inherit' })
    run('node', ['tools/package-standalone.mjs', '--all', '--release', '--output', 'artifacts/standalone'], { cwd: wt, stdio: 'inherit' })
    run('node', ['tools/package-peer-session.mjs', '--release'], { cwd: wt, stdio: 'inherit' })
  } catch (err) {
    cleanup()
    throw err
  }
  return { dir: wt, commit, cleanup }
}

function newestTarball(dir, slug, commit) {
  const want = commit ? `${slug}-${commit.slice(0, 8)}` : slug
  const files = readdirSync(dir).filter(f => f.startsWith(want) && f.endsWith('.tgz'))
  assert(files.length > 0, `NO_TARBALL:${dir}/${want}*`)
  // Dirty builds of the same commit end in `-dirty.tgz`; prefer the exact clean name.
  files.sort((a, b) => Number(a.includes('-dirty')) - Number(b.includes('-dirty')) || b.localeCompare(a))
  return join(dir, files[0])
}

function vendor(sources, urls = {}) {
  mkdirSync(EXTERNAL, { recursive: true })
  // Remove any legacy tracked tarballs in vendor/chronolog/ and stale files in external/
  for (const f of readdirSync(VENDOR)) if (f.endsWith('.tgz')) rmSync(join(VENDOR, f))
  for (const f of readdirSync(EXTERNAL)) if (f.endsWith('.tgz')) rmSync(join(EXTERNAL, f))
  const pin = { format: 'chronolog-os-pin/v2', packages: {} }
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  // A Chronolog package left out of PACKAGES is no longer pinned: drop it.
  const stale = Object.keys(pkgJson.dependencies ?? {}).filter(name => name.startsWith('@chronolog/') && !(name in PACKAGES))
  for (const name of stale) delete pkgJson.dependencies[name]
  const cache = cacheDir()
  mkdirSync(cache, { recursive: true })
  for (const [name, src] of Object.entries(sources)) {
    const info = inspectTarball(src)
    assert.equal(info.pkg.name, name, `UNEXPECTED_PACKAGE_NAME:${info.pkg.name}`)
    const file = `${PACKAGES[name].slug}-${info.pkg.version}.tgz`
    const dest = join(EXTERNAL, file)
    copyFileSync(src, dest)
    const cached = join(cache, `${info.sha256}.tgz`)
    if (!existsSync(cached)) copyFileSync(dest, cached)
    pin.packages[name] = {
      file,
      version: info.pkg.version,
      sha256: info.sha256,
      url: urls[name] ?? null,
      source: info.provenance?.source ?? null,
      dirty: info.provenance?.dirty ?? null,
    }
    pkgJson.dependencies[name] = `file:${relative(ROOT, dest).replaceAll('\\', '/')}`
  }
  const sourcesSeen = new Set(Object.values(pin.packages).map(p => p.source))
  pin.source = sourcesSeen.size === 1 ? [...sourcesSeen][0] : null
  pin.dirty = Object.values(pin.packages).some(p => p.dirty)
  writeFileSync(PIN_PATH, `${JSON.stringify(pin, null, 2)}\n`)
  writeFileSync(join(ROOT, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`)
  const os = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  for (const name of Object.keys(PACKAGES)) if (os.peerDependencies?.[name]) os.peerDependencies[name] = pin.packages[name].version
  writeFileSync(OS_PACKAGE, `${JSON.stringify(os, null, 2)}\n`)
  // Clear stale sha512 integrity hashes for re-pinned local tarballs (same filename on re-build)
  const lockPath = join(ROOT, 'package-lock.json')
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (lock.packages) {
      for (const name of [...Object.keys(PACKAGES), ...stale]) delete lock.packages[`node_modules/${name}`]
    }
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
  }
  run('npm', ['install', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' })
  return pin
}

export function check({ allowDirty = false, allowLocal = false } = {}) {
  const problems = []
  assert(existsSync(PIN_PATH), 'PIN_MISSING: run npm run chronolog:pin')
  const pin = JSON.parse(readFileSync(PIN_PATH, 'utf8'))
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  for (const file of readdirSync(VENDOR).filter(f => f.endsWith('.tgz'))) {
    problems.push(`vendor/chronolog/${file}: tracked tarball should live in gitignored vendor/chronolog/external/`)
  }
  for (const name of Object.keys(PACKAGES)) {
    const entry = pin.packages[name]
    const spec = pkgJson.dependencies?.[name]
    if (!entry) { problems.push(`${name}: not pinned`); continue }
    const expectSpec = `file:vendor/chronolog/external/${entry.file}`
    if (spec !== expectSpec) problems.push(`${name}: package.json has ${spec}, expected ${expectSpec}`)
    const resolved = lock.packages?.[`node_modules/${name}`]?.resolved
    if (resolved !== expectSpec) problems.push(`${name}: package-lock resolves ${resolved}`)
    if (!allowDirty && !allowLocal && !/^https:\/\//u.test(entry.url ?? '')) {
      problems.push(`${name}: PIN.json has no https download url (local pin; run --from-npm <version> before committing)`)
    }
    const path = join(EXTERNAL, entry.file)
    if (!existsSync(path)) { problems.push(`${name}: vendor/chronolog/external/${entry.file} missing (run: npm run chronolog:fetch)`); continue }
    const info = inspectTarball(path)
    if (info.sha256 !== entry.sha256) problems.push(`${name}: sha256 mismatch`)
    if (info.provenance) {
      if (info.provenance.repository !== 'werg/chronolog') problems.push(`${name}: provenance repository ${info.provenance.repository}`)
      if (info.provenance.source !== pin.source) problems.push(`${name}: built from ${info.provenance.source}, pin is ${pin.source}`)
      if (info.provenance.dirty && !allowDirty) problems.push(`${name}: DIRTY build (not reproducible from a commit)`)
    }
  }
  const { peerDependencies = {} } = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  for (const [name, range] of Object.entries(peerDependencies)) {
    const pinned = pin.packages[name]?.version
    if (pinned !== undefined && range !== pinned) problems.push(`${name}: packages/wasm-os asks for ${range}, the pin is ${pinned}`)
  }
  // Nothing Chronolog resolves outside the pinned set (a package Chronolog stopped shipping stays out).
  for (const name of Object.keys(pin.packages)) if (!(name in PACKAGES)) problems.push(`${name}: in PIN.json but not a pinned package`)
  for (const name of Object.keys(pkgJson.dependencies ?? {})) {
    if (name.startsWith('@chronolog/') && !(name in PACKAGES)) problems.push(`${name}: package.json depends on a package that is not pinned`)
  }
  for (const key of Object.keys(lock.packages ?? {})) {
    const name = key.replace(/^node_modules\//, '')
    if (key.startsWith('node_modules/@chronolog/') && !(name in PACKAGES)) problems.push(`${name}: package-lock installs a package that is not pinned`)
  }
  if (existsSync(EXTERNAL)) {
    for (const file of readdirSync(EXTERNAL).filter(f => f.endsWith('.tgz'))) {
      if (!Object.values(pin.packages).some(entry => entry.file === file)) problems.push(`vendor/chronolog/external/${file}: not in PIN.json`)
    }
  }
  if (!pin.source) problems.push('packages are not all built from one chronolog commit')
  return { pin, problems }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'from-local': { type: 'string' },
      'from-npm': { type: 'string' },
      rev: { type: 'string', default: 'HEAD' },
      'allow-dirty': { type: 'boolean', default: false },
      'allow-local': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
    },
  })
  if (values.check) {
    const { pin, problems } = check({ allowDirty: values['allow-dirty'], allowLocal: values['allow-local'] })
    if (problems.length > 0) {
      console.error(`chronolog pin check FAILED:\n  - ${problems.join('\n  - ')}`)
      process.exit(1)
    }
    console.log(`chronolog pin OK: ${Object.keys(pin.packages).length} packages from werg/chronolog@${pin.source}${pin.dirty ? ' (dirty)' : ''}`)
    return
  }
  let sources = {}
  if (values['from-npm']) {
    const version = values['from-npm']
    const tmp = ownedTempDir('chronolog-npm-')
    const urls = {}
    try {
      for (const [name, spec] of Object.entries(PACKAGES)) {
        const url = `https://registry.npmjs.org/${name}/-/${spec.unscoped}-${version}.tgz`
        const response = await fetch(url, { redirect: 'follow' })
        assert(response.ok, `NPM_FETCH_FAILED:${url} (${response.status})`)
        const dest = join(tmp, `${spec.slug}-${version}.tgz`)
        writeFileSync(dest, new Uint8Array(await response.arrayBuffer()))
        sources[name] = dest
        urls[name] = url
      }
      const pin = vendor(sources, urls)
      console.log(`pinned ${Object.keys(pin.packages).length} packages from npm @${version}`)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
    return
  }
  assert(values['from-local'], 'usage: --from-local <chronolog-dir> [--rev <commit>] [--allow-dirty] | --from-npm <version> | --check')
  const build = buildFromLocal(values['from-local'], { rev: values.rev, allowDirty: values['allow-dirty'] })
  try {
    for (const [name, spec] of Object.entries(PACKAGES)) {
      sources[name] = newestTarball(join(build.dir, spec.out), spec.slug, build.commit)
    }
    const pin = vendor(sources)
    console.log(`pinned ${Object.keys(pin.packages).length} packages from werg/chronolog@${pin.source}${pin.dirty ? ' (DIRTY: not deployable)' : ''}`)
  } finally {
    build.cleanup()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err.message ?? err)
    process.exit(1)
  })
}
