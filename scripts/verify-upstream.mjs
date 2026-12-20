// SPDX-License-Identifier: MIT
// Exercise a second, clean Chronolog revision without replacing the OS pin.
// Include tracked working tree edits so local checks can run before a commit.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fetchOsImage, IMAGE_DIR, readImageIndex } from './fetch-os-image.mjs'

const root = resolve(import.meta.dirname, '..')
const [checkout, revision = 'HEAD'] = process.argv.slice(2)
assert.ok(checkout, 'Usage: npm run verify:upstream -- ../chronolog [revision]')
const repo = resolve(checkout)
const sha = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'],
  { cwd: repo, encoding: 'utf8' }).trim()
assert.match(sha, /^[a-f0-9]{40}$/)
const work = mkdtempSync(join(tmpdir(), 'chronolog-os-compat-'))
const node = (...args) => execFileSync(process.execPath, args, {
  cwd: work, stdio: 'inherit', env: { ...process.env, npm_config_ignore_scripts: 'true' },
})
try {
  const paths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  for (const path of paths.split('\0').filter(Boolean)) cpSync(join(root, path), join(work, path))
  // The image's files are fetched, not tracked (scripts/fetch-os-image.mjs): copy them as indexed.
  await fetchOsImage()
  const image = readImageIndex()
  for (const path of Object.keys(image?.files ?? {})) {
    cpSync(join(IMAGE_DIR, path), join(work, 'packages/nix-autoport', path))
  }
  // The conflict marker check uses the Git index. Index just the copied inputs,
  // before the comparison build creates any dependencies or generated files.
  execFileSync('git', ['init', '-q'], { cwd: work })
  execFileSync('git', ['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { cwd: work, input: paths })
  node('scripts/chronolog-pin.mjs', '--from-local', repo, '--rev', sha)
  node('scripts/chronolog-pin.mjs', '--check')
  const pin = JSON.parse(readFileSync(join(work, 'vendor/chronolog/PIN.json')))
  assert.equal(pin.source, sha)
  console.log('Testing freshly built Chronolog packages at', sha)
  node('scripts/verify-models.mjs')
  for (const group of ['portable', 'chaos']) node('scripts/test-strict.mjs', '--group', group)
  node('scripts/test-mutations.mjs')
  console.log('Verified OS compatibility at', sha)
} finally {
  rmSync(work, { recursive: true, force: true })
}
