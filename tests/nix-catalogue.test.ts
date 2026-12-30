// SPDX-License-Identifier: MIT
// The catalogue of converted nixpkgs packages: in an environment (`nixpkgs:<attr>`), from a host that
// holds it, from a release over HTTP, and in the OS terminal (`pkg`).
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { applyEnv as applyLock } from '../packages/wasm-os/src/converge.ts'
import { applyEnv, ENV_MANIFEST_FORMAT, lockEnv } from '../packages/wasm-os/src/env.ts'
import { buildNixCatalogue, catalogueEntry, ownArchive } from '../packages/wasm-os/src/nix/catalogue.ts'
import { packageOutput } from '../packages/wasm-os/src/nix/convert.ts'
import { resolveNixPackage } from '../packages/wasm-os/src/nix/resolve.ts'
import { lockNixCatalogue, putNixCatalogueMount, readNixCatalogueRoot, searchNixPackages } from '../packages/wasm-os/src/nix-catalogue.ts'
import { loadNixCatalogue, provideNixPackages, storeNixCatalogue } from '../packages/wasm-os/src/nix-catalogue-node.ts'
import { bindOsServices, claimOsAccount, createOs, PREINSTALLED_DIR, requireImageFiles, runOnOs } from '../packages/wasm-os/src/os.ts'
import { submitOperation } from '../packages/wasm-os/src/operation.ts'
import { runApproved } from '../packages/wasm-os/src/root-run.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

import type { TestContext } from 'node:test'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'

const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const REV = 'a'.repeat(40)
requireImageFiles()
const index = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'preinstalled.json'), 'utf8'))

/** A catalogue of real conversions (the image's files), renamed so that the image does not have them itself. */
async function smallCatalogue(cas: ContentAddressedStore, attrs = ['figlet', 'dos2unix', 'gawk']) {
  const packages: ReturnType<typeof catalogueEntry>[] = []
  for (const attr of attrs) {
    const { narHash } = index.packages.find((p: { attr: string }) => p.attr === attr)
    const pkg = await packageOutput(cas, resolve(PREINSTALLED_DIR, 'artifacts', attr), { build: { drvPath: '', outPath: '', narHash } })
    packages.push({ ...catalogueEntry(pkg, { description: `The ${attr} of the test`, homepage: null, license: ['MIT'], program: attr, drvPath: `/nix/store/${'0'.repeat(32)}-${attr}.drv` }), attr: 'test-' + attr })
  }
  return buildNixCatalogue(cas, { packages, converter: { flake: 'github:werg/chronolog-os', rev: REV }, release: () => 'https://example.invalid',
    absent: [{ names: ['re2go', 'figlet'], say: 'use re2c --lang go' }] })
}

/** The catalogue as files beside each other: `{ catalogue, dir }`, what `loadNixCatalogue` gives for a local index. */
async function catalogueFiles(t: TestContext, attrs?: string[]) {
  const { catalogue, archive } = await smallCatalogue(store(), attrs)
  const dir = tempDir(t, 'nix-catalogue-')
  writeFileSync(join(dir, 'nix-catalogue.json'), JSON.stringify(catalogue))
  writeFileSync(join(dir, catalogue.archive.name), archive)
  return { source: await loadNixCatalogue({ from: join(dir, 'nix-catalogue.json') }), archive, dir }
}

async function openRoom(t: TestContext, names: string[], content = ([] as import('@chronolog/peer-session/log-service').ContentHost[])) {
  const topics = ['vfs', 'os/dev', 'sudo']
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), content })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator })
  const apps: LogApplicationSession[] = []
  for (const [i] of names.entries()) {
    const identity = i === 0 ? creator : createLogIdentity()
    if (i > 0) await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: identity.publicKeyHex, role: 'writer' })
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false,
      derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.sync()
    apps.push(app)
  }
  return apps
}

test('the same packages give the same catalogue, and its root names every one of them', async t => {
  const one = await smallCatalogue(store()), two = await smallCatalogue(store(), ['gawk', 'figlet', 'dos2unix'])
  assert.deepEqual(two, one)
  const cas = store()
  const { source } = await catalogueFiles(t)
  const { root, catalogue } = await storeNixCatalogue(cas, { source, cacheDir: null })
  assert.equal(root, one.catalogue.root)
  const reached = await cas.reachable([parseCasRef(root)])
  for (const { ref } of catalogue.packages.flatMap(p => p.commands)) assert.ok(reached.has(parseCasRef(ref)))
  assert.deepEqual((await readNixCatalogueRoot(cas, root)).packages.map(p => p.attr), ['test-dos2unix', 'test-figlet', 'test-gawk'])
  assert.deepEqual(searchNixPackages(catalogue, 'awk').map(p => p.attr), ['test-gawk'], 'found by a command name')
})

test('a package is fetched alone, once, over a range or a whole reply, and refused when its bytes differ', async t => {
  const { source: { catalogue }, archive } = await catalogueFiles(t)
  const asked: (string | undefined)[] = []
  let ranges = true
  let served = archive
  const server = createServer((request, response) => {
    asked.push(request.headers.range)
    const range = ranges ? /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? '') : null
    response.statusCode = range ? 206 : 200
    response.end(range ? served.subarray(Number(range[1]), Number(range[2]) + 1) : served)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)))
  t.after(() => server.close())
  const { port } = (server.address() as import('node:net').AddressInfo)
  const source = { dir: null, catalogue: { ...catalogue, archive: { ...catalogue.archive, url: `http://127.0.0.1:${port}/archive` } } }
  const refs = present(source.catalogue.packages[1]).commands.map(c => c.ref)
  const cacheDir = join(tempDir(t, 'nix-catalogue-cache-'), 'cache')

  const first = store()
  await provideNixPackages(first, source, refs, { cacheDir })
  const { offset, bytes } = (present(catalogue.packages[1]).objects as { offset: number, bytes: number })
  assert.deepEqual(asked, [`bytes=${offset}-${offset + bytes - 1}`])
  await provideNixPackages(first, source, refs, { cacheDir })
  await provideNixPackages(store(), source, refs, { cacheDir })
  assert.equal(asked.length, 1, 'what the store or the cache has is not fetched again')

  ranges = false
  await provideNixPackages(store(), source, refs, { cacheDir: null })
  served = archive.map(byte => byte ^ 1)
  await assert.rejects(provideNixPackages(store(), source, refs, { cacheDir: null }), /NIX_CATALOGUE_DIGEST_MISMATCH/u)
  server.closeAllConnections()
  server.close()
  await assert.rejects(provideNixPackages(store(), source, refs, { cacheDir: null }), /NIX_CATALOGUE_UNAVAILABLE:test-figlet/u)
})

test('a package with a release of its own is fetched from there, and refused when its bytes differ', async t => {
  const built = store()
  const { catalogue: { packages: rawPackages } } = await smallCatalogue(built, ['figlet', 'dos2unix'])
  const [rawDos2unix, rawFiglet] = rawPackages
  const dos2unix = present(rawDos2unix)
  const { objects: _, ...figlet } = present(rawFiglet)
  const { pkg, archive } = await ownArchive(built, figlet, 'https://example.invalid/figlet')
  const { catalogue, archive: rest } = await buildNixCatalogue(built, { packages: [dos2unix, pkg], converter: { flake: 'github:werg/chronolog-os', rev: REV }, release: () => 'https://example.invalid/rest' })
  const served: Record<string, Uint8Array> = { [catalogue.archive.url]: rest, [`https://example.invalid/figlet/${pkg.objects?.archive?.name}`]: archive }
  const asked: string[] = []
  const fetchFn = ((async url => { asked.push(String(url)); return new Response(Buffer.from(present(served[String(url)]))) }) as typeof fetch)
  const source = { dir: null, catalogue }, options = { fetchFn, cacheDir: null }
  await provideNixPackages(store(), source, figlet.commands.map(c => c.ref), options)
  assert.deepEqual(asked.splice(0), Object.keys(served).slice(1))
  const whole = store()
  assert.equal((await storeNixCatalogue(whole, { source, ...options })).root, catalogue.root)
  assert.deepEqual(new Set(asked), new Set(Object.keys(served)), 'a host stores both')
  served[present(Object.keys(served)[1])] = archive.map(byte => byte ^ 1)
  await assert.rejects(provideNixPackages(store(), source, figlet.commands.map(c => c.ref), options), /NIX_CATALOGUE_DIGEST_MISMATCH:test-figlet/u)
})

test('nixpkgs:<attr> in a manifest mounts every command of the package, and clashes are named', async t => {
  const cas = store()
  const { source: nixCatalogue } = await catalogueFiles(t)
  const lock = (packages: Record<string, string>, presets = undefined) =>
    lockEnv({ format: ENV_MANIFEST_FORMAT, packages, presets }, { cas, nixCatalogue, convertNix: false })
  const { packages } = await lock({ letters: 'nixpkgs#test-figlet' })
  assert.deepEqual(Object.keys(packages), ['chkfont', 'figlet'])
  const figletPkg = present(packages.figlet)
  assert.equal(figletPkg.nix?.nixpkgsRev, index.nixpkgsRev)
  assert.ok(await cas.get(parseCasRef(figletPkg.ref), 'public'))
  await assert.rejects(lock({ a: 'nixpkgs:test-figlet', figlet: 'starter:rg' }), /ENV_DUPLICATE_MOUNT:figlet.*"figlet".*"a"/u)
  await assert.rejects(lock({ figlet: 'nixpkgs:chkfont' }), /NIX_PACKAGE_UNAVAILABLE:chkfont.*command of nixpkgs:test-figlet/u)

  // The image's own conversion, the shipped catalogue's and the environment's are one package
  const own = await lockEnv({ format: ENV_MANIFEST_FORMAT, presets: ['minimal'], packages: { x: 'nixpkgs:jq' } }, { cas, convertNix: false })
  const shipped = (await loadNixCatalogue()).catalogue.packages.find(p => p.attr === 'jq')
  const ownJq = present(own.packages.jq)
  assert.deepEqual([ownJq.source, ownJq.ref], ['nixpkgs:jq', shipped?.commands[0]?.ref], "the manifest's own jq replaces the preset's")
})

test('a host that holds the catalogue gets refs alone; any other host gets the packages', { timeout: 120_000 }, async t => {
  const { source: nixCatalogue } = await catalogueFiles(t)
  const { root } = nixCatalogue.catalogue
  const manifest = { format: ENV_MANIFEST_FORMAT, packages: { figlet: 'nixpkgs:test-figlet' } }
  const figlet = parseCasRef(present(present(nixCatalogue.catalogue.packages[1]).commands[1]).ref)
  const shared = new MemoryBytesStore()
  const { whole } = await storeNixCatalogue(new ContentAddressedStore({ store: shared }), { source: nixCatalogue, cacheDir: null })
  const letters = async (app: OsApp) => {
    const run = await runOnOs(app, { name: 'dev', cmd: 'figlet Hi' })
    assert.equal(run.result?.exitCode, 0, run.result?.stderr)
    return run.result?.stdout ?? ''
  }

  const [thereRaw] = await openRoom(t, ['ann'], [contentInStore({ store: shared, whole })])
  const there = present(thereRaw)
  await createOs(there, { name: 'dev', packages: {} })
  const named = await applyLock(there, { lock: lockNixCatalogue(nixCatalogue.catalogue, ['test-figlet']), hostRoots: [root] })
  assert.deepEqual(named.installed.map(i => i.name), ['chkfont', 'figlet'])
  assert.equal(await there.cas.get(figlet, 'public'), null, 'nothing was read or copied here')
  assert.equal((await applyEnv(there, { manifest, nixCatalogue, hostRoots: [root] })).changed, false, 'the manifest locks to the same refs')
  const drawn = await letters(there) // (the program comes from the host as it runs)
  assert.ok(drawn.split('\n').length > 4)

  const [appRaw] = await openRoom(t, ['ann'])
  const app = present(appRaw)
  await createOs(app, { name: 'dev', packages: {} })
  await assert.rejects(applyEnv(app, { manifest, nixCatalogue, hostRoots: [root] }), /ENV_APPLY_REFUSED:CONTENT_UNAVAILABLE: the log's host does not hold/u)
  assert.deepEqual((await app.query('os/dev', null)).packages, {})
  assert.deepEqual((await applyEnv(app, { manifest, nixCatalogue })).installed.map(i => i.name), ['chkfont', 'figlet'])
  assert.equal(await letters(app), drawn)

  // A program with exceptions installs and runs like any other
  await applyEnv(app, { nixCatalogue, manifest: { format: ENV_MANIFEST_FORMAT, packages: { awk: 'nixpkgs:test-gawk' } } })
  assert.equal((await runOnOs(app, { name: 'dev', cmd: "echo 'a b' | /pkg/gawk '{ print $2 }'" })).result?.stdout, 'b\n')
})

test("a member's `pkg add` installs at once, for everybody, and only what the log has or is given", { timeout: 120_000 }, async t => {
  const { source } = await catalogueFiles(t)
  const shared = new MemoryBytesStore()
  const { whole } = await storeNixCatalogue(new ContentAddressedStore({ store: shared }), { source, cacheDir: null })
  const figlet = present(source.catalogue.packages.flatMap(p => p.commands).find(c => c.name === 'figlet')).ref
  for (const holds of [true, false]) {
    const [annRaw, bobRaw] = await openRoom(t, ['ann', 'bob'], holds ? [contentInStore({ store: shared, whole })] : [])
    const ann = present(annRaw), bob = present(bobRaw)
    await createOs(ann, { name: 'dev', sudoTopic: 'sudo', packages: { catalogue: await putNixCatalogueMount(ann.cas, source.catalogue) } })
    await bindOsServices(ann, { name: 'dev', mail: null })
    await claimOsAccount(ann, { name: 'dev', accountName: 'ann' })
    await bob.sync()
    await claimOsAccount(bob, { name: 'dev', accountName: 'bob' })
    const packages = async (app: OsApp) => (await app.query('os/dev', null) as { packages: Record<string, { ref: string, description?: string }> }).packages

    const add = { name: 'dev', cmd: 'pkg add test-figlet' }
    if (!holds) {
      const refused = await runOnOs(bob, add)
      assert.deepEqual([refused.result, refused.code], [null, 'CONTENT_UNAVAILABLE'])
      assert.deepEqual(await packages(bob), {}, 'no package is named that nobody can get')
    }
    const added = await runOnOs(bob, { ...add, provide: holds ? null : refs => provideNixPackages(bob.cas, source, refs) })
    assert.equal(added.result?.exitCode, 0, added.code ?? added.result?.stderr)
    assert.deepEqual([(await packages(bob)).figlet?.ref, (await packages(bob)).figlet?.description], [figlet, 'The figlet of the test'])
    assert.deepEqual(await bob.query('sudo', { query: 'recent', arguments: {} }), [], 'nobody was asked')
    if (holds) assert.equal(await bob.cas.get(parseCasRef(figlet), 'public'), null, 'its device never had it')
    await bob.close()
    await ann.sync()
    const drawn = await runOnOs(ann, { name: 'dev', cmd: 'figlet Hi' })
    assert.equal(drawn.result?.exitCode, 0, drawn.code ?? drawn.result?.stderr)
    assert.ok(drawn.result.stdout.split('\n').length > 4)
  }
})

test('where administrators install, `pkg add` in the terminal asks the room, and the approved run installs exactly the refs it asked for', { timeout: 120_000 }, async t => {
  const { source } = await catalogueFiles(t)
  const [annRaw, bobRaw] = await openRoom(t, ['ann', 'bob'])
  const ann = present(annRaw), bob = present(bobRaw)
  const catalogue = await putNixCatalogueMount(ann.cas, source.catalogue)
  await createOs(ann, { name: 'dev', sudoTopic: 'sudo', installs: 'administrators', packages: { catalogue } })
  await bindOsServices(ann, { name: 'dev', mail: null })
  await claimOsAccount(ann, { name: 'dev', accountName: 'ann' })
  await bob.sync()
  await claimOsAccount(bob, { name: 'dev', accountName: 'bob' })

  const sh = async (cmd: string) => {
    const run = await runOnOs(bob, { name: 'dev', cmd, writes: ['sudo'], env: { CHRONOLOG_PRESENT: '2' } })
    assert.ok(run.result, run.code)
    return run.result
  }
  assert.match((await sh('pkg search dos')).stdout, /^test-dos2unix /u)
  assert.match((await sh('pkg add dos2unix')).stderr, /command of test-dos2unix: pkg add test-dos2unix/u)
  const missing = await sh('re2go scanner.re')
  assert.deepEqual([missing.exitCode, missing.stderr], [127, 'sh: re2go: command not found\nre2go: use re2c --lang go\n'])
  const asked = await sh('pkg add test-figlet')
  assert.equal(asked.exitCode, 0, asked.stderr + "\n(the image's shell may be older than pkg.rs: scripts/build-wasm-tools.ts chronolog-shell)")
  assert.equal((await bob.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages.figlet, undefined, 'asking installs nothing')

  const { id, argv } = present((await bob.query<{ id: string, argv: string[] }[]>('sudo', { query: 'recent', arguments: {} }))[0])
  const refs = Object.fromEntries(present(source.catalogue.packages[1]).commands.map(c => [c.name, c.ref]))
  assert.deepEqual(argv, ['chronolog', 'pkg', 'install', `chkfont=${refs.chkfont}`, `figlet=${refs.figlet}`], 'the room votes on the refs')
  const provide = (wanted: string[]) => provideNixPackages(bob.cas, source, wanted)
  assert.deepEqual(await runApproved(bob, { id, provide }), { outcome: 'waiting', code: 'voting' })
  await ann.sync()
  assert.equal((await (await submitOperation(ann, { operationId: 'vote', updates: [{ topic: 'sudo', command: 'vote', input: { command: 'vote', arguments: { id, approve: true } } }] })).materialized!()).outcome, 'accepted')
  await ann.sync() // (this room syncs by hand: the vote goes out)
  assert.equal((await runApproved(ann, { id, operationId: 'other' })).outcome, 'rejected', 'the vote is for the one who asked')
  assert.deepEqual(await runApproved(bob, { id, provide }), { outcome: 'accepted', code: null })
  const { packages } = await bob.query<{ packages: Record<string, { ref: string, description?: string }> }>('os/dev', null)
  assert.deepEqual([present(packages.figlet).ref, present(packages.chkfont).ref, present(packages.figlet).description], [refs.figlet, refs.chkfont, 'The figlet of the test'])
  await ann.sync()
  assert.deepEqual((await ann.query('os/dev', null)).packages, packages, 'a device that ran it itself has the same state')
  assert.equal((await sh('figlet Hi')).exitCode, 0)
  assert.match((await sh('pkg add test-figlet')).stdout, /already installed/u)
  assert.equal((await sh('pkg remove test-figlet')).exitCode, 0)
  assert.deepEqual(present((await bob.query<{ argv: string[] }[]>('sudo', { query: 'recent', arguments: {} }))[0]).argv.slice(0, 3), ['chronolog', 'pkg', 'remove'])
})

test('an approved run without the packages is refused by a host that lacks them, and needs nothing from one that has them', { timeout: 120_000 }, async t => {
  const { source } = await catalogueFiles(t)
  const shared = new MemoryBytesStore()
  const { whole } = await storeNixCatalogue(new ContentAddressedStore({ store: shared }), { source, cacheDir: null })
  const figlet = parseCasRef(present(present(source.catalogue.packages[1]).commands[1]).ref)
  for (const content of [[], [contentInStore({ store: shared, whole })]]) {
    const [appRaw] = await openRoom(t, ['ann'], content)
    const app = present(appRaw)
    await createOs(app, { name: 'dev', sudoTopic: 'sudo', packages: { catalogue: await putNixCatalogueMount(app.cas, source.catalogue) } })
    await bindOsServices(app, { name: 'dev', mail: null })
    await claimOsAccount(app, { name: 'dev', accountName: 'ann' })
    assert.equal((await runOnOs(app, { name: 'dev', cmd: 'sudo pkg add test-figlet', writes: ['sudo'] })).result?.exitCode, 0)
    const { id } = present((await app.query<{ id: string }[]>('sudo', { query: 'recent', arguments: {} }))[0])
    assert.deepEqual(await runApproved(app, { id }), content.length > 0 ? { outcome: 'accepted', code: null } : { outcome: 'rejected', code: 'CONTENT_UNAVAILABLE' })
    assert.deepEqual(Object.keys((await app.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages), content.length > 0 ? ['chkfont', 'figlet'] : [])
    assert.equal(await app.cas.get(figlet, 'public'), null, 'this device never had them')
  }
})

test('`pkg remove` removes also what came only with a package, by a vote or without', { timeout: 120_000 }, async t => {
  const { source } = await catalogueFiles(t, ['figlet'])
  const [annRaw, bobRaw] = await openRoom(t, ['ann', 'bob'])
  const ann = present(annRaw), bob = present(bobRaw)
  await createOs(ann, { name: 'dev', sudoTopic: 'sudo', packages: {} })
  await bindOsServices(ann, { name: 'dev', mail: null })
  await claimOsAccount(ann, { name: 'dev', accountName: 'ann' })
  const figlet = present(lockNixCatalogue(source.catalogue, ['test-figlet']).packages.figlet)
  const lock = (why: Record<string, string[] | undefined>) => ({ format: 'chronolog-env-lock/v1',
    packages: Object.fromEntries(Object.entries(why).map(([name, requiredBy]) => [name, { ref: figlet.ref, ...(requiredBy ? { requiredBy } : {}) }])) })
  await provideNixPackages(ann.cas, source, [figlet.ref])
  const installed = async () => Object.keys((await ann.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages).sort()
  const rich = { rich: undefined, 'markdown-it-py': ['rich'], mdurl: ['markdown-it-py'] }
  await applyLock(ann, { lock: lock(rich) })
  assert.equal((await applyLock(ann, { lock: lock(rich) })).changed, false)
  // Somebody else's environment asks for mdurl itself, and does not make it less needed
  assert.equal((await applyLock(ann, { lock: lock({ mdurl: undefined }) })).changed, true)
  assert.deepEqual((await ann.query<{ packages: { mdurl: { requiredBy?: string[] } } }>('os/dev', null)).packages.mdurl.requiredBy, ['*', 'markdown-it-py'])

  const sh = async (cmd: string, app = ann) => {
    const run = await runOnOs(app, { name: 'dev', cmd, writes: ['sudo'] })
    assert.ok(run.result, run.code)
    return run.result
  }
  const oldShell = "the image's shell is older than pkg.rs: build it anew (scripts/build-wasm-tools.ts chronolog-shell)"
  assert.match((await sh('pkg remove mdurl')).stderr, /mdurl stays: markdown-it-py needs it/u, oldShell)
  assert.match((await sh('pkg remove rich')).stdout, /^markdown-it-py goes with rich: nothing else needs it$/mu, oldShell)
  assert.deepEqual(await installed(), ['mdurl'], 'an administrator needs no vote')
  await applyLock(ann, { lock: lock({ ...rich, mdurl: ['*', 'markdown-it-py'] }) })
  await ann.sync()
  await bob.sync()
  await claimOsAccount(bob, { name: 'dev', accountName: 'bob' })

  // What an administrator put there is not bob's to remove, so bob asks (and is the only one here)
  const asked = await sh('pkg remove rich', bob)
  assert.match(asked.stdout, /^markdown-it-py goes with rich: nothing else needs it$/mu)
  const { id, argv } = present((await bob.query<{ id: string, argv: string[] }[]>('sudo', { query: 'recent', arguments: {} }))[0])
  assert.deepEqual(argv, ['chronolog', 'pkg', 'remove', 'markdown-it-py', 'rich'], 'the room votes on every name')
  assert.deepEqual(await runApproved(bob, { id }), { outcome: 'accepted', code: null })
  await bob.sync()
  await ann.sync()
  assert.deepEqual(await installed(), ['mdurl'])
})

test('chronolog env add, remove and apply keep the manifest and the lock', { timeout: 120_000 }, async t => {
  const { dir } = await catalogueFiles(t)
  const before = process.env.CHRONOLOG_NIX_CATALOGUE
  process.env.CHRONOLOG_NIX_CATALOGUE = join(dir, 'nix-catalogue.json')
  t.after(() => { if (before === undefined) delete process.env.CHRONOLOG_NIX_CATALOGUE; else process.env.CHRONOLOG_NIX_CATALOGUE = before })
  const work = tempDir(t, 'nix-env-')
  mkdirSync(join(work, 'store'))
  const files = ['--manifest', join(work, 'env.json'), '--lock', join(work, 'lock.json'), '--store', join(work, 'store/packages.sqlite')]
  const env = (...args: string[]) => runCli(['env', ...args, ...files])
  const file = (name: string) => JSON.parse(readFileSync(join(work, name), 'utf8'))

  assert.deepEqual((await env('search', 'dos') as { spec: string }[]).map(p => p.spec), ['nixpkgs:test-dos2unix'])
  await env('add', 'test-figlet', 'starter:fd')
  assert.deepEqual(file('env.json').packages, { fd: 'starter:fd', 'test-figlet': 'nixpkgs:test-figlet' })
  assert.deepEqual(Object.keys(file('lock.json').packages), ['chkfont', 'fd', 'figlet'])
  await assert.rejects(env('add', 'nixpkgs:rg', 'starter:rg'), /ENV_DUPLICATE_MOUNT:rg: both nixpkgs:rg and starter:rg/u)
  assert.deepEqual(Object.keys(file('lock.json').packages), ['chkfont', 'fd', 'figlet'], 'a failed add changes nothing')

  const [app] = await openRoom(t, ['ann'])
  await createOs(present(app), { name: 'dev', packages: {} })
  const apply = () => runCli(['env', 'apply', '--prune', ...files], { openSession: () => ({ app: present(app) }) }) as Promise<{ installed: { name: string }[], changed: boolean, removed: string[] }>
  assert.deepEqual((await apply()).installed.map(i => i.name), ['chkfont', 'fd', 'figlet'])
  assert.equal((await apply()).changed, false)
  // An edited manifest is locked again by apply itself
  writeFileSync(join(work, 'env.json'), JSON.stringify({ ...file('env.json'), packages: { d: 'nixpkgs:test-dos2unix' } }))
  const next = await apply()
  assert.ok(next.installed.some(i => i.name === 'dos2unix'))
  assert.deepEqual(next.removed, ['chkfont', 'fd', 'figlet'])
  const taken = await runCli(['env', 'remove', 'nixpkgs:test-dos2unix', '--apply', ...files], { openSession: () => ({ app: present(app) }) }) as { removed: unknown, applied: { removed: string[] } }
  assert.deepEqual([taken.removed, taken.applied.removed.includes('dos2unix')], [{ d: 'nixpkgs:test-dos2unix' }, true])
  assert.deepEqual((await present(app).query('os/dev', null)).packages, {})
})

test('a package that needs a newer runtime is refused where it is locked, applied or installed by vote', { timeout: 120_000 }, async t => {
  const { source } = await catalogueFiles(t, ['figlet', 'gnused'])
  const sed = source.catalogue.packages.find(p => p.attr === 'test-gnused')
  assert.ok(sed?.imports?.includes('wasi_ext.sig_next'), 'an entry records what its commands need')
  // A program that does no more than start in a directory records what that takes
  assert.deepEqual(source.catalogue.packages.find(p => p.attr === 'test-figlet')?.imports, ['wasi_ext.proc_chdir', 'wasi_ext.proc_getcwd', 'wasi_ext.proc_ids'])
  const packages = source.catalogue.packages.map(p => p === sed ? { ...p, imports: [...p.imports ?? [], 'wasi_ext.from_the_future'] } : p)
  const newer = { dir: source.dir, catalogue: { ...source.catalogue, packages } }
  const lacks = /RUNTIME_TOO_OLD:.*sed.*needs wasi_ext\.from_the_future.*update @chronolog\/wasm-os/u
  assert.throws(() => lockNixCatalogue(newer.catalogue, ['test-gnused']), lacks)
  await assert.rejects(resolveNixPackage(store(), 'nixpkgs:test-gnused', { catalogue: newer, convert: false }), lacks)

  const [appRaw] = await openRoom(t, ['ann'])
  const app = present(appRaw)
  await createOs(app, { name: 'dev', sudoTopic: 'sudo', packages: { catalogue: await putNixCatalogueMount(app.cas, newer.catalogue) } })
  await bindOsServices(app, { name: 'dev', mail: null })
  await claimOsAccount(app, { name: 'dev', accountName: 'ann' })
  const lock = lockNixCatalogue(source.catalogue, ['test-gnused']) // made by a newer version
  const sedPkg = present(lock.packages.sed)
  sedPkg.imports = ['wasi_ext.from_the_future']
  await assert.rejects(applyLock(app, { lock }), lacks)
  const sh = (cmd: string) => runOnOs(app, { name: 'dev', cmd, writes: ['sudo'] })
  assert.match((await sh('pkg search gnused')).result?.stdout ?? '', /^test-gnused \S+ \[needs a newer page version\]$/mu)
  assert.doesNotMatch((await sh('pkg search figlet')).result?.stdout ?? '', /newer/u)
  assert.match((await sh('pkg add test-gnused')).result?.stderr ?? '', /test-gnused needs a newer page version/u)
  // A request made elsewhere, by an OS that has the runtime
  const asked = await sh(`sudo chronolog pkg install sed=${sedPkg.ref}`)
  assert.equal(asked.result?.exitCode, 0, asked.result?.stderr)
  const { id } = present((await app.query<{ id: string }[]>('sudo', { query: 'recent', arguments: {} }))[0])
  await assert.rejects(runApproved(app, { id }), lacks)
  await assert.rejects(sh(`chronolog pkg install sed=${sedPkg.ref}`), lacks)
  assert.deepEqual((await app.query('os/dev', null)).packages, {})
})
