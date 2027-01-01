#!/usr/bin/env node
/**
 * Manage chronolog-os's exact npm `@chronolog/*` pins in `package.json`, `package-lock.json`,
 * and `packages/wasm-os/package.json`. Zero `.tgz` tarballs or gitignored vendor folders are needed:
 * both releases (`0.4.1`) and OIDC canaries (`0.4.2-g<shortsha>`) install directly from npm on any machine. To try the OS on
 * a Chronolog that is on this disk: `node ../chronolog/tools/local.ts .`, which leaves the pins as they are.
 *
 *   npm run chronolog:pin -- --from-npm <version>
 *       Pins all `@chronolog/*` packages to exact npm `<version>` and updates `package-lock.json`.
 *   npm run chronolog:check [--allow-dirty] [--allow-canary]
 *       CI/deploy gate: every `@chronolog/*` dependency is an exact npm version matching
 *       `package-lock.json` (registry URL + sha512 integrity), `packages/wasm-os` peerDependencies,
 *       and installed node_modules/@chronolog/<pkg>/provenance.json from ONE clean werg/chronolog commit.
 */

import assert from 'node:assert/strict'
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const ROOT = resolve(import.meta.dirname, '..')
const OS_PACKAGE = join(ROOT, 'packages', 'wasm-os', 'package.json')
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/u

export const PACKAGES: readonly string[] = [
  '@chronolog/peer-session',
  '@chronolog/crypto',
  '@chronolog/derivations',
  '@chronolog/kernel',
  '@chronolog/materializer',
  '@chronolog/protocol',
  '@chronolog/records',
]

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
  const stale = Object.keys(pkgJson.dependencies).filter(name => name.startsWith('@chronolog/') && !PACKAGES.includes(name))
  for (const name of stale) delete pkgJson.dependencies[name]
  for (const name of PACKAGES) pkgJson.dependencies[name] = version
  writeFileSync(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`)

  const os = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  const peerRange = peerRangeFor(version)
  for (const name of PACKAGES) {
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
        for (const name of PACKAGES) lock.packages[''].dependencies[name] = version
      }
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
    }
  }

  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact',
    ...PACKAGES.map(name => `${name}@${version}`)], { cwd: ROOT, stdio: 'inherit' })
}

export function check({ allowDirty = false, allowCanary = false } = {}) {
  const problems: string[] = []
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  const versions = new Set<string>()
  const sources = new Set()
  let dirty = false

  for (const name of PACKAGES) {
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
    if (!existsSync(provPath)) {
      problems.push(`${name}: not installed, or without provenance.json: run npm ci --ignore-scripts`)
      continue
    }
    const prov = JSON.parse(readFileSync(provPath, 'utf8'))
    if (prov.repository !== 'werg/chronolog') problems.push(`${name}: provenance repository ${prov.repository}`)
    if (/^[0-9a-f]{40}$/u.test(prov.source ?? '')) sources.add(prov.source)
    else problems.push(`${name}: provenance names no commit (${prov.source})`)
    if (prov.dirty) {
      dirty = true
      if (!allowDirty) problems.push(`${name}: DIRTY build (not reproducible from a commit)`)
    }
  }

  const expectedVersion = versions.size === 1 ? [...versions][0] : null
  if (!expectedVersion) problems.push(`@chronolog/* packages are not all pinned to one version (${[...versions].join(', ')})`)

  const { peerDependencies = {} } = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  const expectedPeerRange = expectedVersion ? peerRangeFor(expectedVersion) : null
  for (const [name, range] of Object.entries(peerDependencies)) {
    if (PACKAGES.includes(name) && expectedVersion && range !== expectedPeerRange && range !== expectedVersion) {
      problems.push(`${name}: packages/wasm-os asks for ${range}, expected ${expectedPeerRange} (package.json pins ${expectedVersion})`)
    }
  }
  for (const name of Object.keys(pkgJson.dependencies ?? {})) {
    if (name.startsWith('@chronolog/') && !PACKAGES.includes(name)) problems.push(`${name}: unexpected @chronolog/* dependency`)
  }
  for (const key of Object.keys(lock.packages ?? {})) {
    const name = key.replace(/^node_modules\//, '')
    if (key.startsWith('node_modules/@chronolog/') && !PACKAGES.includes(name)) problems.push(`${name}: unexpected @chronolog/* in package-lock.json`)
  }
  if (sources.size > 1) problems.push(`@chronolog/* packages come from multiple commits: ${[...sources].join(', ')}`)
  return { version: expectedVersion, source: sources.size === 1 ? [...sources][0] : null, dirty, problems }
}

/** The programs in the form that can be stopped that this repository commits: only the compiler that made them runs them as they are. */
export function madeForAnother(compiler: string, root = ROOT) {
  return globSync('packages/*/artifacts/*.continuation.json', { cwd: root })
    .filter(file => JSON.parse(readFileSync(join(root, file), 'utf8')).profile.compiler !== compiler)
    .map(file => `${file}: made by another compiler than ${compiler}: run scripts/build-tools-job.ts, build-interactive-apps.ts and build-live-apps.ts`)
    .sort()
}

async function main() {
  const { values } = parseArgs({
    options: {
      'from-npm': { type: 'string' },
      'allow-dirty': { type: 'boolean', default: false },
      'allow-canary': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
    },
  })
  if (values.check) {
    const { version, source, dirty, problems } = check({ allowDirty: values['allow-dirty'], allowCanary: values['allow-canary'] })
    if (problems.length === 0) {
      const { WASM_CONTINUATION_COMPILER } = await import('@chronolog/materializer')
      problems.push(...madeForAnother(WASM_CONTINUATION_COMPILER))
    }
    if (problems.length > 0) {
      console.error(`chronolog pin check FAILED:\n  - ${problems.join('\n  - ')}`)
      process.exit(1)
    }
    console.log(`chronolog pin OK: ${PACKAGES.length} npm packages @${version}${source ? ` (werg/chronolog@${source})` : ''}${dirty ? ' (dirty)' : ''}`)
    return
  }
  assert(values['from-npm'], 'usage: node scripts/chronolog-pin.ts --from-npm <version> | --check [--allow-canary]')
  pinFromNpm(values['from-npm'])
  console.log(`pinned ${PACKAGES.length} @chronolog/* packages to npm @${values['from-npm']}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err.message ?? err)
    process.exit(1)
  })
}
