// SPDX-License-Identifier: MIT
// Check the distributable before release in a consumer outside the monorepo.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const pin = JSON.parse(readFileSync(join(root, 'vendor/chronolog/PIN.json'), 'utf8'))
const peer = resolve(root, 'vendor/chronolog', pin.packages['@chronolog/peer-session'].file)
const cwd = mkdtempSync(join(tmpdir(), 'wasm-os-consumer-'))
try {
  const [pack] = JSON.parse(execFileSync('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', cwd, './packages/wasm-os',
  ], { cwd: root, encoding: 'utf8' }))
  if (pack.files.some(f => /specialty|\.node$|\.lib\.zip$/u.test(f.path))) throw new Error('UNEXPECTED_HEAVY_ARTIFACT')
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }))
  execFileSync('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-fund', '--no-audit',
    join(cwd, pack.filename), peer], { cwd, stdio: 'inherit' })
  const pkg = JSON.parse(readFileSync(join(cwd, 'node_modules/@chronolog/wasm-os/package.json'), 'utf8'))
  const smoke = `
    import assert from 'node:assert/strict'
    import { INTERACTIVE_APPS, readInteractiveAppProgram } from '@chronolog/wasm-os/proc-tree'
    import { readStarterPackageBytes } from '@chronolog/wasm-os/packages'
    const pkg = ${JSON.stringify({ name: pkg.name, exports: Object.keys(pkg.exports) })}
    for (const key of pkg.exports) {
      if (key !== './topic') await import(pkg.name + key.slice(1))
    }
    for (const app of Object.keys(INTERACTIVE_APPS)) assert.ok(WebAssembly.validate(readInteractiveAppProgram(app).bytes), app)
    assert.ok(WebAssembly.validate(readStarterPackageBytes('jq')))
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', smoke], { cwd, stdio: 'inherit' })
  console.log('Packed consumer passed', pack.name, pack.version, pack.size, 'bytes')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
