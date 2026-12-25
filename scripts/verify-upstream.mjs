// SPDX-License-Identifier: MIT
// Exercise a second, clean Chronolog revision without replacing the OS pin.
// Include tracked working tree edits so local checks can run before a commit.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fetchOsImage, IMAGE_DIR, readImageIndex } from './fetch-os-image.mjs'
import { ownedTempDir } from './owned-temp-dir.mjs'

const root = resolve(import.meta.dirname, '..')
const [target, revision = 'HEAD'] = process.argv.slice(2)
assert.ok(target, 'Usage: npm run verify:upstream -- <npm-version|../chronolog> [revision]')
const isNpmVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(target)
const sha = isNpmVersion
  ? null
  : execFileSync('git', ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'],
    { cwd: resolve(target), encoding: 'utf8' }).trim()
if (sha !== null) assert.match(sha, /^[a-f0-9]{40}$/)
const work = ownedTempDir('chronolog-os-compat-')
const node = (...args) => execFileSync(process.execPath, args, {
  cwd: work, stdio: 'inherit', env: { ...process.env, npm_config_ignore_scripts: 'true' },
})
try {
  const paths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  for (const path of paths.split('\0').filter(Boolean)) cpSync(join(root, path), join(work, path))
  // The image's files are fetched, not tracked (scripts/fetch-os-image.mjs): copy them as indexed.
  await fetchOsImage()
  for (const path of Object.keys(readImageIndex().files)) {
    cpSync(join(IMAGE_DIR, path), join(work, 'packages/nix-autoport', path))
  }
  // Some tests list the checkout through Git. Index just the copied inputs,
  // before the comparison build creates any dependencies or generated files.
  execFileSync('git', ['init', '-q'], { cwd: work })
  execFileSync('git', ['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { cwd: work, input: paths })
  if (sha === null) {
    node('scripts/chronolog-pin.mjs', '--from-npm', target)
    node('scripts/chronolog-pin.mjs', '--check', '--allow-canary')
    console.log('Testing published Chronolog packages at', target)
  } else {
    const repo = resolve(target)
    const stage = ownedTempDir('chronolog-upstream-pack-')
    execFileSync('git', ['archive', sha], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] })
    execFileSync('pnpm', ['--dir', repo, 'package:all'], { stdio: 'inherit' })
    const tarballs = [
      `chronolog-peer-session-${sha}.tgz`,
      `chronolog-crypto-${sha}.tgz`,
      `chronolog-datalog-${sha}.tgz`,
      `chronolog-derivations-${sha}.tgz`,
      `chronolog-kernel-${sha}.tgz`,
      `chronolog-materializer-${sha}.tgz`,
      `chronolog-protocol-${sha}.tgz`,
      `chronolog-records-${sha}.tgz`,
    ].map(f => join(repo, 'dist', f))
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', ...tarballs], { cwd: work, stdio: 'inherit' })
    rmSync(stage, { recursive: true, force: true })
    const prov = JSON.parse(readFileSync(join(work, 'node_modules/@chronolog/peer-session/provenance.json'), 'utf8'))
    assert.equal(prov.source, sha)
    console.log('Testing freshly built Chronolog packages at', sha)
  }
  node('scripts/verify-models.mjs')
  for (const group of ['portable', 'chaos']) node('scripts/test-strict.mjs', '--group', group)
  console.log('Verified OS compatibility at', target)
} finally {
  rmSync(work, { recursive: true, force: true })
}
