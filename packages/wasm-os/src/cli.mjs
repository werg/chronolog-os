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
import { ENV_PRESETS, lockEnv, diffEnv, applyEnv, executionPolicy } from './env.mjs'
import { proveProcess, verifyProcessProof } from './zk.mjs'
import { readStarterPackageBytes } from './packages.mjs'

/** @typedef {import('./shapes.mjs').Session} Session */
/** @typedef {import('./env.mjs').EnvManifest & { corePreset?: string, requireCore?: boolean }} CoreManifest a manifest that asks for a signed Core preset */

const help = `chronolog env init [--preset web|python|coding|data|systems|full|minimal] [--channel core]
  [--execution-policy auto|wasm-only|linux-rv64|linux-arm64]
chronolog env lock [--session host.mjs] [--precompile]
chronolog env diff|apply --session host.mjs [--os dev] [--prune]
chronolog pkg import <oci://...|pypi:name==version|npm:name@range> --name mount [--session host.mjs]
chronolog pkg publish --name starterMount --channel core --session host.mjs
chronolog pkg check <nixpkgs attr>...                    (needs Nix and this repository's flake)
chronolog pkg convert <nixpkgs attr> [--target wasi|wasi-posix|rv64] [--channel core --session host.mjs]
chronolog pkg attest <release name> --channel core --session host.mjs   (rebuild, compare, sign)
chronolog zk prove [--jet] [--stdin file] [--env K=V]... [--fuel N] [--memory N] [--out proof.json]
  [--work dir] [--prover path] -- <module.wasm|starter-package> [args...]
chronolog zk verify <proof.json> [--jet-image hex]   (a chronolog-wasi-process-proof/v2 bundle)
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
 * @property {import('./env.mjs').LockEnvOptions['verifyPublishers']} [verifyPublishers]
 * @property {import('./env.mjs').LockEnvOptions['ociMirrors']} [ociMirrors]
 * @property {{ signingSeed?: Uint8Array }} [builderIdentity]
 * @property {{ signingSeed?: Uint8Array }} [identity]
 * @property {() => unknown} [close]
 */
/** @typedef {() => CliOwner | undefined | Promise<CliOwner | undefined>} OpenSession */

/**
 * @param {string[]} args
 * @param {{ openSession?: OpenSession }} [host]
 * @returns {Promise<unknown>} what the command prints
 */
export async function runCli(args, { openSession } = {}) {
  if (args[0] === 'zk') return runZk(args.slice(1))
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      preset: { type: 'string', default: 'web' }, os: { type: 'string', default: 'dev' },
      precompile: { type: 'boolean' },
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
  if (!importing && !publishing && (group !== 'env' || !['lock', 'diff', 'apply'].includes(action) || positionals.length !== 2)) throw new Error(help)
  // Only an explicit host argument may load code. Neither the manifest nor the
  // lock can select a session provider or access the host signing identity.
  if (values.session) openSession = (await import(pathToFileURL(resolve(values.session)).href)).openSession
  if (values.session && typeof openSession !== 'function') throw new Error('ENV_SESSION_INVALID')
  const owner = await openSession?.()
  let store
  try {
    if (publishing) {
      const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
      if (!channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
      // The release is usable at once. The command shows it as pending, then how the log settled
      // the claim: confirmed, or the name taken by an earlier claim from another publisher.
      const { settlement, status, ...published } = await publishLockedStarter(channel.app ?? channel, {
        lock: await json(/** @type {string} */ (values.lock)), name: /** @type {string} */ (values.name), topic: channel.topic,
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
    if (action === 'diff' || action === 'apply') {
      if (!owner?.app) throw new Error('ENV_SESSION_REQUIRED')
      const options = { lock: await json(/** @type {string} */ (values.lock)), osName: values.os, prune: values.prune === true }
      await owner.app.sync?.()
      const manifest = await json(manifestPath).catch(err => {
        if (err.code !== 'ENOENT') throw err
        return {}
      })
      // A portable Core lock must keep its trust checks even if the manifest
      // is missing. A managed host can require a preset independently of both.
      const preset = owner.core?.requiredPreset ?? options.lock.corePreset ?? manifest.corePreset
      if ((manifest.requireCore || options.lock.corePreset !== undefined) && (!owner.core || !preset)) {
        throw new Error('CORE_CHANNEL_REQUIRED')
      }
      if (manifest.corePreset !== undefined && manifest.corePreset !== preset) throw new Error('CORE_PRESET_MISMATCH')
      const signed = preset && owner.core
      if (action === 'diff' && !signed) return await diffEnv(owner.app, options)
      await mkdir(dirname(resolve(values.store)), { recursive: true })
      store = await NativeBytesStore.open(resolve(values.store))
      const sourceCas = new ContentAddressedStore({ store })
      if (signed) {
        const actual = await resolveCoreLock(/** @type {import('./core.mjs').SignedCoreLock} */ (owner.core?.locks?.[preset]), { .../** @type {NonNullable<CliOwner['core']>} */ (owner.core), preset, cas: sourceCas })
        if (!isDeepStrictEqual(actual, options.lock)) throw new Error('CORE_GRAPH_CHANGED')
      }
      if (action === 'diff') return await diffEnv(owner.app, options)
      return await applyEnv(owner.app, { ...options, sourceCas })
    }
    await mkdir(dirname(resolve(values.store)), { recursive: true })
    store = await NativeBytesStore.open(resolve(values.store))
    const cas = new ContentAddressedStore({ store })
    const manifest = importing ? { format: 'chronolog-env/v1', packages: { [String(values.name)]: spec } } : await json(manifestPath)
    const { corePreset, requireCore, ...local } = /** @type {CoreManifest} */ (manifest)
    const configured = owner?.core
    if (!importing && configured?.requiredPreset !== undefined && corePreset !== configured.requiredPreset) {
      throw new Error('CORE_PRESET_MISMATCH')
    }
    const core = corePreset !== undefined && configured !== undefined
    if (requireCore && !core) throw new Error('CORE_CHANNEL_REQUIRED')
    if (core && (!Object.hasOwn(ENV_PRESETS, /** @type {string} */ (corePreset)) ||
        !isDeepStrictEqual(local, /** @type {Record<string, unknown>} */ (ENV_PRESETS)[/** @type {string} */ (corePreset)]))) {
      throw new Error('CORE_PRESET_MODIFIED: remove corePreset and requireCore to lock a custom manifest')
    }
    const lock = core ? await resolveCoreLock(/** @type {import('./core.mjs').SignedCoreLock} */ (/** @type {NonNullable<typeof configured>} */ (configured).locks?.[/** @type {string} */ (corePreset)]), {
      ...configured, preset: corePreset, cas,
    }) : await lockEnv(local, {
      cas, precompile: values.precompile === true, fetchFn: owner?.fetchFn, channels: owner?.channels, verifyPublishers: owner?.verifyPublishers, ociMirrors: owner?.ociMirrors,
    })
    if (importing) return lock.packages[/** @type {string} */ (values.name)] // importing has a name
    const tmp = values.lock + '.' + globalThis.crypto.randomUUID()
    try {
      await writeFile(tmp, encode(lock), { flag: 'wx' })
      await rename(tmp, values.lock)
    } finally {
      await rm(tmp, { force: true })
    }
    return lock
  } finally {
    await store?.close()
    await owner?.close?.()
  }
}

// The automatic nixpkgs converter (packages/nix-autoport) ships with the repository, not the npm
// package: conversion needs Nix, so it runs where Nix is and publishes signed registry entries.
/** @param {string} action @param {string[]} attrs @param {Record<string, string | boolean | undefined>} options @param {OpenSession | undefined} openSession */
async function nixPackage(action, attrs, options, openSession) {
  const values = /** @type {{ channel?: string, session?: string, target?: string }} */ (options)
  const load = (/** @type {string} */ path) => import(new URL(`../../nix-autoport/${path}`, import.meta.url).href).catch(error => {
    if (/** @type {{ code?: string }} */ (error).code === 'ERR_MODULE_NOT_FOUND') throw new Error('NIX_AUTOPORT_UNAVAILABLE: run from a Chronolog OS checkout')
    throw error
  })
  const pipeline = await load('pipeline.mjs')
  if (action === 'check') {
    const { checkMany } = await load('check.mjs')
    const out = await checkMany(attrs, { cwd: pipeline.REPO })
    return out.length === 1 ? out[0] : out
  }
  if (attrs.length !== 1 || (values.channel === undefined) !== (values.session === undefined)) throw new Error(help)
  if (action === 'attest') {
    if (!values.session) throw new Error(help)
    openSession = (await import(pathToFileURL(resolve(values.session)).href)).openSession
    const owner = await openSession?.()
    try {
      const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
      if (!channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
      const identity = owner.builderIdentity ?? owner.identity
      if (!identity?.signingSeed) throw new Error('BUILDER_IDENTITY_REQUIRED')
      const { rebuildAndAttest } = await load('publish.mjs')
      return await rebuildAndAttest(channel.app ?? channel, identity, { name: attrs[0], topic: channel.topic ?? 'packages', cwd: pipeline.REPO })
    } finally {
      await owner?.close?.()
    }
  }
  const row = await pipeline.convertOne(attrs[0], { target: values.target ?? null })
  if (!row.validation?.ok) return { ...row, built: undefined }
  if (values.session) openSession = (await import(pathToFileURL(resolve(values.session)).href)).openSession
  const owner = values.channel ? await openSession?.() : null
  try {
    const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
    if (values.channel && !channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
    await (row.target === 'wasi' ? pipeline.smokeRows([row]) : pipeline.smokeRv64Rows([row]))
    if (!channel) return { ...row, built: undefined }
    const registryApp = channel.app ?? channel
    const { publishConverted } = await load('publish.mjs')
    // Package again in the channel's CAS, so the published DAGs are where readers fetch them.
    const { packageOutput } = await load('convert.mjs')
    const pkg = await packageOutput(registryApp.cas, row.build.outPath, { build: row.built, validation: row.validation, smoke: row.pkg.smoke ?? null })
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
