#!/usr/bin/env node
/**
 * Manage chronolog-os's pinned `@chronolog/*` dependencies as vendored, provenance-checked tarballs
 * in `vendor/chronolog/` (committed), so `npm ci` works anywhere: Docker, CI, deploy hosts. No
 * sibling `../chronolog` checkout and no registry credentials are needed.
 *
 *   npm run chronolog:pin -- --from-local ../chronolog [--rev <commit>] [--allow-dirty]
 *       Builds every package from a clean detached worktree of <commit> (default: HEAD), so the
 *       tarballs are reproducible from that commit. --allow-dirty instead packs the checkout's
 *       uncommitted state (local experiments only: `--check` rejects it).
 *   npm run chronolog:pin -- --from-npm <version>
 *       Vendors published releases (all packages at one version).
 *   npm run chronolog:check
 *       CI/deploy gate: every dependency resolves inside the repo, matches PIN.json (sha256),
 *       carries werg/chronolog provenance from ONE clean source commit.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { ownedTempDir } from './owned-temp-dir.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const VENDOR = join(ROOT, 'vendor', 'chronolog')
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
  '@chronolog/peer-session': { slug: 'chronolog-peer-session', out: 'artifacts/peer-session' },
  '@chronolog/crypto': { slug: 'chronolog-crypto', out: 'artifacts/standalone/crypto' },
  '@chronolog/datalog': { slug: 'chronolog-datalog', out: 'artifacts/standalone/datalog' },
  '@chronolog/derivations': { slug: 'chronolog-derivations', out: 'artifacts/standalone/derivations' },
  '@chronolog/kernel': { slug: 'chronolog-kernel', out: 'artifacts/standalone/kernel' },
  '@chronolog/materializer': { slug: 'chronolog-materializer', out: 'artifacts/standalone/materializer' },
  '@chronolog/protocol': { slug: 'chronolog-protocol', out: 'artifacts/standalone/protocol' },
  '@chronolog/records': { slug: 'chronolog-records', out: 'artifacts/standalone/records' },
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

function vendor(sources) {
  mkdirSync(VENDOR, { recursive: true })
  for (const f of readdirSync(VENDOR)) if (f.endsWith('.tgz')) rmSync(join(VENDOR, f))
  const pin = { format: 'chronolog-os-pin/v1', packages: {} }
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  // A Chronolog package left out of PACKAGES is no longer vendored: drop it with its tarball.
  const stale = Object.keys(pkgJson.dependencies ?? {}).filter(name => name.startsWith('@chronolog/') && !(name in PACKAGES))
  for (const name of stale) delete pkgJson.dependencies[name]
  for (const [name, src] of Object.entries(sources)) {
    const info = inspectTarball(src)
    assert.equal(info.pkg.name, name, `UNEXPECTED_PACKAGE_NAME:${info.pkg.name}`)
    const file = `${PACKAGES[name].slug}-${info.pkg.version}.tgz`
    copyFileSync(src, join(VENDOR, file))
    pin.packages[name] = {
      file,
      version: info.pkg.version,
      sha256: info.sha256,
      source: info.provenance?.source ?? null,
      dirty: info.provenance?.dirty ?? null,
    }
    pkgJson.dependencies[name] = `file:${relative(ROOT, join(VENDOR, file))}`
  }
  const sourcesSeen = new Set(Object.values(pin.packages).map(p => p.source))
  pin.source = sourcesSeen.size === 1 ? [...sourcesSeen][0] : null
  pin.dirty = Object.values(pin.packages).some(p => p.dirty)
  writeFileSync(PIN_PATH, `${JSON.stringify(pin, null, 2)}\n`)
  writeFileSync(join(ROOT, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`)
  const os = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  for (const name of Object.keys(PACKAGES)) if (os.peerDependencies?.[name]) os.peerDependencies[name] = pin.packages[name].version
  writeFileSync(OS_PACKAGE, `${JSON.stringify(os, null, 2)}\n`)
  // Clear stale sha512 integrity hashes for re-vendored local tarballs (same filename on re-build)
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

export function check({ allowDirty = false } = {}) {
  const problems = []
  assert(existsSync(PIN_PATH), 'PIN_MISSING: run npm run chronolog:pin')
  const pin = JSON.parse(readFileSync(PIN_PATH, 'utf8'))
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  for (const name of Object.keys(PACKAGES)) {
    const entry = pin.packages[name]
    const spec = pkgJson.dependencies?.[name]
    if (!entry) { problems.push(`${name}: not pinned`); continue }
    const expectSpec = `file:vendor/chronolog/${entry.file}`
    if (spec !== expectSpec) problems.push(`${name}: package.json has ${spec}, expected ${expectSpec}`)
    const resolved = lock.packages?.[`node_modules/${name}`]?.resolved
    if (resolved !== expectSpec) problems.push(`${name}: package-lock resolves ${resolved}`)
    const path = join(VENDOR, entry.file)
    if (!existsSync(path)) { problems.push(`${name}: ${entry.file} missing`); continue }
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
  for (const file of readdirSync(VENDOR).filter(f => f.endsWith('.tgz'))) {
    if (!Object.values(pin.packages).some(entry => entry.file === file)) problems.push(`vendor/chronolog/${file}: not in PIN.json`)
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
      check: { type: 'boolean', default: false },
    },
  })
  if (values.check) {
    const { pin, problems } = check({ allowDirty: values['allow-dirty'] })
    if (problems.length > 0) {
      console.error(`chronolog pin check FAILED:\n  - ${problems.join('\n  - ')}`)
      process.exit(1)
    }
    console.log(`chronolog pin OK: ${Object.keys(pin.packages).length} packages from werg/chronolog@${pin.source}${pin.dirty ? ' (dirty)' : ''}`)
    return
  }
  let sources = {}
  if (values['from-npm']) {
    const tmp = ownedTempDir('chronolog-npm-')
    try {
      for (const name of Object.keys(PACKAGES)) {
        const file = /** @type {string} */ (run('npm', ['pack', `${name}@${values['from-npm']}`, '--silent'], { cwd: tmp }).trim().split('\n').pop())
        sources[name] = join(tmp, file)
      }
      const pin = vendor(sources)
      console.log(`pinned ${Object.keys(pin.packages).length} packages from npm @${values['from-npm']}`)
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
