// SPDX-License-Identifier: MIT
// Check the distributable before release in a consumer outside the monorepo.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateWasiAbi } from './validate-wasi-abi.mjs'

const root = resolve(import.meta.dirname, '..')
const tools = ['fd', 'jq', 'js', 'py', 'rg', 'sqlite3', 'tendril-build', 'tree-sitter', 'wasm-tools', 'wcc']
const apps = ['calc-grid', 'canvas-diagram', 'canvas-paint', 'chip8', 'data-explorer', 'kilo', 'life-sim', 'pi', 'tui-edit', 'tui-repl']
const packageArtifacts = {
  'wasm-os': ['chronolog-shell.wasm'],
  'wasm-os-tools': [...tools.map(name => `${name}.wasm`), 'wcc.lib.zip'],
  'wasm-os-apps': apps.flatMap(name => [`${name}.continuation.json`, `${name}.continuation.wasm`]),
}

// Grant only the proc imports used by each command. Continuation apps have a
// separate ABI; their chronolog_continuation.poll is not a starter capability.
const interpreter = ['sha256', 'sql_query', 'sql_exec', 'log_query', 'read_last_out']
const procImports = {
  'js.wasm': interpreter,
  'py.wasm': interpreter,
  'tendril-build.wasm': ['sha256'],
  'chronolog-shell.wasm': [...interpreter, 'topic_write', 'source_push', 'user_lookup', 'source_query',
    'spawn', 'cas_get', 'sha1', 'cas_put'],
}

// Treat known build-environment markers and common credential shapes as fatal.
// Never include the matched bytes in diagnostics.
const buildEnv = /(?:CHRONOLOG_BUILD_ENV_SENTINEL|ANTIGRAVITY_CSRF_TOKEN|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY|NPM_TOKEN)/u
const credential = /(?:sk-[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|npm_[A-Za-z0-9]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----)/u
export function assertCleanWasm(bytes, artifact) {
  if (!WebAssembly.validate(bytes)) throw new Error(`INVALID_PACKAGED_WASM:${artifact}`)
  const text = Buffer.from(bytes).toString('latin1')
  if (buildEnv.test(text) || credential.test(text)) throw new Error(`PACKAGED_WASM_BUILD_ENV_OR_CREDENTIAL:${artifact}`)
  if (packageArtifacts['wasm-os'].includes(artifact) || packageArtifacts['wasm-os-tools'].includes(artifact)) {
    validateWasiAbi(bytes, (procImports[artifact] ?? []).map(name => 'chronolog_proc.' + name))
  }
}

function checkArtifactSources() {
  for (const [name, files] of Object.entries(packageArtifacts)) {
    const dir = join(root, 'packages', name, 'artifacts')
    assert.deepEqual(readdirSync(dir).sort(), [...files].sort(), `artifact directory drift: ${name}`)
    for (const file of files) if (file.endsWith('.wasm')) assertCleanWasm(readFileSync(join(dir, file)), file)
  }
}

function checkPackages() {
  const pin = JSON.parse(readFileSync(join(root, 'vendor/chronolog/PIN.json'), 'utf8'))
  const peer = resolve(root, 'vendor/chronolog', pin.packages['@chronolog/peer-session'].file)
  const cwd = mkdtempSync(join(tmpdir(), 'wasm-os-consumer-'))
  try {
    const packs = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd,
      ...Object.keys(packageArtifacts).map(name => `./packages/${name}`),
    ], { cwd: root, encoding: 'utf8' }))
    assert.equal(packs.length, 3)
    for (const pack of packs) {
      const files = packageArtifacts[pack.name.replace('@chronolog/', '')]
      assert.deepEqual(pack.files.filter(f => f.path.startsWith('artifacts/')).map(f => f.path).sort(),
        files.map(file => `artifacts/${file}`).sort(), pack.name)
      assert.ok(!pack.files.some(f => /specialty|\.node$|(?<!\/wcc)\.lib\.zip$/u.test(f.path)))
      if (pack.name === '@chronolog/wasm-os') assert.ok(pack.unpackedSize < 2 * 1024 * 1024, 'core tarball must stay below 2 MiB unpacked')
      for (const file of files) if (file.endsWith('.wasm')) {
        const bytes = execFileSync('tar', ['-xOzf', join(cwd, pack.filename), `package/artifacts/${file}`], { maxBuffer: 32 * 1024 * 1024 })
        assertCleanWasm(bytes, file)
      }
    }
    const install = archives => execFileSync('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-fund', '--no-audit',
      ...archives.map(pack => join(cwd, pack.filename)), peer], { cwd, stdio: 'inherit' })
    const smoke = code => execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd, stdio: 'inherit' })
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }))
    const [core, ...companions] = packs
    assert.equal(core.name, '@chronolog/wasm-os')
    install([core])
    const pkg = JSON.parse(readFileSync(join(cwd, 'node_modules/@chronolog/wasm-os/package.json'), 'utf8'))
    const imports = `
      import assert from 'node:assert/strict'
      import { readFileSync } from 'node:fs'
      import { SHELL_WASM_PATH, bindOsServices, bindOsVfs } from '@chronolog/wasm-os'
      import { readInteractiveAppProgram } from '@chronolog/wasm-os/proc-tree'
      import { readStarterPackageBytes } from '@chronolog/wasm-os/packages'
    `
    smoke(imports + `
      for (const key of ${JSON.stringify(Object.keys(pkg.exports))}) {
        if (key !== './topic') await import('@chronolog/wasm-os' + key.slice(1))
      }
      const os = await import('@chronolog/wasm-os')
      const trust = await import('@chronolog/wasm-os/trust-policy')
      const posix = await import('@chronolog/wasm-os/posix')
      for (const key of ['DEFAULT_TRUST_POLICY', 'TRUST_POLICIES', 'normalizeTrustPolicy', 'evaluateArtifactTrust']) {
        assert.equal(os[key], trust[key], key)
      }
      for (const key of ['inspectBinaryFormat', 'resolveExecutionBackend', 'createUnifiedLauncher']) {
        assert.equal(os[key], posix[key], key)
      }
      assert.equal(typeof posix.createPosixRuntime().launch, 'function')
      assert.equal(typeof bindOsServices, 'function')
      assert.equal(typeof bindOsVfs, 'function')
      assert.ok(WebAssembly.validate(readFileSync(SHELL_WASM_PATH)))
      assert.equal(readStarterPackageBytes('unknown'), null)
      assert.equal(readInteractiveAppProgram('unknown'), null)
      assert.throws(() => readStarterPackageBytes('jq'), /npm install @chronolog\\/wasm-os-tools/)
      assert.throws(() => readInteractiveAppProgram('life-sim'), /npm install @chronolog\\/wasm-os-apps/)
    `)
    install(companions)
    smoke(imports + `
      for (const tool of ${JSON.stringify(tools)}) assert.ok(WebAssembly.validate(readStarterPackageBytes(tool)), tool)
      assert.deepEqual(readStarterPackageBytes('python3'), readStarterPackageBytes('py'))
      for (const app of ${JSON.stringify(apps)}) assert.ok(WebAssembly.validate(readInteractiveAppProgram(app).bytes), app)
    `)
    for (const pack of packs) console.log('Packed consumer passed', pack.name, pack.version, pack.size, 'bytes (', pack.unpackedSize, 'unpacked )')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkArtifactSources()
  if (!process.argv.includes('--artifacts-only')) checkPackages()
}
