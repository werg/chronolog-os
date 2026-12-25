#!/usr/bin/env node
/**
 * Manage chronolog-os's exact npm `@chronolog/*` pins in `package.json`, `package-lock.json`,
 * and `packages/wasm-os/package.json`. Zero `.tgz` tarballs or gitignored vendor folders are needed:
 * both releases (`0.4.1`) and OIDC canaries (`0.4.2-g<shortsha>`) install directly from npm on any machine.
 *
 *   npm run chronolog:pin -- --from-npm <version>
 *       Pins all `@chronolog/*` packages to exact npm `<version>` and updates `package-lock.json`.
 *   npm run chronolog:check [--allow-dirty] [--allow-canary]
 *       CI/deploy gate: every `@chronolog/*` dependency is an exact npm version matching
 *       `package-lock.json` (registry URL + sha512 integrity), `packages/wasm-os` peerDependencies,
 *       and installed node_modules/@chronolog/<pkg>/provenance.json from ONE clean werg/chronolog commit.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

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

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...opts })
}

export function pinFromNpm(version) {
  assert(EXACT_VERSION.test(version), `INVALID_VERSION:${version}`)
  const pkgPath = join(ROOT, 'package.json')
  const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkgJson.dependencies ??= {}
  const stale = Object.keys(pkgJson.dependencies).filter(name => name.startsWith('@chronolog/') && !(name in PACKAGES))
  for (const name of stale) delete pkgJson.dependencies[name]
  for (const name of Object.keys(PACKAGES)) pkgJson.dependencies[name] = version
  writeFileSync(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`)

  const os = JSON.parse(readFileSync(OS_PACKAGE, 'utf8'))
  for (const name of Object.keys(PACKAGES)) {
    if (os.peerDependencies?.[name]) os.peerDependencies[name] = version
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

export function check({ allowDirty = false, allowCanary = false } = {}) {
  const problems = []
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  const versions = new Set()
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
  for (const [name, range] of Object.entries(peerDependencies)) {
    if (name in PACKAGES && expectedVersion && range !== expectedVersion) {
      problems.push(`${name}: packages/wasm-os asks for ${range}, package.json pins ${expectedVersion}`)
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
    if (problems.length > 0) {
      console.error(`chronolog pin check FAILED:\n  - ${problems.join('\n  - ')}`)
      process.exit(1)
    }
    console.log(`chronolog pin OK: ${Object.keys(PACKAGES).length} npm packages @${version}${source ? ` (werg/chronolog@${source})` : ''}${dirty ? ' (dirty)' : ''}`)
    return
  }
  assert(values['from-npm'], 'usage: node scripts/chronolog-pin.mjs --from-npm <version> | --check [--allow-canary]')
  pinFromNpm(values['from-npm'])
  console.log(`pinned ${Object.keys(PACKAGES).length} @chronolog/* packages to npm @${values['from-npm']}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err.message ?? err)
    process.exit(1)
  })
}
