// SPDX-License-Identifier: MIT
// The `nix` command in an OS: derivations are the ones Nix itself gives, answers are kept on the
// drive for peers and only while they hold, and what it cannot do it says. Needs
// scripts/build-nix-eval.mjs.
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { seedStandardModules } from '@chronolog/materializer'
import { MemoryBytesStore } from '@chronolog/records'
import { nixCataloguePackage } from '../packages/nix-eval/index.mjs'
import { putNixCatalogueMount } from '../packages/wasm-os/src/nix-catalogue.mjs'
import { loadNixCatalogue } from '../packages/wasm-os/src/nix-catalogue-node.mjs'
import { ownArchive } from '../packages/wasm-os/src/nix/catalogue.mjs'
import { bindOsServices, claimOsAccount, createOs, preinstalledPackages, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'
import { runApproved } from '../packages/wasm-os/src/root-run.mjs'

/** @type {LogApplicationSession} */
let app
/** @type {LogApplicationSession} */
let peer
/** @type {import('../packages/wasm-os/src/nix-catalogue.mjs').CataloguePackage} the catalogue's entry */
let nix
/** @type {{ stdout: string }} */
let added
/** @type {unknown} */
let approved
const asked = async () => /** @type {{ id: string, argv: string[] }[]} */ (await app.query('sudo', { query: 'recent', arguments: {} }))

before(async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity(), member = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator, creatorAccountId: 'ann',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'sudo'] }] })
  const open = (/** @type {typeof creator} */ identity) => LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  app = await open(creator)
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  // The catalogue with the nix built here, whose release may not be published yet.
  const { catalogue } = await loadNixCatalogue()
  const { pkg, release } = await nixCataloguePackage(app.cas)
  nix = (await ownArchive(app.cas, pkg, release)).pkg
  const listed = { ...catalogue, packages: [...catalogue.packages.filter(p => p.attr !== 'nix'), nix] }
  const image = await preinstalledPackages(app.cas)
  await createOs(app, { name: 'dev', sudoTopic: 'sudo', packages: { ...image, catalogue: await putNixCatalogueMount(app.cas, listed, { image }) } })
  await bindOsServices(app, { name: 'dev', mail: null })
  await claimOsAccount(app, { name: 'dev', accountName: 'ann' })
  added = await run('pkg add nix')
  const [{ id }] = await asked()
  approved = await runApproved(app, { id })
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: member.publicKeyHex, role: 'writer' })
  peer = await open(member)
  await peer.sync()
  await claimOsAccount(peer, { name: 'dev', accountName: 'bob' })
})
after(async () => {
  await peer?.close()
  await app?.close()
})

/** @param {string} cmd @param {{ exit?: number, on?: LogApplicationSession }} [options] */
async function run(cmd, { exit = 0, on = app } = {}) {
  const r = await runOnOs(on, { name: 'dev', cmd, writes: ['sudo'] })
  const result = present(r.result, `${cmd}: ${r.code}`)
  assert.equal(result.exitCode, exit, `${cmd}: ${result.stderr}`)
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

test('`pkg add nix` asks for the evaluator and nixpkgs, and the approved run installs both', async () => {
  assert.match(added.stdout, /nix/u)
  assert.deepEqual(approved, { outcome: 'accepted', code: null })
  const [{ argv }] = await asked()
  assert.deepEqual(argv, ['chronolog', 'pkg', 'install', ...nix.commands.toSorted((a, b) => a.name < b.name ? -1 : 1).map(c => `${c.name}=${c.ref}`)])
  assert.match((await run('nix --version')).stdout, /2\.35\.3/u)
  assert.match((await run('cat /pkg/nix/lib/NOTICE /pkg/nix/lib/COPYING')).stdout, /releases\/download\/nix-eval-.*GNU LESSER GENERAL PUBLIC LICENSE/su)
  assert.match((await run('pkg add nix')).stdout, /already installed/u)
  assert.match((await run('nixpkgs', { exit: 2 })).stderr, /the source tree nix reads, not a command/u)
})

test('an expression has its value; one with an error says where', async () => {
  assert.equal((await run("nix eval --json --expr 'builtins.map (x: x * x) [ 1 2 3 ]'")).stdout.trim(), '[1,4,9]')
  const { stdout, stderr } = await run("nix eval --expr '1 + \"a\"'", { exit: 1 })
  assert.equal(stdout, '')
  assert.match(stderr, /cannot add a string to an integer/u)
})

test('the derivation of hello is the one Nix gives', async () => {
  // Nix 2.22: nix-instantiate <nixpkgs at the revision flake.lock pins> -A hello
  const drv = '/nix/store/0mvzg2dqivqc8ndvy2dxsh1zx9385ysn-hello-2.12.3.drv'
  assert.equal((await run('nix eval --raw nixpkgs#hello.drvPath')).stdout, drv)
  assert.equal((await run("nix-instantiate '<nixpkgs>' -A hello")).stdout.trim(), drv)
  const { stderr } = await run('nix eval nixpkgs#helo.drvPath', { exit: 1 })
  assert.match(stderr, /helo/u)
})

test('an answer kept on the drive serves a peer, until a file it read changes', async () => {
  await run("mkdir -p /mnt/shared/p && cd /mnt/shared/p && echo '{ n = import ./n.nix; }' > default.nix && echo 41 > n.nix")
  const ask = 'nix eval --stats -f /mnt/shared/p/default.nix n'
  const first = await run(ask)
  assert.equal(first.stdout.trim(), '41')
  assert.doesNotMatch(first.stderr, /answered from the drive/u)
  await peer.sync()
  const shared = await run(ask, { on: peer })
  assert.equal(shared.stdout.trim(), '41')
  assert.match(shared.stderr, /answered from the drive/u)
  await run('echo 42 > /mnt/shared/p/n.nix')
  const changed = await run(ask)
  assert.equal(changed.stdout.trim(), '42')
  assert.doesNotMatch(changed.stderr, /answered from the drive/u)
})

test('a second account evaluates what nobody has, and its answer is kept too', async () => {
  await run("nix eval --expr '10 + 1'")
  await peer.sync()
  const ask = "nix eval --stats --expr '20 + 2'"
  assert.equal((await run(ask, { on: peer })).stdout.trim(), '22')
  await app.sync()
  const kept = await run(ask)
  assert.equal(kept.stdout.trim(), '22')
  assert.match(kept.stderr, /answered from the drive/u)
})

test('a plan has every derivation after its inputs; without one, nothing is said to be built', async () => {
  await run(`cat > app.nix <<'END'
let
  tool = derivation { name = "tool-1.0"; system = "x86_64-linux"; builder = "/bin/sh"; args = [ "-c" "echo tool > $out" ]; };
in derivation { name = "app-1.0"; system = "x86_64-linux"; builder = "/bin/sh"; args = [ "-c" "cat \${tool} \${builtins.toFile "note" "a note"} > $out" ]; }
END`)
  const plan = JSON.parse((await run('nix build -f app.nix --plan -')).stdout)
  assert.equal(plan.format, 'chronolog-nix-plan/v1')
  // Nix 2.22: nix-instantiate app.nix
  assert.deepEqual(plan.roots, ['/nix/store/1niyyz4p3l7rpgf0j2cd4v1gf3mmrcpk-app-1.0.drv'])
  const order = Object.keys(plan.derivations)
  assert.equal(order.length, 2)
  assert.ok(plan.derivations[order[1]].includes(order[0]), 'the tool comes first')
  assert.deepEqual(Object.values(plan.sources), [{ text: 'a note' }])
  const { stdout, stderr } = await run('nix build -f app.nix', { exit: 1 })
  assert.equal(stdout, '')
  assert.match(stderr, /nothing was built/u)
})

test('a converted package runs through nix, with its arguments, streams and exit status', async () => {
  const { stdout } = await run('figlet hi')
  assert.equal((await run('nix run nixpkgs#figlet -- hi')).stdout, stdout)
  assert.equal((await run("printf 'b\\na\\n' | nix shell nixpkgs#gnused nixpkgs#figlet --command sed s/a/c/")).stdout, 'b\nc\n')
  assert.equal((await run("nix shell nixpkgs#figlet -c sh -c 'exit 3'", { exit: 3 })).stderr, '')
  assert.match((await run('nix shell nixpkgs#gawk -c awk 1', { exit: 1 })).stderr, /awk of gawk uses Wasm exceptions/u)
  assert.match((await run('nix run nixpkgs#hello -- --version')).stdout, /^hello \(GNU Hello\) 2\.12\.3/u)
})

test('a package is known by its derivation: another build of it is not run in its place', async () => {
  const { stdout } = await run('figlet hi')
  assert.equal((await run("nix run --expr '(import <nixpkgs> { }).figlet' -- hi")).stdout, stdout)
  const other = await run("nix run --expr '(import <nixpkgs> { }).figlet.overrideAttrs { patches = [ ]; }' -- hi", { exit: 1 })
  assert.equal(other.stdout, '')
  assert.match(other.stderr, /is figlet-2\.2\.5, and the one converted to WebAssembly is another build: figlet 2\.2\.5/u)
  assert.match((await run('nix run nixpkgs#vim', { exit: 1 })).stderr, /'nixpkgs#vim' \(vim-[\d.]+\) has not been converted/u)
})

test('a converted package that is not here is asked for as `pkg add` asks', async () => {
  const before = (await asked()).length
  const { stdout, stderr } = await run('echo text | nix run nixpkgs#par -- 20', { exit: 1 })
  assert.equal(stdout, '', 'what is said about it is not taken for its output')
  assert.match(stderr, /par 1\.53\.0 is not installed yet, so nothing ran/u)
  const [{ argv }] = await asked()
  assert.deepEqual(argv.slice(0, 3), ['chronolog', 'pkg', 'install'])
  assert.match(argv[3], /^par=cas:sha256-/u)
  await run('nix profile install nixpkgs#par')
  await run('pkg add par')
  assert.deepEqual((await asked()).slice(0, 3).map(request => request.argv), [argv, argv, argv])
  await run('nix profile install nixpkgs#vim', { exit: 1 })
  assert.equal((await asked()).length, before + 3, 'nothing is asked for what there is none of')
})
