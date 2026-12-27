// SPDX-License-Identifier: MIT
// Check the distributable before release in a consumer outside the monorepo.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { admitWasmProgram } from '../packages/wasm-os/src/wasm-admit.ts'
import { isImageFile } from './fetch-os-image.ts'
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

// The preinstalled image: every converted package's files, the Python image (python.json lists
// its files under artifacts/), and the job builds jobs.json lists.
const imageRoot = join(root, 'packages/nix-autoport')
/**
 * The package ships the C/C++ toolchain whole or not at all: with clang.json (committed), every
 * file it lists must be in artifacts/<dir>/ with its sha256 (scripts/fetch-clang-image.ts puts
 * them there; they are not committed) and nothing else, so a Desktop built from the package has
 * the compilers its image digest names.
 */
export function checkClangImage(dir = imageRoot) {
  const indexPath = join(dir, 'clang.json')
  if (!existsSync(indexPath)) return
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const out = join(dir, 'artifacts', index.dir)
  assert.ok(existsSync(out), `clang.json without its toolchain: run scripts/fetch-clang-image.ts before packing (${out})`)
  const present = readdirSync(out, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(out.length + 1)).sort()
  assert.deepEqual(present, Object.keys(index.files).sort(), 'the toolchain in artifacts/ is not the one clang.json lists: fetch it again')
  for (const [path, digest] of Object.entries(index.files)) {
    assert.equal(createHash('sha256').update(readFileSync(join(out, path))).digest('hex'), digest, `toolchain file drift: ${path}`)
  }
}

/**
 * The package ships the image's fetched files whole: every file that image-files.json (committed)
 * lists must be below the image with its sha256 (scripts/fetch-os-image.ts puts them there; they
 * are not committed), and no other file may sit where they go, so the package is the indexed image.
 */
export function checkFetchedImage(dir = imageRoot) {
  const indexPath = join(dir, 'image-files.json')
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const present = ['artifacts', 'jobs'].flatMap(top => existsSync(join(dir, top))
    ? readdirSync(join(dir, top), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1))
    : []).filter(isImageFile).sort()
  assert.deepEqual(present, Object.keys(index.files).sort(), 'the image files are not the ones image-files.json lists: run scripts/fetch-os-image.ts before packing')
  for (const [path, digest] of Object.entries(index.files)) {
    assert.equal(createHash('sha256').update(readFileSync(join(dir, path))).digest('hex'), digest, `image file drift: ${path}`)
  }
}

/**
 * The package ships the prebuilt tool builds whole: with tool-builds.json (committed), every build
 * it names must be below artifacts/<dir>/ as the bytes it counts (scripts/build-tool-builds.ts makes
 * them), and no other file may sit there, so a pin the image makes names a build hosts can serve.
 */
export function checkToolBuilds(dir = imageRoot) {
  const indexPath = join(dir, 'tool-builds.json')
  if (!existsSync(indexPath)) return
  const index: { dir: string, programs: Record<string, { root: string, bytes: number }> } = JSON.parse(readFileSync(indexPath, 'utf8'))
  const out = join(dir, 'artifacts', index.dir)
  const present = existsSync(out) ? readdirSync(out).sort() : []
  assert.deepEqual(present, [...new Set(Object.values(index.programs).map(program => `${program.root}.wasm`))].sort(),
    'the tool builds in artifacts/ are not the ones tool-builds.json lists: run scripts/build-tool-builds.ts (or fetch the image) before packing')
  for (const [key, program] of Object.entries(index.programs)) {
    assert.equal(readFileSync(join(out, `${program.root}.wasm`)).byteLength, program.bytes, `tool build drift: ${key}`)
  }
}

/** The package ships the Rust toolchain (rust.json) and Node.js (node.json) whole: the files in artifacts/ are those that the index lists. */
export function checkListedImage(name: string, dir = imageRoot) {
  const indexPath = join(dir, `${name}.json`)
  if (!existsSync(indexPath)) return
  const index: { dir: string, files: Record<string, string> } = JSON.parse(readFileSync(indexPath, 'utf8'))
  const out = join(dir, 'artifacts', index.dir)
  assert.ok(existsSync(out), `${name}.json without its files: run scripts/build-${name}-image.ts or scripts/fetch-os-image.ts before packing (${out})`)
  const present = readdirSync(out, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(out.length + 1)).sort()
  assert.deepEqual(present, Object.keys(index.files).sort(), `the files in artifacts/${index.dir}/ are not the ones ${name}.json lists: fetch or rebuild them`)
  for (const [path, digest] of Object.entries(index.files)) {
    assert.equal(createHash('sha256').update(readFileSync(join(out, path))).digest('hex'), digest, `${name} file drift: ${path}`)
  }
}

/**
 * The package ships the Python image whole: with python.json (committed), every file it lists (the
 * interpreter's, each library's, the wheelhouse's and the builds', which the interpreter package
 * pins by ref) must be in artifacts/<dir>/ with its sha256 (scripts/build-python-image.ts
 * writes these shipping files), so no pinned ref names a file the package lacks.
 */
export function checkPythonImage(dir = imageRoot) {
  const indexPath = join(dir, 'python.json')
  if (!existsSync(indexPath)) return
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const parts = [index.python, ...(index.libraries ?? []), index.wheelhouse, index.builds, index.jobBuilds].filter(part => part !== undefined)
  for (const part of parts) {
    const out = join(dir, 'artifacts', part.dir)
    for (const [path, digest] of Object.entries(part.files)) {
      const file = join(out, path)
      assert.ok(existsSync(file), `python.json lists ${part.dir}/${path}, which artifacts/ lacks: run scripts/build-python-image.ts before packing`)
      assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), digest, `Python image file drift: ${part.dir}/${path}`)
    }
  }
  if (index.builds !== undefined) {
    for (const key of Object.keys(index.builds.programs)) assert.ok(Object.hasOwn(index.builds.files, `${key}.wasm`), `python.json names build ${key} without its file`)
  }
}

function imageFiles() {
  JSON.parse(readFileSync(join(imageRoot, 'python.json'), 'utf8'))
  // The C/C++ toolchain's index once scripts/build-clang-image.ts has packed it.
  const clang = existsSync(join(imageRoot, 'clang.json')) ? ['clang.json'] : []
  const rust = existsSync(join(imageRoot, 'rust.json')) ? ['rust.json'] : []
  const node = existsSync(join(imageRoot, 'node.json')) ? ['node.json'] : []
  const toolBuilds = existsSync(join(imageRoot, 'tool-builds.json')) ? ['tool-builds.json'] : []
  const files = ['package.json', 'preinstalled.json', 'python.json', ...clang, ...rust, ...node, ...toolBuilds, ...readdirSync(join(imageRoot, 'artifacts'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(imageRoot.length + 1))]
  const jobs: { programs: Record<string, { file: string, aliasOf?: string }> } = JSON.parse(readFileSync(join(imageRoot, 'jobs.json'), 'utf8'))
  files.push('jobs.json')
  for (const file of new Set(Object.values(jobs.programs).filter(entry => entry.aliasOf === undefined).map(entry => entry.file))) files.push(file, file.replace(/\.wasm$/u, '.json'))
  return files.sort()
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
    import { INTERACTIVE_APPS, readInteractiveAppProgram } from '@chronolog/wasm-os/proc-tree'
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
    assert.deepEqual(image.files.map(f => f.path).filter(path => !/^(LICENSE|README)[^/]*$/u.test(path)).sort(), imageFiles(), 'image drift')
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
      import { readInteractiveAppProgram } from '@chronolog/wasm-os/proc-tree'
      import { readStarterPackageBytes } from '@chronolog/wasm-os/packages'
    `
    smoke(imports + `
      for (const key of ${JSON.stringify(Object.keys(pkg.exports))}) {
        await import('@chronolog/wasm-os' + key.slice(1))
      }
      assert.equal(typeof bindOsServices, 'function')
      assert.equal(typeof bindOsVfs, 'function')
      assert.ok(WebAssembly.validate(readFileSync(SHELL_WASM_PATH)))
      assert.equal(readStarterPackageBytes('unknown'), null)
      assert.equal(readInteractiveAppProgram('unknown'), null)
      assert.throws(() => readStarterPackageBytes('jq'), /npm install @chronolog\\/wasm-os-tools/)
      assert.throws(() => readInteractiveAppProgram('pi'), /npm install @chronolog\\/wasm-os-apps/)
    `)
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
  checkFetchedImage()
  checkToolBuilds()
  checkClangImage()
  checkListedImage('rust')
  checkListedImage('node')
  checkPythonImage()
  const release = process.argv.indexOf('--release-dir')
  if (release !== -1) {
    const releaseDir = process.argv[release + 1]
    assert.ok(releaseDir && !process.argv.includes('--artifacts-only'), 'Release requires a fresh directory and the consumer test')
    checkPackages(resolve(releaseDir))
  } else if (!process.argv.includes('--artifacts-only')) checkPackages()
}
