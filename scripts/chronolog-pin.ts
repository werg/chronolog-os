#!/usr/bin/env node
/**
 * Manage chronolog-os's exact npm `@chronolog/*` pins in `package.json`, `package-lock.json`,
 * and `packages/wasm-os/package.json`. Zero `.tgz` tarballs or gitignored vendor folders are needed:
 * both releases (`0.4.1`) and OIDC canaries (`0.4.2-g<shortsha>`) install directly from npm on any machine.
 *
 *   npm run chronolog:pin -- --from-npm <version>
 *       Pins all `@chronolog/*` packages to exact npm `<version>` and updates `package-lock.json`.
 *   npm run chronolog:pin -- --from-local <chronolog repository> [--rev <commit>]
 *       Builds the packages of a commit (HEAD by default) in a clone of its own and installs them into node_modules, to try
 *       the OS on a Chronolog that is not released. The pins stay as they are: `npm ci` goes back to them.
 *   npm run chronolog:check [--allow-dirty] [--allow-canary]
 *       CI/deploy gate: every `@chronolog/*` dependency is an exact npm version matching
 *       `package-lock.json` (registry URL + sha512 integrity), `packages/wasm-os` peerDependencies,
 *       and installed node_modules/@chronolog/<pkg>/provenance.json from ONE clean werg/chronolog commit.
 */

import assert from 'node:assert/strict'
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { existsSync, globSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ownedTempDir } from './owned-temp-dir.ts'

const ROOT = resolve(import.meta.dirname, '..')
const OS_PACKAGE = join(ROOT, 'packages', 'wasm-os', 'package.json')
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/u

export const PACKAGES = Object.freeze({
  '@chronolog/peer-session': { slug: 'chronolog-peer-session', unscoped: 'peer-session' },
  '@chronolog/crypto': { slug: 'chronolog-crypto', unscoped: 'crypto' },
  '@chronolog/datalog': { slug: 'chronolog-datalog', unscoped: 'datalog' },
  '@chronolog/derivations': { slug: 'chronolog-derivations', unscoped: 'derivations' },
  '@chronolog/kernel': { slug: 'chronolog-kernel', unscoped: 'kernel' },
  '@chronolog/materializer': { slug: 'chronolog-materializer', unscoped: 'materializer' },
  '@chronolog/protocol': { slug: 'chronolog-protocol', unscoped: 'protocol' },
  '@chronolog/records': { slug: 'chronolog-records', unscoped: 'records' },
})

function run(cmd: string, args: string[], opts: Partial<ExecFileSyncOptionsWithStringEncoding> = {}) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...opts })
}

export function peerRangeFor(version: string) {
  assert(EXACT_VERSION.test(version), `INVALID_VERSION:${version}`)
  if (!RELEASE_VERSION.test(version)) return version
  const [major] = version.split('.').map(Number)
  return major === 0 ? `>=${version} <1.0.0` : `^${version}`
}

export function pinFromNpm(version: string) {
  assert(EXACT_VERSION.test(version), `INVALID_VERSION:${version}`)
  const pkgPath = join(ROOT, 'package.json')
  const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkgJson.dependencies ??= {}
  const stale = Object.keys(pkgJson.dependencies).filter(name => name.startsWith('@chronolog/') && !(name in PACKAGES))
  for (const name of stale) delete pkgJson.dependencies[name]
  for (const name of Object.keys(PACKAGES)) pkgJson.dependencies[name] = version
  writeFileSync(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`)

  const os = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  const peerRange = peerRangeFor(version)
  for (const name of Object.keys(PACKAGES)) {
    if (os.peerDependencies?.[name]) os.peerDependencies[name] = peerRange
  }
  writeFileSync(OS_PACKAGE, `${JSON.stringify(os, null, 2)}\n`)

  // Force npm to re-resolve @chronolog/* from the registry even when migrating
  // off legacy `file:` tarballs with the same semver.
  const lockPath = join(ROOT, 'package-lock.json')
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (lock.packages) {
      for (const key of Object.keys(lock.packages)) {
        if (key.startsWith('node_modules/@chronolog/')) delete lock.packages[key]
      }
      if (lock.packages['']?.dependencies) {
        for (const name of Object.keys(PACKAGES)) lock.packages[''].dependencies[name] = version
      }
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
    }
  }

  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact',
    ...Object.keys(PACKAGES).map(name => `${name}@${version}`)], { cwd: ROOT, stdio: 'inherit' })
}

/**
 * Installs the packages of the commit `rev` of the Chronolog repository `repo` into `into`, whose package.json and lock
 * stay as they are. Answers the commit.
 */
export function installFromLocal(repo: string, rev = 'HEAD', into = ROOT) {
  const from = resolve(repo)
  const commit = run('git', ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`], { cwd: from }).trim()
  const dir = ownedTempDir('chronolog-local-')
  try {
    run('git', ['clone', '--quiet', '--shared', '--no-checkout', from, dir])
    run('git', ['checkout', '--quiet', '--detach', commit], { cwd: dir })
    run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'], { cwd: dir, stdio: 'inherit' })
    run('node', ['tools/package-standalone.ts', '--all', '--release', '--output', 'artifacts/standalone'], { cwd: dir, stdio: 'inherit' })
    run('node', ['tools/package-peer-session.ts', '--release'], { cwd: dir, stdio: 'inherit' })
    const archives = Object.values(PACKAGES).map(({ slug, unscoped }) => {
      const out = join(dir, 'artifacts', unscoped === 'peer-session' ? unscoped : `standalone/${unscoped}`)
      const made = readdirSync(out).filter(name => name.startsWith(`${slug}-`) && name.endsWith('.tgz'))
      assert.equal(made.length, 1, `${out} has ${made.length} archives`)
      const archive = made[0]
      assert.ok(archive)
      return join(out, archive)
    })
    run('npm', ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', ...archives], { cwd: into, stdio: 'inherit' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const { source } = JSON.parse(readFileSync(join(into, 'node_modules/@chronolog/peer-session/provenance.json'), 'utf8'))
  assert.equal(source, commit, 'the installed packages are of another commit')
  return commit
}

export function check({ allowDirty = false, allowCanary = false } = {}) {
  const problems: string[] = []
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  const versions = new Set<string>()
  const sources = new Set()
  let dirty = false

  for (const name of Object.keys(PACKAGES)) {
    const spec = pkgJson.dependencies?.[name]
    if (typeof spec !== 'string' || !EXACT_VERSION.test(spec)) {
      problems.push(`${name}: package.json must pin an exact npm version (got ${JSON.stringify(spec)})`)
      continue
    }
    if (!allowCanary && !RELEASE_VERSION.test(spec)) {
      problems.push(`${name}: prerelease/canary version ${spec} requires --allow-canary`)
    }
    versions.add(spec)
    const lockEntry = lock.packages?.[`node_modules/${name}`]
    if (!lockEntry) {
      problems.push(`${name}: missing from package-lock.json`)
      continue
    }
    if (lockEntry.version !== spec) problems.push(`${name}: package-lock.json has ${lockEntry.version}, expected ${spec}`)
    if (!/^https:\/\/registry\.npmjs\.org\//u.test(lockEntry.resolved ?? '')) {
      problems.push(`${name}: package-lock.json resolved ${lockEntry.resolved}, expected https://registry.npmjs.org/...`)
    }
    if (!/^sha512-/u.test(lockEntry.integrity ?? '')) problems.push(`${name}: missing sha512 integrity in package-lock.json`)

    const provPath = join(ROOT, 'node_modules', ...name.split('/'), 'provenance.json')
    if (existsSync(provPath)) {
      const prov = JSON.parse(readFileSync(provPath, 'utf8'))
      if (prov.repository !== 'werg/chronolog') problems.push(`${name}: provenance repository ${prov.repository}`)
      if (prov.source) sources.add(prov.source)
      if (prov.dirty) {
        dirty = true
        if (!allowDirty) problems.push(`${name}: DIRTY build (not reproducible from a commit)`)
      }
    }
  }

  const expectedVersion = versions.size === 1 ? [...versions][0] : null
  if (!expectedVersion) problems.push(`@chronolog/* packages are not all pinned to one version (${[...versions].join(', ')})`)

  const { peerDependencies = {} } = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  const expectedPeerRange = expectedVersion ? peerRangeFor(expectedVersion) : null
  for (const [name, range] of Object.entries(peerDependencies)) {
    if (name in PACKAGES && expectedVersion && range !== expectedPeerRange && range !== expectedVersion) {
      problems.push(`${name}: packages/wasm-os asks for ${range}, expected ${expectedPeerRange} (package.json pins ${expectedVersion})`)
    }
  }
  for (const name of Object.keys(pkgJson.dependencies ?? {})) {
    if (name.startsWith('@chronolog/') && !(name in PACKAGES)) problems.push(`${name}: unexpected @chronolog/* dependency`)
  }
  for (const key of Object.keys(lock.packages ?? {})) {
    const name = key.replace(/^node_modules\//, '')
    if (key.startsWith('node_modules/@chronolog/') && !(name in PACKAGES)) problems.push(`${name}: unexpected @chronolog/* in package-lock.json`)
  }
  if (sources.size > 1) problems.push(`@chronolog/* packages come from multiple commits: ${[...sources].join(', ')}`)
  return { version: expectedVersion, source: sources.size === 1 ? [...sources][0] : null, dirty, problems }
}

/**
 * What this repository commits and another Chronolog made: programs in the form that can be stopped, which only the compiler that made them
 * runs as they are, and example proofs, which only the guest that made them verifies.
 */
export function madeForAnother({ compiler, guest }: { compiler: string, guest: string }, root = ROOT) {
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8'))
  const programs = globSync('packages/*/artifacts/*.continuation.json', { cwd: root }).filter(file => read(file).profile.compiler !== compiler)
  const proofs = globSync('tests/fixtures/zk/*.bundle.json', { cwd: root }).filter(file => {
    const { profile, engine, image } = read(file).certificate.proof
    return profile === 'sp1-rv64-wasi/v1' && engine === 'reference' && image !== guest
  })
  return [
    ...programs.map(file => `${file}: made by another compiler than ${compiler}: run scripts/build-tools-job.ts, build-interactive-apps.ts and build-live-apps.ts`),
    ...proofs.map(file => `${file}: proved by another guest than ${guest}: prove its run again`),
  ].sort()
}

async function main() {
  const { values } = parseArgs({
    options: {
      'from-npm': { type: 'string' },
      'from-local': { type: 'string' },
      rev: { type: 'string' },
      'allow-dirty': { type: 'boolean', default: false },
      'allow-canary': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
    },
  })
  if (values.check) {
    const { version, source, dirty, problems } = check({ allowDirty: values['allow-dirty'], allowCanary: values['allow-canary'] })
    if (problems.length === 0) {
      const { WASM_CONTINUATION_COMPILER, WASI_SP1_REFERENCE_VK } = await import('@chronolog/materializer')
      problems.push(...madeForAnother({ compiler: WASM_CONTINUATION_COMPILER, guest: WASI_SP1_REFERENCE_VK }))
    }
    if (problems.length > 0) {
      console.error(`chronolog pin check FAILED:\n  - ${problems.join('\n  - ')}`)
      process.exit(1)
    }
    console.log(`chronolog pin OK: ${Object.keys(PACKAGES).length} npm packages @${version}${source ? ` (werg/chronolog@${source})` : ''}${dirty ? ' (dirty)' : ''}`)
    return
  }
  if (values['from-local']) {
    console.log(`installed @chronolog/* of werg/chronolog@${installFromLocal(values['from-local'], values.rev)}; npm ci goes back to the pins`)
    return
  }
  assert(values['from-npm'], 'usage: node scripts/chronolog-pin.ts --from-npm <version> | --from-local <repository> [--rev <commit>] | --check [--allow-canary]')
  pinFromNpm(values['from-npm'])
  console.log(`pinned ${Object.keys(PACKAGES).length} @chronolog/* packages to npm @${values['from-npm']}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err.message ?? err)
    process.exit(1)
  })
}
