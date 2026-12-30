// SPDX-License-Identifier: MIT
// Check the distributable before release in a consumer outside the monorepo.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { admitWasmProgram } from '../packages/wasm-os/src/wasm-admit.ts'
import { changedHere, fetchedImage, imageFiles, readImagePin } from './image.ts'
import { ownedTempDir } from './owned-temp-dir.ts'
import { buildTypes } from './build-types.ts'
import { staleReducers } from './build-reducers.ts'

const root = resolve(import.meta.dirname, '..')
const tools = ['chronolog-tools', 'fd', 'jq', 'js', 'pkg-build', 'rg', 'rustc', 'sqlite3', 'tendril-build', 'tree-sitter', 'wasm-tools', 'wcc', 'zk']
const toolContinuations = ['chronolog-tools', 'js']
const apps = ['freedoom', 'life', 'pi']
const packageArtifacts = {
  'wasm-os': ['chronolog-shell.wasm'],
  'wasm-os-tools': [...tools.map(name => `${name}.wasm`), ...toolContinuations.flatMap(name => [`${name}.continuation.json`, `${name}.continuation.wasm`]), 'wcc.lib.zip'],
  // (scripts/build-live-apps.ts makes the zip files)
  'wasm-os-apps': [...apps.flatMap(name => [`${name}.continuation.json`, `${name}.continuation.wasm`]), 'freedoom.lib.zip', 'life.lib.zip'],
}

// Treat known build-environment markers and common credential shapes as fatal.
// Never include the matched bytes in diagnostics.
const buildEnv = /(?:CHRONOLOG_BUILD_ENV_SENTINEL|ANTIGRAVITY_CSRF_TOKEN|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY|NPM_TOKEN)/u
const credential = /(?:sk-[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|npm_[A-Za-z0-9]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----)/u
export function assertCleanWasm(bytes: Uint8Array, artifact: string) {
  if (!WebAssembly.validate(new Uint8Array(bytes))) throw new Error(`INVALID_PACKAGED_WASM:${artifact}`)
  const text = Buffer.from(bytes).toString('latin1')
  if (buildEnv.test(text) || credential.test(text)) throw new Error(`PACKAGED_WASM_BUILD_ENV_OR_CREDENTIAL:${artifact}`)
  if (!artifact.endsWith('.continuation.wasm') && (packageArtifacts['wasm-os'].includes(artifact) || packageArtifacts['wasm-os-tools'].includes(artifact))) {
    // A program may ask for what the pinned Chronolog has; anything else would fail when it starts
    admitWasmProgram(bytes, { profile: 'runtime' })
  }
}

function checkArtifactSources() {
  for (const [name, files] of Object.entries(packageArtifacts)) {
    const dir = join(root, 'packages', name, 'artifacts')
    assert.deepEqual(readdirSync(dir).sort(), [...files].sort(), `artifact directory drift: ${name}`)
    for (const file of files) if (file.endsWith('.wasm')) assertCleanWasm(readFileSync(join(dir, file)), file)
  }
}

const imageRoot = join(root, 'packages/nix-autoport')
/** The package ships the image that packages/image/image.json names, each file as it was fetched, so no pin in it names what the package lacks. */
export function checkImage(dir = imageRoot, pin = readImagePin()) {
  assert.equal(fetchedImage(dir), pin.sha256, 'another image is here than packages/image/image.json names: run node scripts/image.ts before packing')
  assert.equal(changedHere(dir), null, 'a file of the image is not as it was fetched: run node scripts/image.ts --force before packing')
}

// Release jobs retain exactly the archives exercised by the external consumer.
// An interrupted copy cannot be mistaken for a completed directory on retry.
export function retainArchives(cwd: string, packs: readonly { filename: string; integrity: string }[], destination: string) {
  mkdirSync(destination)
  try {
    for (const { filename, integrity } of packs) {
      const file = join(destination, filename)
      copyFileSync(join(cwd, filename), file)
      assert.equal('sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64'), integrity, filename + ' changed after packing')
    }
  } catch (error) {
    rmSync(destination, { recursive: true, force: true })
    throw error
  }
}

function runConsumer(cwd: string, code: string) {
  execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd, stdio: 'inherit' })
}

export function checkInstalled(cwd: string) {
  runConsumer(cwd, `
    import assert from 'node:assert/strict'
    import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
    import { preinstalledJobs, preinstalledPackages } from '@chronolog/wasm-os'
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const pkgs = await preinstalledPackages(cas)
    for (const command of ['nano', 'sqlite3', 'sed', 'xz', 'less', 'lua', 'gawk', 'diff', 'bc']) assert.match(pkgs[command] ?? '', /^cas:sha256-/u, command)
    for (const command of ['python3', 'python', 'py', 'ipython', 'traitlets']) assert.match(pkgs[command] ?? '', /^cas:sha256-/u, command)
    const jobs = await preinstalledJobs(cas)
    for (const command of ['nano', 'sqlite3']) assert.match(jobs[command] ?? '', /^cas:sha256-/u, command)
    for (const command of ['python3', 'python', 'ipython']) assert.match(jobs[command]?.descriptor ?? '', /^cas:sha256-/u, command)
  `)
  runConsumer(cwd, `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    import { osTopic, SHELL_WASM_PATH } from '@chronolog/wasm-os'
    import { INTERACTIVE_APPS, readInteractiveAppProgram } from '@chronolog/wasm-os/interactive-apps'
    import { readStarterPackageBytes } from '@chronolog/wasm-os/packages'
    assert.equal(osTopic('dev'), 'os/dev')
    assert.ok(WebAssembly.validate(readFileSync(SHELL_WASM_PATH)))
    for (const tool of ${JSON.stringify(tools)}) assert.ok(WebAssembly.validate(readStarterPackageBytes(tool)), tool)
    for (const name of ['python3', 'py']) assert.equal(readStarterPackageBytes(name), null, name + ' is the image CPython, not a starter')
    for (const app of new Set([...${JSON.stringify(apps)}, ...Object.keys(INTERACTIVE_APPS)])) assert.ok(WebAssembly.validate(readInteractiveAppProgram(app).bytes), app)
  `)
}

/**
 * A strict TypeScript consumer must resolve every export's declarations and find them sound: a type
 * they name but the package does not ship (or its peer does not export) is an error here.
 */
export function checkDeclarations(cwd: string) {
  const { exports } = JSON.parse(readFileSync(join(cwd, 'node_modules/@chronolog/wasm-os/package.json'), 'utf8'))
  writeFileSync(join(cwd, 'consumer.mts'), Object.keys(exports)
    .filter(key => !key.endsWith('.json'))
    .map((key, i) => `import * as m${i} from '@chronolog/wasm-os${key.slice(1)}'\nvoid m${i}\n`).join(''))
  writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2024', module: 'NodeNext', lib: ['ES2024', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable'], strict: true, noEmit: true,
      typeRoots: [join(root, 'node_modules/@types')], types: ['node'] },
    files: ['consumer.mts'],
  }))
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', cwd], { cwd, stdio: 'inherit' })
}

function checkPackages(destination?: string) {
  buildTypes()
  const cwd = ownedTempDir('wasm-os-consumer-')
  try {
    const peerPack = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd,
      './node_modules/@chronolog/peer-session',
    ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))
    assert.equal(peerPack.length, 1)
    const peer = join(cwd, peerPack[0].filename)
    const packs = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd,
      ...Object.keys(packageArtifacts).map(name => `./packages/${name}`), './packages/nix-autoport',
    ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })) as { name: string; version: string; size: number; unpackedSize: number; filename: string; integrity: string; files: { path: string }[] }[]
    assert.equal(packs.length, 4)
    const image = packs.pop()!
    assert.equal(image.name, '@chronolog/wasm-os-nixpkgs')
    assert.deepEqual(image.files.map(f => f.path).filter(path => !/^(LICENSE|README)[^/]*$/u.test(path)).sort(), ['package.json', ...imageFiles(imageRoot)].sort(), 'image drift')
    for (const pack of packs) {
      const files = packageArtifacts[pack.name.replace('@chronolog/', '') as keyof typeof packageArtifacts]
      assert.deepEqual(pack.files.filter(f => f.path.startsWith('artifacts/')).map(f => f.path).sort(),
        files.map(file => `artifacts/${file}`).sort(), pack.name)
      assert.ok(!pack.files.some(f => /specialty|\.node$|(?<!\/(?:wcc|freedoom|life))\.lib\.zip$/u.test(f.path)))
      for (const file of files) if (file.endsWith('.wasm')) {
        const bytes = execFileSync('tar', ['-xOzf', join(cwd, pack.filename), `package/artifacts/${file}`], { maxBuffer: 32 * 1024 * 1024 })
        assertCleanWasm(bytes, file)
      }
    }
    const install = (archives: readonly { filename: string }[]) => execFileSync('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-fund', '--no-audit',
      ...archives.map(pack => join(cwd, pack.filename)), peer], { cwd, stdio: 'inherit' })
    const smoke = (code: string) => runConsumer(cwd, code)
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }))
    const [core, ...companions] = packs
    assert.ok(core)
    assert.equal(core.name, '@chronolog/wasm-os')
    install([core])
    const pkg = JSON.parse(readFileSync(join(cwd, 'node_modules/@chronolog/wasm-os/package.json'), 'utf8'))
    const imports = `
      import assert from 'node:assert/strict'
      import { readFileSync } from 'node:fs'
      import { SHELL_WASM_PATH, bindOsServices, bindOsVfs } from '@chronolog/wasm-os'
      import { readInteractiveAppProgram } from '@chronolog/wasm-os/interactive-apps'
      import { readStarterPackageBytes } from '@chronolog/wasm-os/packages'
    `
    smoke(imports + `
      for (const key of ${JSON.stringify(Object.keys(pkg.exports).filter(key => !key.endsWith('.json')))}) {
        await import('@chronolog/wasm-os' + key.slice(1))
      }
      assert.equal(JSON.parse(readFileSync(new URL(import.meta.resolve('@chronolog/wasm-os/package.json')), 'utf8')).name, '@chronolog/wasm-os')
      assert.equal(typeof bindOsServices, 'function')
      assert.equal(typeof bindOsVfs, 'function')
      assert.ok(WebAssembly.validate(readFileSync(SHELL_WASM_PATH)))
      assert.equal(readStarterPackageBytes('unknown'), null)
      assert.equal(readInteractiveAppProgram('unknown'), null)
      assert.throws(() => readStarterPackageBytes('jq'), /npm install @chronolog\\/wasm-os-tools/)
      assert.throws(() => readInteractiveAppProgram('pi'), /npm install @chronolog\\/wasm-os-apps/)
    `)
    const cliHelp = execFileSync(process.execPath, [join(cwd, 'node_modules/@chronolog/wasm-os/dist/cli.js'), '--help'], { cwd, encoding: 'utf8' })
    assert.match(cliHelp, /chronolog env init/u)
    const cliSearch = execFileSync(process.execPath, [join(cwd, 'node_modules/@chronolog/wasm-os/dist/cli.js'), 'env', 'search', 'json'], { cwd, encoding: 'utf8' })
    assert.match(cliSearch, /jq/u)
    install([...companions, image])
    checkInstalled(cwd)
    checkDeclarations(cwd)
    if (destination) retainArchives(cwd, [...packs, image], destination)
    for (const pack of [...packs, image]) console.log('Packed consumer passed', pack.name, pack.version, pack.size, 'bytes (', pack.unpackedSize, 'unpacked )')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.deepEqual(staleReducers(), [], 'the reducers a page stores are not the ones in src/: run npm run build:reducers')
  checkArtifactSources()
  checkImage()
  const release = process.argv.indexOf('--release-dir')
  if (release !== -1) {
    const releaseDir = process.argv[release + 1]
    assert.ok(releaseDir && !process.argv.includes('--artifacts-only'), 'Release requires a fresh directory and the consumer test')
    checkPackages(resolve(releaseDir))
  } else if (!process.argv.includes('--artifacts-only')) checkPackages()
}
