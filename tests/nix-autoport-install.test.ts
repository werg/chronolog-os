// SPDX-License-Identifier: MIT
// A real nixpkgs conversion (cmark, from packages/nix-autoport/artifacts) published to a signed
// `chronolog/registry` log and installed on an OS: directly by an administrator, and by a member
// only through a passed root vote. Then the preinstalled image every new OS starts with.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, signMLDSA65Sync, type LogSubmission } from '@chronolog/peer-session'
type LogSubmissionUpdate = LogSubmission['updates'][number]
import { MemoryBytesStore } from '@chronolog/records'
import { packageOutput, validateOutput } from '../packages/wasm-os/src/nix/convert.ts'
import { matchRelease, publishConverted, readPackageManifest } from '../packages/wasm-os/src/nix/publish.ts'
import { ATTESTATION_FORMAT, attestationMessage, verifyRelease } from '../packages/wasm-os/src/release-trust.ts'
import { openScratchLog, smokeWasi } from '../packages/wasm-os/src/nix/smoke.ts'
import { bindOsServices, claimOsAccount, createOs, PREINSTALLED_DIR, requireImageFiles, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement } from './helpers.ts'
import { casRef, putBlobDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { attestBuild, createPackageRegistry, installFromRegistry, publishRegistryPackage, rootInstallRequest, searchRegistry } from '../packages/wasm-os/src/registry.ts'
import { staticElf } from './nix-autoport-fixtures/elf.ts'
import { present } from './present.ts'

requireImageFiles()
const preinstalled = () => JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'preinstalled.json'), 'utf8'))
const artifact = (attr: string) => resolve(PREINSTALLED_DIR, 'artifacts', attr)
const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } })

async function openLog(t: test.TestContext, topics: { domain: string, topic: string }[], names: string[]) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator, domains: [{ domain: present(topics[0]).domain, isDefaultDomain: true, topics: topics.map(x => x.topic) }] })
  const apps: Record<string, LogApplicationSession> = {}
  for (const name of names) {
    const identity = name === names[0] ? creator : createLogIdentity()
    if (identity !== creator) await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: identity.publicKeyHex, role: 'writer' })
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false,
      derive: { policy: { mode: 'execute' } } })
    apps[name] = app
    t.after(() => app.close())
    await app.sync()
  }
  const replica = async () => {
    const app = await LogApplicationSession.open({ genesis, host, identity: createLogIdentity(), store: new MemoryBytesStore(), syncIntervalMs: 0,
      prefetch: false, derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  return { ...apps, replica } as Record<string, LogApplicationSession> & { replica: () => Promise<LogApplicationSession> }
}

async function settleOn(app: LogApplicationSession, _domain: string, updates: LogSubmissionUpdate[], operationId = `op.${globalThis.crypto.randomUUID()}`) {
  const done = await (await app.submit({ operationId, updates, attest: true })).materialized()
  await app.sync()
  return done.outcome === 'accepted' ? 'accepted' : done.rejectionCode
}
const settle = (app: LogApplicationSession, updates: LogSubmissionUpdate[], operationId?: string) => settleOn(app, 'os', updates, operationId)

test('a converted nixpkgs package publishes with its recipe and installs by an administrator or a passed root vote', { timeout: 300_000 }, async t => {
  const index = preinstalled()
  const dir = artifact('cmark')
  const entry = index.packages.find((p: { attr: string }) => p.attr === 'cmark')
  const validation = validateOutput(dir)
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))

  // Smoke-run the converted command under the OS runtime, as `convert` does.
  const scratch = await openScratchLog()
  t.after(() => scratch.app.close())
  const trial = await packageOutput(scratch.app.cas, dir, { validation })
  const smoked = await smokeWasi(scratch.app, trial.commands)
  assert.equal(present(smoked.cmark).pass, true, JSON.stringify(smoked.cmark))
  const smoke = { pass: true, commands: smoked }

  const publisher = present((await openLog(t, [{ domain: 'registry', topic: 'packages' }], ['publisher'])).publisher)
  await createPackageRegistry(publisher)
  const build = { drvPath: null, outPath: null, narHash: entry.narHash } as unknown as NonNullable<Parameters<typeof packageOutput>[2]>['build']
  const pkg = await packageOutput(publisher.cas, dir, { build, validation, smoke })
  await assert.rejects(publishConverted(publisher, { ...pkg, validation: { ...validation, ok: false } }), /AUTOPORT_PACKAGE_NOT_VALIDATED/u,
    'an output that failed validation is not published')
  await assert.rejects(publishConverted(publisher, { ...pkg, smoke: { pass: false, commands: {} } }), /AUTOPORT_PACKAGE_NOT_SMOKE_TESTED/u,
    'a WASI command that did not run is not published')
  const [releaseRaw] = await publishConverted(publisher, pkg)
  const release = present(releaseRaw)
  assert.deepEqual([release.name, release.version, release.runtime, release.drvRef, release.pkgRef],
    ['cmark', entry.version, 'wasi-proc-v3', pkg.ref, present(pkg.commands[0]).pkgRef])
  const [againRaw] = await publishConverted(publisher, pkg)
  const again = present(againRaw)
  assert.equal(again.pkgRef, release.pkgRef, 'publishing the same release again answers with the first one')
  assert.deepEqual((await searchRegistry(publisher, { query: 'CommonMark OR cmark' }) as unknown as { name: string }[]).map(hit => hit.name), ['cmark'])
  const manifest = await readPackageManifest(publisher.cas, present(release.drvRef))
  assert.deepEqual(manifest.recipe, { format: 'chronolog-autoport-recipe/v1', nixpkgsRev: index.nixpkgsRev, attr: 'cmark', target: 'wasi',
    overlaySha256: entry.overlaySha256, drvPath: null }, 'the drvRef names the nixpkgs revision, attribute and overlay')
  assert.equal(manifest.output.narHash, entry.narHash)

  const room = await openLog(t, [{ domain: 'os', topic: 'os/dev' }, { domain: 'os', topic: 'vfs' }, { domain: 'os', topic: 'sudo' }], ['admin', 'bob', 'cat'])
  const admin = present(room.admin), bob = present(room.bob), cat = present(room.cat)
  await createOs(admin, { name: 'dev', sudoTopic: 'sudo', packages: {}, installs: 'administrators' })
  await bindOsServices(admin, { name: 'dev', mail: null })
  await claimOsAccount(admin, { name: 'dev', accountName: 'ann' })
  for (const [name, app] of Object.entries({ bob, cat })) await claimOsAccount(app, { name: 'dev', accountName: name })
  await Promise.all([admin.sync(), bob.sync(), cat.sync()])

  await assert.rejects(installFromRegistry(bob, { registryApp: publisher, osName: 'dev', pkgName: 'cmark' }), /OS_INSTALL_PACKAGE_REFUSED:os:admin_only/u,
    'where administrators install, a member cannot without a root vote')
  const request = await rootInstallRequest(bob, { registryApp: publisher, pkgName: 'cmark' })
  assert.deepEqual(request.argv, ['chronolog', 'pkg', 'install', 'cmark', release.pkgRef])
  const asked = await runOnOs(bob, { name: 'dev', cwd: '/mnt', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '2' },
    cmd: `sudo chronolog pkg install cmark ${release.pkgRef}` })
  assert.equal(asked.result?.exitCode, 0, asked.code ?? asked.result?.stderr)
  await admin.sync()
  const vote = present((await admin.query<{ id: string, argv: string[], cwd: string, status: string }[]>('sudo', { query: 'recent', arguments: {} }))[0])
  assert.deepEqual([vote.argv, vote.status], [request.argv, 'voting'], 'the room votes on exactly the install argv')
  const rootRun = (operationId?: string) => settle(bob, [
    { topic: 'os/dev', command: 'run', input: { command: { argv: vote.argv, cwd: vote.cwd }, brings: [release.pkgRef] } },
    update('sudo', 'execute', { id: vote.id }),
  ], operationId)
  assert.equal(await rootRun(), 'os:sudo_not_approved', 'no install before the vote passes')
  assert.equal((await bob.query<{ packages: Record<string, { ref: string }> }>('os/dev', null)).packages.cmark, undefined)
  // cat votes once its device has bob's request; no finality wait (a passed vote is checked when
  // the root run folds, and a refusal there is an ordinary rejection).
  await cat.sync()
  assert.equal(await settle(cat, [update('sudo', 'vote', { id: vote.id, approve: true })]), 'accepted')
  await bob.sync()
  assert.equal(await rootRun('root-install'), 'accepted')
  assert.equal(present((await bob.query<{ packages: Record<string, { ref: string }> }>('os/dev', null)).packages.cmark).ref, release.pkgRef, 'the passed vote installed the release')

  const rendered = await runOnOs(bob, { name: 'dev', cmd: "printf '# Hello *nix*\\n' | cmark" })
  assert.ok(rendered.result)
  assert.deepEqual([rendered.result.exitCode, rendered.result.stdout], [0, '<h1>Hello <em>nix</em></h1>\n'], rendered.result.stderr)

  const direct = await installFromRegistry(admin, { registryApp: publisher, osName: 'dev', pkgName: 'cmark', targetPkgName: 'commonmark' })
  assert.deepEqual([direct.backend, direct.ref], ['wasi-proc-v3', release.pkgRef], 'an administrator installs directly')
  await admin.sync()
  const replica = await room.replica()
  assert.deepEqual(await replica.query('os/dev', null), await admin.query('os/dev', null), 'a re-executing replica reaches the same OS state')
})

test('a new OS starts with the preinstalled nixpkgs commands; an empty package map is a bare image', { timeout: 300_000 }, async t => {
  const { app } = await openScratchLog(['vfs', 'os/smoke', 'os/bare', 'os/smoke-eh'])
  t.after(() => app.close())
  const index = preinstalled()
  const commands = index.packages.flatMap((p: { commands: string[] }) => p.commands)
  await createOs(app, { name: 'smoke' })
  const hello = await runOnOs(app, { name: 'smoke', cmd: '/pkg/hello; /pkg/cmark --version; echo x | /pkg/xxd' })
  assert.ok(hello.result)
  assert.equal(hello.result.exitCode, 0, hello.result.stderr)
  assert.equal(hello.result.stdout.split('\n')[0], 'Hello, world!')
  assert.match(hello.result.stdout, /^cmark \d+\.\d+\.\d+/mu)
  assert.match(hello.result.stdout, /^00000000: 780a/mu)
  const figlet = await runOnOs(app, { name: 'smoke', cmd: '/pkg/figlet Hi' })
  assert.ok(figlet.result)
  assert.equal(figlet.result.exitCode, 0, 'figlet reads its fonts from the carried share/ tree: ' + figlet.result.stderr)
  assert.ok(figlet.result.stdout.split('\n').length >= 5)

  // A wasi-posix command (libchronolog-posix): sqlite's .system runs /pkg/sh through system().
  assert.equal(index.packages.find((p: { attr: string }) => p.attr === 'sqlite')?.target, 'wasi-posix', 'sqlite is preinstalled from the wasi-posix target')
  const sqlite = await runOnOs(app, { name: 'smoke', cmd: `printf 'select 6*7;\\n.system echo from-system\\n' | /pkg/sqlite3 :memory:` })
  assert.ok(sqlite.result)
  assert.equal(sqlite.result.stdout, '42\nfrom-system\n', sqlite.result.stderr)

  await createOs(app, { name: 'bare', packages: {} })
  const bare = await runOnOs(app, { name: 'bare', cmd: '/pkg/hello' })
  assert.ok(bare.result)
  assert.notEqual(bare.result.exitCode, 0, 'a bare image has no /pkg commands')

})

test('a static rv64 release installs into the drive for reducer machines, never into the OS image', { timeout: 120_000 }, async t => {
  const publisher = present((await openLog(t, [{ domain: 'registry', topic: 'packages' }], ['publisher'])).publisher)
  await createPackageRegistry(publisher)
  const elf = staticElf()
  const data = new TextEncoder().encode('x'.repeat(70_000))
  const { ref } = await putTreeDag(publisher.cas, { 'bin/hello': elf, 'lib/share/hello/big.txt': data }, 'public')
  await publishRegistryPackage(publisher, { name: 'hello', version: '2.12.3', pkgRef: ref, runtime: 'linux-rv64-static' })

  const { app } = await openScratchLog(['vfs'])
  t.after(() => app.close())
  await assert.rejects(rootInstallRequest(app, { registryApp: publisher, pkgName: 'hello' }), /REGISTRY_RUNTIME_NOT_WASI:linux-rv64-static/u,
    'root votes install OS packages; machine commands are drive files')
  const installed = await installFromRegistry(app, { registryApp: publisher, osName: 'dev', pkgName: 'hello' })
  assert.deepEqual([installed.backend, installed.path], ['linux-rv64', '/pkg/hello/bin/hello'], 'a linux-rv64-static release goes to the drive')
  const query = (input: unknown) => app.query('vfs', input)
  const read = async (path: string) => {
    const { size } = await query({ query: 'stat', arguments: { path } }) as { size: number }
    const parts: Buffer[] = []
    for (let offset = 0; offset < size; offset += 65536) {
      parts.push(Buffer.from((await query({ query: 'readRange', arguments: { path, offset, length: Math.min(65536, size - offset) } }) as { base64: string }).base64, 'base64'))
    }
    return Buffer.concat(parts)
  }
  assert.deepEqual(new Uint8Array(await read('/pkg/hello/bin/hello')), elf)
  assert.equal((await read('/pkg/hello/lib/share/hello/big.txt')).length, data.length, 'data larger than one drive part is appended in order')
  assert.equal((await query({ query: 'stat', arguments: { path: '/pkg/hello/bin/hello' } }) as { mode: number }).mode & 0o777, 0o755, 'the command is executable on the drive')
})

test('a release is trusted only from a trusted publisher with a quorum of signed matching rebuilds', { timeout: 120_000 }, async t => {
  const publisher = present((await openLog(t, [{ domain: 'registry', topic: 'packages' }], ['publisher'])).publisher)
  await createPackageRegistry(publisher)
  const { ref } = await putTreeDag(publisher.cas, { 'bin/hello': staticElf() }, 'public')
  const recipe = { format: 'chronolog-autoport-recipe/v1', nixpkgsRev: 'r', attr: 'hello', target: 'rv64', overlaySha256: 'o' }
  const drvRef = casRef((await putBlobDag(publisher.cas, new TextEncoder().encode(JSON.stringify({ recipe })), 'public')).hash)
  await publishRegistryPackage(publisher, { name: 'hello', version: '1', pkgRef: ref, runtime: 'linux-rv64-static', drvRef })
  const resolve = () => publisher.query<Parameters<typeof verifyRelease>[0]>('packages', { query: 'resolve', arguments: { name: 'hello' } })
  const [alice, bob, mallory] = [createLogIdentity(), createLogIdentity(), createLogIdentity()]
  const trust = { publishers: [publisher.publicKeyHex], builders: [alice.publicKeyHex, bob.publicKeyHex], quorum: 2 }

  assert.equal(verifyRelease(await resolve(), { ...trust, publishers: [alice.publicKeyHex] }).reason, 'untrusted-publisher',
    'a release from an unlisted publisher is refused')
  assert.deepEqual(verifyRelease(await resolve(), trust), { ok: false, reason: 'rebuild-quorum', builders: [] },
    'a release without rebuilds is short of the quorum')
  const attest = (identity: ReturnType<typeof createLogIdentity>, extra: Record<string, unknown> = {}) => attestBuild(publisher, { identity, outputRef: ref, drvRef, runtime: 'linux-rv64-static', ...extra })
  await attest(alice)
  await attest(mallory)
  const otherRecipe = casRef((await putBlobDag(publisher.cas, new TextEncoder().encode('{}'), 'public')).hash)
  await attest(bob, { drvRef: otherRecipe })
  await attest(bob, { runtime: 'wasi-proc-v3' })
  const partial = verifyRelease(await resolve(), trust)
  assert.deepEqual([partial.ok, partial.builders], [false, [alice.publicKeyHex]],
    'only trusted builders who rebuilt the same recipe for the same runtime count')
  const forged = attestBuild({ ...publisher, submit: async (request: Parameters<typeof publisher.submit>[0]) => {
    const args = present((request.updates as unknown as readonly { input: { arguments: { attestation: { signer: string } } } }[])[0]).input.arguments
    args.attestation.signer = bob.publicKeyHex
    return publisher.submit(request)
  }, caughtUp: () => publisher.caughtUp() } as unknown as typeof publisher, { identity: alice, outputRef: ref, drvRef, runtime: 'linux-rv64-static' })
  await assert.rejects(forged, /REGISTRY_ATTEST_REFUSED:attestation_signature_failed/u, 'the registry verifies each attestation signature')
  await assert.rejects(installFromRegistry(publisher, { registryApp: publisher, osName: 'dev', pkgName: 'hello', trust }),
    /REGISTRY_RELEASE_UNTRUSTED:rebuild-quorum/u, 'install refuses a release short of the rebuild quorum')
  await attest(bob)
  assert.deepEqual(verifyRelease(await resolve(), trust), { ok: true, reason: null, builders: [alice.publicKeyHex, bob.publicKeyHex] })

  const release = present(await resolve())
  const manifest = { recipe, output: { narHash: 'sha256-x' } }
  const rebuilt = { recipe, output: { narHash: 'sha256-x' }, runtime: 'linux-rv64-static', commands: [{ name: 'hello', pkgRef: ref }] }
  assert.deepEqual(matchRelease(release, manifest, rebuilt), { ok: true, mismatch: [] })
  assert.deepEqual(matchRelease(release, manifest, { ...rebuilt, output: { narHash: 'sha256-y' }, commands: [{ name: 'hello', pkgRef: otherRecipe }] }).mismatch,
    ['narHash', 'pkgRef'], 'a rebuild that differs is not attested')
  assert.deepEqual(matchRelease(release, manifest, { ...rebuilt, recipe: { ...recipe, overlaySha256: 'p' } }).mismatch, ['recipe.overlaySha256'])
})

test('a root install request refuses a release that any audit marked revoked, as a direct install does', { timeout: 120_000 }, async t => {
  const publisher = present((await openLog(t, [{ domain: 'registry', topic: 'packages' }], ['publisher'])).publisher)
  await createPackageRegistry(publisher)
  const { commands: [cmarkRaw] } = await packageOutput(publisher.cas, artifact('cmark'), { validation: validateOutput(artifact('cmark')) })
  const cmark = present(cmarkRaw)
  await publishRegistryPackage(publisher, { name: 'cmark', version: '1', pkgRef: cmark.pkgRef })
  const { app } = await openScratchLog(['vfs'])
  t.after(() => app.close())
  const request = await rootInstallRequest(app, { registryApp: publisher, pkgName: 'cmark' })
  assert.deepEqual(request.argv, ['chronolog', 'pkg', 'install', 'cmark', cmark.pkgRef], 'an unaudited release can be put to a root vote')

  // Any registry writer may record an audit; the registry reducer marks the release revoked for it.
  const auditor = createLogIdentity()
  const payload = { format: ATTESTATION_FORMAT, kind: 'audit', outputRef: cmark.pkgRef, verdict: 'revoked' }
  const signature = Buffer.from(signMLDSA65Sync(auditor.signingSeed, attestationMessage(payload))).toString('hex')
  assert.equal(await settleOn(publisher, 'registry', [update('packages', 'attest', { attestation: { payload, signer: auditor.publicKeyHex, signature } })]), 'accepted')
  const versions = await publisher.query<{ revoked?: boolean }[]>('packages', { query: 'versions', arguments: { name: 'cmark' } })
  assert.equal(present(versions[0]).revoked, true, 'the registry lists the audited release as revoked')
  await assert.rejects(installFromRegistry(app, { registryApp: publisher, osName: 'dev', pkgName: 'cmark' }), /REGISTRY_PACKAGE_REVOKED:cmark@1/u)
  await assert.rejects(rootInstallRequest(app, { registryApp: publisher, pkgName: 'cmark' }), /REGISTRY_PACKAGE_REVOKED:cmark@1/u,
    'a member cannot ask the room to install a release an audit revoked')
})
