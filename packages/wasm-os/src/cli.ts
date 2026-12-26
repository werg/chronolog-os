#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ContentAddressedStore } from '@chronolog/peer-session/kernel'
import { NativeBytesStore } from '@chronolog/peer-session/native'
import { wasiProcessSaltFromHex } from '@chronolog/materializer'
import { publishLockedStarter } from './registry.ts'
import { resolveCoreLock } from './core.ts'
import { addPackages, envDigest, listPackages, removedMounts, removePackages, searchPackages } from './env-edit.ts'
import { ENV_PRESETS, lockEnv, diffEnv, applyEnv, executionPolicy } from './env.ts'
import { nixSpecAttr } from './nix-catalogue.ts'
import {
  connectSp1Prover,
  proveProcess,
  proveProcessSp1,
  verifyCompileProofBundle,
  verifyProcessBatchBundle,
  verifyProcessChainBundle,
  verifyProcessProof,
  ZK_BATCH_PROOF_FORMAT,
  ZK_CHAIN_PROOF_FORMAT,
  ZK_COMPILE_PROOF_FORMAT,
  ZK_PROOF_FORMAT,
} from './zk.ts'
import { admitWasmProgram, assessWasmVerifiability } from './wasm-admit.ts'
import {
  TEE_ATTESTATION_FORMAT,
  TEE_PLATFORMS,
  verifyTeeAttestation,
  type TeeQuoteEnvelope,
} from './verifiable-tee.ts'
import {
  LEDGER_TRANSITION_FORMAT,
  QUORUM_CERT_FORMAT,
  quorumStatementDigest,
  verifyLedgerTransition,
  verifyQuorumCertificate,
  type LedgerTransitionWitness,
  type QuorumCertificate,
} from './verifiable-circuits.ts'
import { readStarterPackageBytes } from './packages.ts'
import { stoppedCommands, stopSummary, takeBackCommand } from './stopped.ts'

export type Session = import('./shapes.ts').Session
/** a manifest that asks for a signed Core preset */
export type CoreManifest = import('./env.ts').EnvManifest & { corePreset?: string, requireCore?: boolean }

const help = `chronolog env init [--preset web|python|coding|data|systems|full|minimal] [--channel core]
  [--execution-policy auto|wasm-only]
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
chronolog pkg convert <nixpkgs attr> [--target wasi|wasi-posix] [--channel core --session host.mjs]   (needs Nix)
chronolog pkg check <nixpkgs attr>...                    (a guess without a build; needs Nix and a Chronolog OS checkout)
chronolog pkg attest <release name> --channel core --session host.mjs   (rebuild, compare, sign)
chronolog os stopped --session host.mjs                  the commands the page stands still at, and who may take them back
chronolog os take-back <fact id> --session host.mjs [--yes]   (drops that command for everyone; cannot be undone)
chronolog zk prove [--jet] [--stdin file] [--env K=V]... [--fuel N] [--memory N] [--out proof.json]
  [--work dir] [--prover path] [--po2 N] -- <module.wasm|starter-package> [args...]
chronolog zk prove-sp1 [--prover-url url] [--token tok] [--allow-sp1-imports] [--stdin file]
  [--env K=V]... [--fuel N] [--memory N] [--salt hex] [--out proof.json] -- <module.wasm|starter-package> [args...]
chronolog zk health [--prover-url url] [--token tok]
chronolog zk verify <bundle.json> [--jet-image hex] [--trusted-key id]... [--measurement hex]...
  [--trusted-signer id]... [--threshold N] [--expect-pre-root hex] [--unsafe-self-check]
  (auto-detects process/batch/chain/compile ZK proofs, TEE attestations, ledger transitions, and quorum certs)
chronolog zk verify-batch <batch-bundle.json>
chronolog zk verify-chain <chain-bundle.json>
chronolog zk verify-compile <compile-bundle.json>
chronolog zk check-admit [--profile verifiable|verifiable-sp1] <module.wasm|starter-package>
Options: --manifest path --lock path --store path`
const encode = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))

function parseZkEnv(entries: string[] | undefined): Record<string, string> {
  return Object.fromEntries((entries ?? []).map(kv => {
    const at = kv.indexOf('=')
    if (at <= 0) throw new Error(`ZK_ENV_INVALID:${kv}`)
    return [kv.slice(0, at), kv.slice(at + 1)]
  }))
}

function parsePositiveSafeInt(raw: string, flag: string): number {
  if (!/^[0-9]+$/u.test(raw)) {
    throw new Error(`ZK_CLI_INVALID_INT: --${flag} must be a positive safe integer (got "${raw}")`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`ZK_CLI_INVALID_INT: --${flag} must be a positive safe integer (got "${raw}")`)
  }
  return num
}

async function readZkCommandBytes(command: string): Promise<Uint8Array> {
  const wasmBytes = command.endsWith('.wasm') ? new Uint8Array(await readFile(command)) : readStarterPackageBytes(command)
  if (!wasmBytes) throw new Error(`ZK_COMMAND_UNKNOWN:${command}`)
  return wasmBytes
}

async function storeZkBundle(outPath: string, storeFile: string, text: string): Promise<string> {
  await writeFile(outPath, text)
  const storePath = resolve(storeFile)
  await mkdir(dirname(storePath), { recursive: true })
  const store = await NativeBytesStore.open(storePath)
  try {
    const { putBlobDag } = await import('@chronolog/peer-session/kernel')
    const { hash } = await putBlobDag(new ContentAddressedStore({ store }), new TextEncoder().encode(text), 'public')
    return `cas:sha256-${hash}`
  } finally {
    await store.close()
  }
}

async function runZk(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      jet: { type: 'boolean' }, stdin: { type: 'string' }, env: { type: 'string', multiple: true },
      fuel: { type: 'string', default: '1000000000' }, memory: { type: 'string', default: String(16 * 1024 * 1024) },
      out: { type: 'string', default: 'proof.json' }, work: { type: 'string', default: '.chronolog/zk' },
      prover: { type: 'string' }, po2: { type: 'string' }, 'jet-image': { type: 'string' },
      'prover-url': { type: 'string' }, token: { type: 'string' }, 'allow-sp1-imports': { type: 'boolean' },
      salt: { type: 'string' }, profile: { type: 'string', default: 'verifiable' },
      'trusted-key': { type: 'string', multiple: true },
      measurement: { type: 'string', multiple: true },
      'trusted-signer': { type: 'string', multiple: true },
      threshold: { type: 'string' },
      'expect-pre-root': { type: 'string' },
      'unsafe-self-check': { type: 'boolean' },
      store: { type: 'string', default: '.chronolog/packages.sqlite' },
    },
  })
  const [action, ...rest] = positionals
  if (action === 'health' && rest.length === 0) {
    return await connectSp1Prover(values['prover-url'], {
      ...(values.token !== undefined ? { bearerToken: values.token } : {}),
    }).health()
  }
  if (action === 'verify' && rest.length === 1 && rest[0] !== undefined) {
    const raw = await readFile(rest[0], 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (cause) {
      throw new Error(`ZK_VERIFY_INVALID_JSON: ${(cause as Error).message}`, { cause })
    }
    const obj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
    const cert = obj?.certificate !== null && typeof obj?.certificate === 'object' && !Array.isArray(obj?.certificate)
      ? (obj.certificate as Record<string, unknown>)
      : null
    const format = typeof cert?.format === 'string'
      ? cert.format
      : (typeof obj?.format === 'string' ? obj.format : null)

    if (format === ZK_PROOF_FORMAT) {
      const { statement } = await verifyProcessProof(obj as object, { trustedJetImage: values['jet-image'] })
      return statement
    }
    if (format === ZK_BATCH_PROOF_FORMAT) {
      const { statement, statements, aggregatorVk } = await verifyProcessBatchBundle(obj as object)
      return { ...statement, aggregatorVk, statements }
    }
    if (format === ZK_CHAIN_PROOF_FORMAT) {
      const { statement } = await verifyProcessChainBundle(obj as object)
      return statement
    }
    if (format === ZK_COMPILE_PROOF_FORMAT) {
      const { statement } = await verifyCompileProofBundle(obj as object)
      return statement
    }
    if (format === TEE_ATTESTATION_FORMAT) {
      const envelope = obj as unknown as TeeQuoteEnvelope
      const trustedKeys = values['trusted-key']
      const allowedMeasurements = values.measurement
      const hasKeys = Boolean(trustedKeys && trustedKeys.length > 0)
      const hasMeasurements = Boolean(allowedMeasurements && allowedMeasurements.length > 0)
      const unsafeSelfCheck = values['unsafe-self-check'] === true
      const trustPolicyApplied = hasKeys && hasMeasurements
      if (!trustPolicyApplied && !unsafeSelfCheck) {
        throw new Error(
          'ZK_VERIFY_TEE_POLICY_REQUIRED: both --trusted-key and --measurement are required (or pass --unsafe-self-check for structural self-check only)',
        )
      }
      const verdict = await verifyTeeAttestation(envelope, {
        allowedPlatforms: TEE_PLATFORMS,
        allowedMeasurements: hasMeasurements
          ? allowedMeasurements!
          : (typeof envelope.measurement === 'string' ? [envelope.measurement] : []),
        trustedKeyIds: hasKeys
          ? trustedKeys!
          : (typeof envelope.keyId === 'string' ? [envelope.keyId] : []),
      })
      if (!verdict.ok) {
        throw new Error(`ZK_VERIFY_TEE_INVALID:${verdict.code}: ${verdict.reason}`)
      }
      return {
        format: TEE_ATTESTATION_FORMAT,
        ...verdict,
        trustPolicyApplied,
      }
    }
    if (format === LEDGER_TRANSITION_FORMAT) {
      const witness = obj as unknown as LedgerTransitionWitness
      const verdict = await verifyLedgerTransition(witness, {
        ...(values['expect-pre-root'] !== undefined ? { expectPreStateRoot: values['expect-pre-root'] } : {}),
      })
      if (!verdict.ok) {
        throw new Error(`ZK_VERIFY_LEDGER_INVALID:${verdict.reason ?? 'unknown'}`)
      }
      return {
        format: LEDGER_TRANSITION_FORMAT,
        ...verdict,
        preStateRoot: witness.preStateRoot,
        postStateRoot: witness.postStateRoot,
        commitmentDigest: witness.commitmentDigest,
      }
    }
    if (format === QUORUM_CERT_FORMAT) {
      const quorumCert = obj as unknown as QuorumCertificate
      if (typeof quorumCert.domain !== 'string' || quorumCert.domain.length === 0 || !Array.isArray(quorumCert.signatures)) {
        throw new Error('ZK_VERIFY_QUORUM_INVALID:format-invalid')
      }
      const computedDigest = await quorumStatementDigest(quorumCert.domain, quorumCert.statement)
      if (quorumCert.statementDigest !== computedDigest) {
        throw new Error('ZK_VERIFY_QUORUM_INVALID:statement-digest-mismatch')
      }
      const trustedSigners = values['trusted-signer']
      const hasTrustedSigners = Boolean(trustedSigners && trustedSigners.length > 0)
      const unsafeSelfCheck = values['unsafe-self-check'] === true
      if (values.threshold !== undefined && !hasTrustedSigners) {
        throw new Error('ZK_VERIFY_QUORUM_INVALID:threshold-requires-trusted-signer')
      }
      if (hasTrustedSigners) {
        const threshold = values.threshold !== undefined ? parsePositiveSafeInt(values.threshold, 'threshold') : 1
        const verdict = await verifyQuorumCertificate(quorumCert, {
          trustedPrincipals: trustedSigners!,
          threshold,
        })
        if (!verdict.ok || verdict.validSigners.length === 0) {
          throw new Error(`ZK_VERIFY_QUORUM_INVALID:${verdict.reason ?? 'unknown'}`)
        }
        return {
          format: QUORUM_CERT_FORMAT,
          ...verdict,
          domain: quorumCert.domain,
          threshold,
          trustPolicyApplied: true,
        }
      }
      if (!unsafeSelfCheck) {
        throw new Error(
          'ZK_VERIFY_QUORUM_POLICY_REQUIRED: --trusted-signer is required (or pass --unsafe-self-check for structural self-check only)',
        )
      }
      if (quorumCert.signatures.length === 0) {
        throw new Error('ZK_VERIFY_QUORUM_INVALID:empty-signatures')
      }
      const claimedKeys = quorumCert.signatures
        .map(entry => (entry && typeof entry === 'object' && typeof entry.publicKeyHex === 'string' ? entry.publicKeyHex : null))
        .filter((key): key is string => key !== null)
      if (claimedKeys.length !== quorumCert.signatures.length) {
        throw new Error('ZK_VERIFY_QUORUM_INVALID:signatures-invalid')
      }
      const verdict = await verifyQuorumCertificate(quorumCert, {
        trustedPrincipals: claimedKeys,
        threshold: quorumCert.signatures.length,
      })
      if (!verdict.ok || verdict.invalidSigners.length > 0 || verdict.validSigners.length === 0) {
        throw new Error(`ZK_VERIFY_QUORUM_INVALID:${verdict.reason ?? 'signature-invalid'}`)
      }
      return {
        format: QUORUM_CERT_FORMAT,
        ...verdict,
        domain: quorumCert.domain,
        trustPolicyApplied: false,
      }
    }
    throw new Error(`ZK_PROOF_FORMAT_UNKNOWN:${format ?? 'missing'}`)
  }
  if (action === 'verify-batch' && rest.length === 1 && rest[0] !== undefined) {
    const { statement, statements, aggregatorVk } = await verifyProcessBatchBundle(await readFile(rest[0], 'utf8'))
    return { ...statement, aggregatorVk, statements }
  }
  if (action === 'verify-chain' && rest.length === 1 && rest[0] !== undefined) {
    const { statement } = await verifyProcessChainBundle(await readFile(rest[0], 'utf8'))
    return statement
  }
  if (action === 'verify-compile' && rest.length === 1 && rest[0] !== undefined) {
    const { statement } = await verifyCompileProofBundle(await readFile(rest[0], 'utf8'))
    return statement
  }
  if (action === 'check-admit' && rest.length === 1 && rest[0] !== undefined) {
    const profile = values.profile
    if (profile !== 'verifiable' && profile !== 'verifiable-sp1') {
      throw new Error(`ZK_ADMIT_PROFILE_INVALID:${profile}`)
    }
    const target = rest[0]
    const wasmBytes = await readZkCommandBytes(target)
    const report = assessWasmVerifiability(wasmBytes, { profile })
    if (!report.provable) {
      if (report.unprovableImports.length > 0) {
        throw new Error(report.unprovableImports.map(imp => `Forbidden host import: ${imp}`).join('; '))
      }
      if (!report.compileCost.withinBudget) {
        throw new Error(
          `ZK_ADMIT_COMPILE_BUDGET_EXCEEDED: function ${report.compileCost.functionIndex ?? 0} (${report.compileCost.locals ?? 0} locals, ${report.compileCost.blocks ?? 0} blocks) exceeds budget ${report.compileCost.budget}`,
        )
      }
      throw new Error(`ZK_ADMIT_FAILED: ${report.blockers.join('; ')}`)
    }
    try {
      admitWasmProgram(wasmBytes, { profile, instrument: true })
    } catch (cause) {
      const code = (cause as { code?: string } | null)?.code
      const detail = (cause as { message?: string } | null)?.message ?? String(cause)
      throw new Error(code ? `ZK_ADMIT_FAILED:${code}: ${detail}` : `ZK_ADMIT_FAILED: ${detail}`, { cause })
    }
    return {
      ok: true,
      profile,
      target,
      bytes: report.loweredBytes,
      compileBudget: report.compileCost.budget,
      compileCost: report.compileCost,
      provableBy: report.provableBy,
      hasExportedMemory: report.hasExportedMemory,
      sp1HostImportsUsed: report.sp1HostImportsUsed,
      imports: report.imports,
      extensionImports: report.extensionImports,
      blockers: report.blockers,
    }
  }
  const [command, ...commandArgs] = rest
  if (action === 'prove-sp1' && command !== undefined) {
    const maxFuel = parsePositiveSafeInt(values.fuel as string, 'fuel')
    const maxMemoryBytes = parsePositiveSafeInt(values.memory as string, 'memory')
    const wasmBytes = await readZkCommandBytes(command)
    const env = parseZkEnv(values.env)
    const salt = values.salt !== undefined ? wasiProcessSaltFromHex(values.salt) : undefined
    const { bundle, statement, vkHex, vkFullHex, sp1 } = await proveProcessSp1({
      wasmBytes,
      args: [command.replace(/^.*\//u, '').replace(/\.wasm$/u, ''), ...commandArgs],
      env,
      stdin: values.stdin ? new Uint8Array(await readFile(values.stdin)) : new Uint8Array(0),
      maxFuel,
      maxMemoryBytes,
      ...(salt !== undefined ? { salt } : {}),
      allowSp1HostImports: values['allow-sp1-imports'] === true,
      proverUrl: values['prover-url'],
      bearerToken: values.token,
    })
    const text = JSON.stringify(bundle) + '\n'
    const ref = await storeZkBundle((values.out as string), (values.store as string), text)
    return { out: values.out, ref, statement, vkHex, ...(vkFullHex !== undefined ? { vkFullHex } : {}), sp1 }
  }
  if (action !== 'prove' || command === undefined) throw new Error(help)
  const maxFuel = parsePositiveSafeInt(values.fuel as string, 'fuel')
  const maxMemoryBytes = parsePositiveSafeInt(values.memory as string, 'memory')
  const po2 = values.po2 === undefined ? undefined : parsePositiveSafeInt(values.po2, 'po2')
  const wasmBytes = await readZkCommandBytes(command)
  const env = parseZkEnv(values.env)
  const { bundle, stats } = await proveProcess({
    wasmBytes, args: [command.replace(/^.*\//u, '').replace(/\.wasm$/u, ''), ...commandArgs], env,
    stdin: values.stdin ? new Uint8Array(await readFile(values.stdin)) : new Uint8Array(0),
    maxFuel, maxMemoryBytes, jet: values.jet === true,
    prover: values.prover, workDir: (values.work as string), // has a default
    po2,
  })
  const text = JSON.stringify(bundle) + '\n'
  const ref = await storeZkBundle((values.out as string), (values.store as string), text)
  const journalData = bundle.blobs[bundle.certificate.proof.journalRef]
  if (journalData === undefined) throw new Error('ZK_JOURNAL_MISSING')
  const journal = Buffer.from(journalData, 'base64').toString('utf8')
  return { out: values.out, ref, statement: JSON.parse(journal), stats }
}

/** A channel a host configures: the registry's app, or the app itself. */
export type CliChannel = Session & { app?: Session, topic?: string, auditors?: string[], exactVersions?: boolean }
/** What `--session host.mjs` (or an embedding host) provides. */
export interface CliOwner {
  app?: Session
  channels?: Record<string, CliChannel>
  core?: Omit<Parameters<typeof resolveCoreLock>[1], 'cas' | 'preset'> & { requiredPreset?: string, locks?: Record<string, Parameters<typeof resolveCoreLock>[0]> }
  fetchFn?: typeof fetch
  hostRoots?: readonly string[] // content roots the log's host holds whole (its nixpkgs catalogue)
  verifyPublishers?: import('./env.ts').LockEnvOptions['verifyPublishers']
  ociMirrors?: import('./env.ts').LockEnvOptions['ociMirrors']
  builderIdentity?: { signingSeed?: Uint8Array }
  identity?: { signingSeed?: Uint8Array }
  close?: () => unknown
}
/** Where a page stands still, and taking back the command it stands still at. */
async function runOs(args: string[], openSession?: OpenSession) {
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
    if (!factId) throw new Error(help)
    const { stopped, ...taken } = await takeBackCommand(app, factId, { confirmed: values.yes === true }).catch(error => {
      if (error.code === 'OS_TAKE_BACK_UNCONFIRMED') throw new Error(`${error.stopped.takeBack.confirm} Add --yes to do it.`, { cause: error })
      throw error
    })
    return { ...taken, stopped: stopped.map(stopSummary) }
  } finally {
    await owner?.close?.()
  }
}

/** Only an explicit host argument may load code. */
async function sessionOpener(path: string | undefined, openSession?: OpenSession) {
  if (!path) return openSession
  const module = await import(pathToFileURL(resolve(path)).href)
  if (typeof module.openSession !== 'function') throw new Error(`ENV_SESSION_INVALID: ${path} must export async function openSession()`)
  return (module.openSession as OpenSession)
}

export type OpenSession = () => CliOwner | undefined | Promise<CliOwner | undefined>

export async function runCli(args: string[], { openSession }: { openSession?: OpenSession } = {}): Promise<unknown> {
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
    const starter = (ENV_PRESETS as Record<string, import('./env.ts').EnvManifest>)[values.preset]
    if (!starter) throw new Error('ENV_PRESET_INVALID')
    const curated = ['web', 'python', 'data', 'systems'].includes(values.preset)
    if (values.channel && (!curated || values.channel !== 'core')) throw new Error('CORE_PRESET_INVALID')
    // Keep the starter available offline. A configured host can resolve the
    // signed replacement for an unmodified preset during env lock.
    const manifest: CoreManifest = { ...starter }
    if (curated) manifest.corePreset = values.preset
    if (values.channel) manifest.requireCore = true
    if (values['execution-policy'] !== undefined) manifest.executionBackend = executionPolicy(values['execution-policy'])
    await writeFile(manifestPath, encode(manifest), { flag: 'wx' })
    return { manifest: manifestPath }
  }
  if (values['execution-policy'] !== undefined) throw new Error(help)
  if (group === 'pkg' && action !== undefined && ['check', 'convert', 'attest'].includes(action) && positionals.length >= 3) {
    return nixPackage(action, positionals.slice(2), values, openSession)
  }
  const importing = group === 'pkg' && action === 'import' && values.name && spec && positionals.length === 3
  const publishing = group === 'pkg' && action === 'publish' && values.name && values.channel && positionals.length === 2
  const editing = group === 'env' && (action === 'add' || action === 'remove')
  if (!importing && !publishing && !(editing && spec) && !(group === 'env' && (action === 'search' || (positionals.length === 2 && action !== undefined && ['lock', 'diff', 'apply', 'list'].includes(action))))) throw new Error(help)
  if (values.apply && !editing) throw new Error(help)
  if (action === 'search') return searchPackages(positionals.slice(2).join(' '))
  const lockPath = (values.lock as string) // has a default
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
        lock: await json(lockPath), name: (values.name as string), topic: channel.topic,
      })
      if (status === 'pending') process.stderr.write(`pending: ${published.name}@${published.version} is published here; the log has yet to settle the claim\n`)
      const settled = await settlement
      if (settled.status === 'taken') {
        throw new Error(`REGISTRY_NAME_TAKEN:${published.name}@${published.version}: taken by ${settled.by ?? 'another publisher'}, ` +
          'whose claim came first; publish it under another name (--name)')
      }
      const failed = (settled as { status: string, code?: string, error?: unknown })
      if (settled.status !== 'confirmed') throw new Error(`REGISTRY_PUBLISH_${failed.status.toUpperCase()}:${failed.code ?? (failed.error as { message?: string } | undefined)?.message ?? ''}`)
      return published
    }
    await mkdir(dirname(resolve(values.store)), { recursive: true })
    store = await NativeBytesStore.open(resolve(values.store))
    const cas = new ContentAddressedStore({ store })
    const lockWith = (manifest: import('./env.ts').EnvManifest, previous: import('./env.ts').EnvLock | null = null) => lockEnv(manifest, {
      cas, previous, precompile: values.precompile === true, fetchFn: owner?.fetchFn, channels: owner?.channels, verifyPublishers: owner?.verifyPublishers,
      ociMirrors: owner?.ociMirrors, hostRoots: owner?.hostRoots, onProgress: ({ message }) => { if (message) process.stderr.write(message + '\n') },
    })
    if (importing) {
      const name = (values.name as string)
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
          !isDeepStrictEqual(local, (ENV_PRESETS as Record<string, unknown>)[corePreset]))) {
        throw new Error('CORE_PRESET_MODIFIED: remove corePreset and requireCore to lock a custom manifest')
      }
      const lock = core ? await resolveCoreLock((configured.locks?.[corePreset] as import('./core.ts').SignedCoreLock), { ...configured, preset: corePreset, cas })
        : { ...await lockWith(local, await optionalJson(lockPath)), manifestDigest: envDigest(manifest) }
      await replaceFile(lockPath, encode(lock))
      return lock
    }
    if (action === 'lock') return await lockManifest()

    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    await owner.app.sync?.()
    const manifest = await optionalJson(manifestPath) ?? {}
    let lock: (import('./env.ts').EnvLock & { corePreset?: string }) | null = await optionalJson(lockPath)
    // A portable Core lock must keep its trust checks even if the manifest
    // is missing. A managed host can require a preset independently of both.
    const preset = configured?.requiredPreset ?? lock?.corePreset ?? manifest.corePreset
    if ((manifest.requireCore || lock?.corePreset !== undefined) && (!configured || !preset)) throw new Error('CORE_CHANNEL_REQUIRED')
    if (manifest.corePreset !== undefined && manifest.corePreset !== preset) throw new Error('CORE_PRESET_MISMATCH')
    if (lock === null || (lock.manifestDigest !== undefined && manifest.format !== undefined && lock.manifestDigest !== envDigest(manifest))) {
      process.stderr.write(`${lock === null ? 'locking' : 'the manifest changed; locking'} ${manifestPath} into ${lockPath}\n`)
      lock = (await lockManifest() as import('./env.ts').EnvLock)
    }
    const options = { lock, osName: values.os, prune: values.prune === true }
    if (preset && configured) {
      const actual = await resolveCoreLock((configured.locks?.[preset] as import('./core.ts').SignedCoreLock), { ...configured, preset, cas })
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

/** The JSON file at `path`, or null when there is none. */
async function optionalJson(path: string) {
  return json(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
}

async function readManifest(path: string): Promise<CoreManifest> {
  const manifest = await optionalJson(path)
  if (manifest === null) throw new Error(`ENV_MANIFEST_MISSING: no ${path} here; make one with: chronolog env add <package...>, or chronolog env init`)
  return manifest
}

async function replaceFile(path: string, text: string) {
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
async function nixPackage(action: string, attrs: string[], options: Record<string, string | boolean | undefined>, openSession: OpenSession | undefined) {
  const values = (options as { channel?: string, session?: string, target?: string })
  const { CHECKOUT, converterFlake, nixInstalled } = await import('./nix/nix.ts')
  if (!await nixInstalled()) throw new Error('NIX_REQUIRED: install Nix (https://nixos.org/download) to convert packages; those already converted need no Nix: chronolog env search')
  const load = (path: string) => {
    if (CHECKOUT === null) throw new Error('NIX_AUTOPORT_UNAVAILABLE: this needs a Chronolog OS checkout; without one, convert the package: chronolog pkg convert <attr>')
    return import(pathToFileURL(resolve(CHECKOUT, 'packages/nix-autoport', path)).href)
  }
  if (action === 'check') {
    const out = await (await load('check.ts')).checkMany(attrs, { cwd: CHECKOUT })
    return out.length === 1 ? out[0] : out
  }
  if (attrs.length !== 1 || (values.channel === undefined) !== (values.session === undefined)) throw new Error(help)
  const { loadNixCatalogue } = await import('./nix-catalogue-node.ts')
  const converter = converterFlake((await loadNixCatalogue()).catalogue.converter)
  const [attr] = attrs
  if (attr === undefined) throw new Error(help)
  const attrOnly = nixSpecAttr(attr) ?? attr
  openSession = await sessionOpener(values.session, openSession)
  const channelOf = (owner: CliOwner | undefined) => {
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
      const { rebuildAndAttest } = await import('./nix/publish.ts')
      return await rebuildAndAttest(channel.app ?? channel, (identity as Parameters<typeof rebuildAndAttest>[1]), { name: attr, topic: channel.topic ?? 'packages', ...converter })
    } finally {
      await owner?.close?.()
    }
  }
  const { convertOne, smokeRows } = await import('./nix/pipeline.ts')
  const row = await convertOne(attrOnly, { ...converter, target: values.target ?? null, log: line => process.stderr.write(line + '\n') })
  if (!row.validation?.ok) return { ...row, built: undefined }
  const owner = values.channel ? await openSession?.() : undefined
  try {
    const channel = values.channel ? channelOf(owner) : null
    if (row.target !== 'rv64') await smokeRows([row])
    const { built } = row
    if (!channel || !built) return { ...row, built: undefined }
    const registryApp = channel.app ?? channel
    const { publishConverted } = await import('./nix/publish.ts')
    // Package again in the channel's CAS, so the published DAGs are where readers fetch them.
    const { packageOutput } = await import('./nix/convert.ts')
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
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
