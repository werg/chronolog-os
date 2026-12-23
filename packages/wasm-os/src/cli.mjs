#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ContentAddressedStore } from '@chronolog/peer-session/kernel'
import { NativeBytesStore } from '@chronolog/peer-session/native'
import { publishLockedStarter } from './registry.mjs'
import { resolveCoreLock } from './core.mjs'
import { addPackages, envDigest, listPackages, removedMounts, removePackages, searchPackages } from './env-edit.mjs'
import { ENV_PRESETS, lockEnv, diffEnv, applyEnv, executionPolicy } from './env.mjs'
import { nixSpecAttr } from './nix-catalogue.mjs'
import { proveProcess, verifyProcessProof } from './zk.mjs'
import { readStarterPackageBytes } from './packages.mjs'
import { stoppedCommands, stopSummary, takeBackCommand } from './stopped.mjs'

/** @typedef {import('./shapes.mjs').Session} Session */
/** @typedef {import('./env.mjs').EnvManifest & { corePreset?: string, requireCore?: boolean }} CoreManifest a manifest that asks for a signed Core preset */

const help = `chronolog env init [--preset web|python|coding|data|systems|full|minimal] [--channel core]
  [--execution-policy auto|wasm-only|linux-rv64|linux-arm64]
chronolog env search [word...]                     what can be added: converted nixpkgs packages and built-in tools
chronolog env add <package...> [--apply --session host.mjs]
  figlet or nixpkgs:figlet, pypi:rich, npm:nanoid, starter:rg, oci://...; writes the manifest and the lock
chronolog env remove <package...> [--apply --session host.mjs]
chronolog env list
chronolog env apply --session host.mjs [--os dev] [--prune]   (locks a new or changed manifest itself)
chronolog env diff --session host.mjs [--os dev] [--prune]    (what apply would change)
chronolog env lock [--session host.mjs] [--precompile]
chronolog pkg import <oci://...|pypi:name==version|npm:name@range> --name mount [--session host.mjs]
chronolog pkg publish --name starterMount --channel core --session host.mjs
chronolog pkg convert <nixpkgs attr> [--target wasi|wasi-posix|rv64] [--channel core --session host.mjs]   (needs Nix)
chronolog pkg check <nixpkgs attr>...                    (a guess without a build; needs Nix and a Chronolog OS checkout)
chronolog pkg attest <release name> --channel core --session host.mjs   (rebuild, compare, sign)
chronolog os stopped --session host.mjs                  the commands the page stands still at, and who may take them back
chronolog os take-back <fact id> --session host.mjs [--yes]   (drops that command for everyone; cannot be undone)
chronolog zk prove [--jet] [--stdin file] [--env K=V]... [--fuel N] [--memory N] [--out proof.json]
  [--work dir] [--prover path] -- <module.wasm|starter-package> [args...]
chronolog zk verify <proof.json> [--jet-image hex]   (a chronolog-wasi-process-proof/v2 bundle; shows what
  the pinned proof guest did, which can differ from the runtime: docs/ZK_PROCESSES.md)
Options: --manifest path --lock path --store path`
const encode = (/** @type {unknown} */ value) => JSON.stringify(value, null, 2) + '\n'
const json = async (/** @type {string} */ path) => JSON.parse(await readFile(path, 'utf8'))

async function runZk(/** @type {string[]} */ args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      jet: { type: 'boolean' }, stdin: { type: 'string' }, env: { type: 'string', multiple: true },
      fuel: { type: 'string', default: '1000000000' }, memory: { type: 'string', default: String(16 * 1024 * 1024) },
      out: { type: 'string', default: 'proof.json' }, work: { type: 'string', default: '.chronolog/zk' },
      prover: { type: 'string' }, po2: { type: 'string' }, 'jet-image': { type: 'string' },
      store: { type: 'string', default: '.chronolog/packages.sqlite' },
    },
  })
  const [action, ...rest] = positionals
  if (action === 'verify' && rest.length === 1) {
    const { statement } = await verifyProcessProof(await readFile(rest[0], 'utf8'), { trustedJetImage: values['jet-image'] })
    return statement
  }
  if (action !== 'prove' || rest.length === 0) throw new Error(help)
  const [command, ...commandArgs] = rest
  const wasmBytes = command.endsWith('.wasm') ? new Uint8Array(await readFile(command)) : readStarterPackageBytes(command)
  if (!wasmBytes) throw new Error(`ZK_COMMAND_UNKNOWN:${command}`)
  const env = Object.fromEntries((values.env ?? []).map(kv => {
    const at = kv.indexOf('=')
    if (at <= 0) throw new Error(`ZK_ENV_INVALID:${kv}`)
    return [kv.slice(0, at), kv.slice(at + 1)]
  }))
  const { bundle, stats } = await proveProcess({
    wasmBytes, args: [command.replace(/^.*\//u, '').replace(/\.wasm$/u, ''), ...commandArgs], env,
    stdin: values.stdin ? new Uint8Array(await readFile(values.stdin)) : new Uint8Array(0),
    maxFuel: Number(values.fuel), maxMemoryBytes: Number(values.memory), jet: values.jet === true,
    prover: values.prover, workDir: /** @type {string} */ (values.work), // has a default po2: values.po2 === undefined ? undefined : Number(values.po2),
  })
  const text = JSON.stringify(bundle) + '\n'
  await writeFile(/** @type {string} */ (values.out), text) // has a default
  // Keep the bundle in the local content store as well: `cas:` names it everywhere.
  const storePath = resolve(/** @type {string} */ (values.store)) // has a default
  await mkdir(dirname(storePath), { recursive: true })
  const store = await NativeBytesStore.open(storePath)
  try {
    const { putBlobDag } = await import('@chronolog/peer-session/kernel')
    const { hash } = await putBlobDag(new ContentAddressedStore({ store }), new TextEncoder().encode(text), 'public')
    const journal = Buffer.from(bundle.blobs[bundle.certificate.proof.journalRef], 'base64').toString('utf8')
    return { out: values.out, ref: `cas:sha256-${hash}`, statement: JSON.parse(journal), stats }
  } finally {
    await store.close()
  }
}

/**
 * A channel a host configures: the registry's app, or the app itself.
 * @typedef {Session & { app?: Session, topic?: string, auditors?: string[], exactVersions?: boolean }} CliChannel
 */
/**
 * What `--session host.mjs` (or an embedding host) provides.
 * @typedef {object} CliOwner
 * @property {Session} [app]
 * @property {Record<string, CliChannel>} [channels]
 * @property {Omit<Parameters<typeof resolveCoreLock>[1], 'cas' | 'preset'> & { requiredPreset?: string, locks?: Record<string, Parameters<typeof resolveCoreLock>[0]> }} [core]
 * @property {typeof fetch} [fetchFn]
 * @property {readonly string[]} [hostRoots] content roots the log's host holds whole (its nixpkgs catalogue)
 * @property {import('./env.mjs').LockEnvOptions['verifyPublishers']} [verifyPublishers]
 * @property {import('./env.mjs').LockEnvOptions['ociMirrors']} [ociMirrors]
 * @property {{ signingSeed?: Uint8Array }} [builderIdentity]
 * @property {{ signingSeed?: Uint8Array }} [identity]
 * @property {() => unknown} [close]
 */
/** Where a page stands still, and taking back the command it stands still at. @param {string[]} args @param {OpenSession} [openSession] */
async function runOs(args, openSession) {
  const { values, positionals: [action, factId, ...more] } = parseArgs({
    args, allowPositionals: true, options: { session: { type: 'string' }, yes: { type: 'boolean' } },
  })
  if (more.length || !(action === 'stopped' ? factId === undefined && !values.yes : action === 'take-back' && factId)) throw new Error(help)
  const owner = await (await sessionOpener(values.session, openSession))?.()
  try {
    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    const { app } = owner
    await app.caughtUp()
    if (action === 'stopped') return stoppedCommands(app).map(stopSummary)
    const { stopped, ...taken } = await takeBackCommand(app, factId, { confirmed: values.yes === true }).catch(error => {
      if (error.code === 'OS_TAKE_BACK_UNCONFIRMED') throw new Error(`${error.stopped.takeBack.confirm} Add --yes to do it.`, { cause: error })
      throw error
    })
    return { ...taken, stopped: stopped.map(stopSummary) }
  } finally {
    await owner?.close?.()
  }
}

/** Only an explicit host argument may load code. @param {string | undefined} path @param {OpenSession} [openSession] */
async function sessionOpener(path, openSession) {
  if (!path) return openSession
  const module = await import(pathToFileURL(resolve(path)).href)
  if (typeof module.openSession !== 'function') throw new Error(`ENV_SESSION_INVALID: ${path} must export async function openSession()`)
  return /** @type {OpenSession} */ (module.openSession)
}

/** @typedef {() => CliOwner | undefined | Promise<CliOwner | undefined>} OpenSession */

/**
 * @param {string[]} args
 * @param {{ openSession?: OpenSession }} [host]
 * @returns {Promise<unknown>} what the command prints
 */
export async function runCli(args, { openSession } = {}) {
  if (args[0] === 'zk') return runZk(args.slice(1))
  if (args[0] === 'os') return runOs(args.slice(1), openSession)
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      preset: { type: 'string', default: 'web' }, os: { type: 'string', default: 'dev' },
      precompile: { type: 'boolean' }, apply: { type: 'boolean' },
      channel: { type: 'string' }, session: { type: 'string' }, name: { type: 'string' }, prune: { type: 'boolean' },
      'execution-policy': { type: 'string' },
      manifest: { type: 'string' }, target: { type: 'string' },
      lock: { type: 'string', default: 'chronolog.lock.json' },
      store: { type: 'string', default: '.chronolog/packages.sqlite' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) return help
  const [group, action, spec] = positionals
  const manifestPath = values.manifest ??= 'chronolog.env.json'
  if (group === 'env' && positionals.length === 2 && action === 'init') {
    if (!Object.hasOwn(ENV_PRESETS, values.preset)) throw new Error('ENV_PRESET_INVALID')
    const starter = /** @type {Record<string, import('./env.mjs').EnvManifest>} */ (ENV_PRESETS)[values.preset]
    const curated = ['web', 'python', 'data', 'systems'].includes(values.preset)
    if (values.channel && (!curated || values.channel !== 'core')) throw new Error('CORE_PRESET_INVALID')
    // Keep the starter available offline. A configured host can resolve the
    // signed replacement for an unmodified preset during env lock.
    /** @type {CoreManifest} */
    const manifest = { ...starter }
    if (curated) manifest.corePreset = values.preset
    if (values.channel) manifest.requireCore = true
    if (values['execution-policy'] !== undefined) manifest.executionBackend = executionPolicy(values['execution-policy'])
    await writeFile(manifestPath, encode(manifest), { flag: 'wx' })
    return { manifest: manifestPath }
  }
  if (values['execution-policy'] !== undefined) throw new Error(help)
  if (group === 'pkg' && ['check', 'convert', 'attest'].includes(action) && positionals.length >= 3) {
    return nixPackage(action, positionals.slice(2), values, openSession)
  }
  const importing = group === 'pkg' && action === 'import' && values.name && spec && positionals.length === 3
  const publishing = group === 'pkg' && action === 'publish' && values.name && values.channel && positionals.length === 2
  const editing = group === 'env' && (action === 'add' || action === 'remove')
  if (!importing && !publishing && !(editing && spec) && !(group === 'env' && (action === 'search' || (positionals.length === 2 && ['lock', 'diff', 'apply', 'list'].includes(action))))) throw new Error(help)
  if (values.apply && !editing) throw new Error(help)
  if (action === 'search') return searchPackages(positionals.slice(2).join(' '))
  const lockPath = /** @type {string} */ (values.lock) // has a default
  if (action === 'list') return listPackages(await readManifest(manifestPath), await optionalJson(lockPath))
  // Only an explicit host argument may load code. Neither the manifest nor the
  // lock can select a session provider or access the host signing identity.
  openSession = await sessionOpener(values.session, openSession)
  const applying = values.apply || action === 'apply' || action === 'diff'
  if (applying && !openSession) throw new Error(SESSION_REQUIRED)
  const owner = await openSession?.()
  let store
  try {
    if (publishing) {
      const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
      if (!channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
      // The release is usable at once. The command shows it as pending, then how the log settled
      // the claim: confirmed, or the name taken by an earlier claim from another publisher.
      const { settlement, status, ...published } = await publishLockedStarter(channel.app ?? channel, {
        lock: await json(lockPath), name: /** @type {string} */ (values.name), topic: channel.topic,
      })
      if (status === 'pending') process.stderr.write(`pending: ${published.name}@${published.version} is published here; the log has yet to settle the claim\n`)
      const settled = await settlement
      if (settled.status === 'taken') {
        throw new Error(`REGISTRY_NAME_TAKEN:${published.name}@${published.version}: taken by ${settled.by ?? 'another publisher'}, ` +
          'whose claim came first; publish it under another name (--name)')
      }
      const failed = /** @type {{ status: string, code?: string, error?: unknown }} */ (settled)
      if (settled.status !== 'confirmed') throw new Error(`REGISTRY_PUBLISH_${failed.status.toUpperCase()}:${failed.code ?? /** @type {{ message?: string } | undefined} */ (failed.error)?.message ?? ''}`)
      return published
    }
    await mkdir(dirname(resolve(values.store)), { recursive: true })
    store = await NativeBytesStore.open(resolve(values.store))
    const cas = new ContentAddressedStore({ store })
    const lockWith = (/** @type {import('./env.mjs').EnvManifest} */ manifest, /** @type {import('./env.mjs').EnvLock | null} */ previous = null) => lockEnv(manifest, {
      cas, previous, precompile: values.precompile === true, fetchFn: owner?.fetchFn, channels: owner?.channels, verifyPublishers: owner?.verifyPublishers,
      ociMirrors: owner?.ociMirrors, hostRoots: owner?.hostRoots, onProgress: ({ message }) => { if (message) process.stderr.write(message + '\n') },
    })
    if (importing) {
      const name = /** @type {string} */ (values.name)
      const { packages } = await lockWith({ format: 'chronolog-env/v1', packages: { [name]: spec } })
      return packages[name] ?? packages // (a nixpkgs package has a mount for each command)
    }
    if (editing) {
      const before = await optionalJson(manifestPath)
      if (before?.requireCore) throw new Error(`CORE_PRESET_REQUIRED: ${manifestPath} asks for the signed Core preset as it is; remove "requireCore" to add packages of your own`)
      const names = positionals.slice(2)
      const { manifest, ...change } = action === 'add' ? await addPackages(before, names, { fetchFn: owner?.fetchFn }).then(({ requiredBy: _, ...added }) => added)
        : removePackages(before, names)
      // Written only once everything resolved, so a failed command changes nothing
      const previous = await optionalJson(lockPath)
      const lock = { ...await lockWith(manifest, previous), manifestDigest: envDigest(manifest) }
      await replaceFile(manifestPath, encode(manifest))
      await replaceFile(lockPath, encode(lock))
      const result = { manifest: manifestPath, lock: lockPath, ...change, packages: listPackages(manifest, lock) }
      if (!values.apply) return result
      if (!owner?.app) throw new Error(SESSION_REQUIRED)
      await owner.app.sync?.()
      return { ...result, applied: await applyEnv(owner.app, { lock, remove: 'removed' in change ? removedMounts(before, previous, change.removed) : [], osName: values.os, prune: values.prune === true, sourceCas: cas, hostRoots: owner.hostRoots }) }
    }
    const configured = owner?.core
    /** Lock the manifest and write the lock. */
    const lockManifest = async () => {
      const manifest = await readManifest(manifestPath)
      const { corePreset, requireCore, ...local } = manifest
      if (configured?.requiredPreset !== undefined && corePreset !== configured.requiredPreset) throw new Error('CORE_PRESET_MISMATCH')
      const core = corePreset !== undefined && configured !== undefined
      if (requireCore && !core) throw new Error('CORE_CHANNEL_REQUIRED')
      if (core && (!Object.hasOwn(ENV_PRESETS, corePreset) ||
          !isDeepStrictEqual(local, /** @type {Record<string, unknown>} */ (ENV_PRESETS)[corePreset]))) {
        throw new Error('CORE_PRESET_MODIFIED: remove corePreset and requireCore to lock a custom manifest')
      }
      const lock = core ? await resolveCoreLock(/** @type {import('./core.mjs').SignedCoreLock} */ (configured.locks?.[corePreset]), { ...configured, preset: corePreset, cas })
        : { ...await lockWith(local, await optionalJson(lockPath)), manifestDigest: envDigest(manifest) }
      await replaceFile(lockPath, encode(lock))
      return lock
    }
    if (action === 'lock') return await lockManifest()

    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    await owner.app.sync?.()
    const manifest = await optionalJson(manifestPath) ?? {}
    /** @type {(import('./env.mjs').EnvLock & { corePreset?: string }) | null} */
    let lock = await optionalJson(lockPath)
    // A portable Core lock must keep its trust checks even if the manifest
    // is missing. A managed host can require a preset independently of both.
    const preset = configured?.requiredPreset ?? lock?.corePreset ?? manifest.corePreset
    if ((manifest.requireCore || lock?.corePreset !== undefined) && (!configured || !preset)) throw new Error('CORE_CHANNEL_REQUIRED')
    if (manifest.corePreset !== undefined && manifest.corePreset !== preset) throw new Error('CORE_PRESET_MISMATCH')
    if (lock === null || (lock.manifestDigest !== undefined && manifest.format !== undefined && lock.manifestDigest !== envDigest(manifest))) {
      process.stderr.write(`${lock === null ? 'locking' : 'the manifest changed; locking'} ${manifestPath} into ${lockPath}\n`)
      lock = /** @type {import('./env.mjs').EnvLock} */ (await lockManifest())
    }
    const options = { lock, osName: values.os, prune: values.prune === true }
    if (preset && configured) {
      const actual = await resolveCoreLock(/** @type {import('./core.mjs').SignedCoreLock} */ (configured.locks?.[preset]), { ...configured, preset, cas })
      if (!isDeepStrictEqual(actual, lock)) throw new Error('CORE_GRAPH_CHANGED')
    }
    if (action === 'diff') return await diffEnv(owner.app, options)
    return await applyEnv(owner.app, { ...options, sourceCas: cas, hostRoots: owner.hostRoots }).catch(error => {
      if (!/^ENV_CAS_MISSING:/u.test(error?.message)) throw error
      throw new Error(`${error.message}: ${lockPath} names packages this machine does not have (${values.store}); fetch them with: chronolog env lock`, { cause: error })
    })
  } finally {
    await store?.close()
    await owner?.close?.()
  }
}

const SESSION_REQUIRED = 'ENV_SESSION_REQUIRED: say which log to change with --session host.mjs, a module that exports ' +
  'async function openSession() returning { app, close } (docs/AGENTIC_SANDBOX_GUIDE.md, "Set up the environment")'

/** The JSON file at `path`, or null when there is none. @param {string} path */
async function optionalJson(path) {
  return json(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
}

/** @param {string} path @returns {Promise<CoreManifest>} */
async function readManifest(path) {
  const manifest = await optionalJson(path)
  if (manifest === null) throw new Error(`ENV_MANIFEST_MISSING: no ${path} here; make one with: chronolog env add <package...>, or chronolog env init`)
  return manifest
}

/** @param {string} path @param {string} text */
async function replaceFile(path, text) {
  const tmp = path + '.' + globalThis.crypto.randomUUID()
  try {
    await writeFile(tmp, text, { flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

// Conversions of nixpkgs packages. `convert` and `attest` need Nix and nothing else: the converter is
// the checkout's when this runs from one, else the flake revision the catalogue names. The eval-only
// `check` and machine (rv64) smoke runs use parts of the repository that are not in the npm package.
/** @param {string} action @param {string[]} attrs @param {Record<string, string | boolean | undefined>} options @param {OpenSession | undefined} openSession */
async function nixPackage(action, attrs, options, openSession) {
  const values = /** @type {{ channel?: string, session?: string, target?: string }} */ (options)
  const { CHECKOUT, converterFlake, nixInstalled } = await import('./nix/nix.mjs')
  if (!await nixInstalled()) throw new Error('NIX_REQUIRED: install Nix (https://nixos.org/download) to convert packages; those already converted need no Nix: chronolog env search')
  const load = (/** @type {string} */ path) => {
    if (CHECKOUT === null) throw new Error('NIX_AUTOPORT_UNAVAILABLE: this needs a Chronolog OS checkout; without one, convert the package: chronolog pkg convert <attr>')
    return import(pathToFileURL(resolve(CHECKOUT, 'packages/nix-autoport', path)).href)
  }
  if (action === 'check') {
    const out = await (await load('check.mjs')).checkMany(attrs, { cwd: CHECKOUT })
    return out.length === 1 ? out[0] : out
  }
  if (attrs.length !== 1 || (values.channel === undefined) !== (values.session === undefined)) throw new Error(help)
  const { loadNixCatalogue } = await import('./nix-catalogue-node.mjs')
  const converter = converterFlake((await loadNixCatalogue()).catalogue.converter)
  const [attr] = attrs
  const attrOnly = nixSpecAttr(attr) ?? attr
  if (values.session) openSession = (await import(pathToFileURL(resolve(values.session)).href)).openSession
  /** @param {CliOwner | undefined} owner */
  const channelOf = owner => {
    const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
    if (!channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
    return channel
  }
  if (action === 'attest') {
    if (!values.session) throw new Error(help)
    const owner = await openSession?.()
    try {
      const channel = channelOf(owner)
      const identity = owner?.builderIdentity ?? owner?.identity
      if (!identity?.signingSeed) throw new Error('BUILDER_IDENTITY_REQUIRED')
      const { rebuildAndAttest } = await import('./nix/publish.mjs')
      return await rebuildAndAttest(channel.app ?? channel, /** @type {Parameters<typeof rebuildAndAttest>[1]} a whole identity, by its seed */ (identity), { name: attr, topic: channel.topic ?? 'packages', ...converter })
    } finally {
      await owner?.close?.()
    }
  }
  const { convertOne, smokeRows } = await import('./nix/pipeline.mjs')
  const row = await convertOne(attrOnly, { ...converter, target: values.target ?? null, log: line => process.stderr.write(line + '\n') })
  if (!row.validation?.ok) return { ...row, built: undefined }
  const owner = values.channel ? await openSession?.() : undefined
  try {
    const channel = values.channel ? channelOf(owner) : null
    if (row.target === 'rv64') await (await load('smoke-rv64.mjs')).smokeRv64Rows([row])
    else await smokeRows([row])
    const { built } = row
    if (!channel || !built) return { ...row, built: undefined }
    const registryApp = channel.app ?? channel
    const { publishConverted } = await import('./nix/publish.mjs')
    // Package again in the channel's CAS, so the published DAGs are where readers fetch them.
    const { packageOutput } = await import('./nix/convert.mjs')
    const pkg = await packageOutput(registryApp.cas, built.outPath, { build: built, validation: { ...row.validation, manifest: row.output }, smoke: row.smoke ?? null })
    return { package: pkg, releases: await publishConverted(registryApp, pkg, { topic: channel.topic ?? 'packages' }) }
  } finally {
    await owner?.close?.()
  }
}

if (import.meta.main) {
  try {
    const result = await runCli(process.argv.slice(2))
    process.stdout.write(typeof result === 'string' ? result + '\n' : encode(result))
  } catch (error) {
    console.error(/** @type {Error} */ (error).message)
    process.exitCode = 1
  }
}
