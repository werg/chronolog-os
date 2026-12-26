// SPDX-License-Identifier: MIT
//! High-level Agentic P2P Coding Sandbox SDK (`@chronolog/wasm-os/sandbox`, browser-safe).
//!
//! Wraps Chronolog OS's deterministic WASI shell, demand-paged CAS drive (`vfs`), SQL (`db`),
//! Git (`source`), `/pkg/*` packages, and O(1) full-computer forks (`forkComputer`) into one
//! ergonomic surface designed for AI coding agents and collaborative human+agent dev rooms:
//!
//!   const sb = await openSandbox(app, { name: 'dev' })
//!   const info = await sb.inspect()               // zero-turn capability & package discovery
//!   await sb.fs.write('/mnt/app.js', 'console.log(42)\n')
//!   await sb.fs.edit('/mnt/app.js', { oldText: '42', newText: '6 * 7' })
//!   const r = await sb.exec('js /mnt/app.js')
//!   const spec = await sb.try(async fork => {     // O(1) CoW speculative branch + diff
//!     await fork.fs.edit('/mnt/app.js', { oldText: '6 * 7', newText: '99' })
//!     return fork.exec('js /mnt/app.js')
//!   })
//!   await spec.publish() // or spec.discard()

import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { observeOperation, submitOperation, queryOptionalTopic, refusalReason } from './operation.mjs'
import { principalOf } from './principal.mjs'
import { bytesToBase64 } from './base64.mjs'
import { readDriveFile } from './drive-read.mjs'
import { forkComputer, snapshotVfsEntries } from './fork.mjs'
import { explainFailure, explainMissingCommand, HTTP_EGRESS_PRESETS, suggestRecovery } from './friendly-errors.mjs'
import { createKernelCoprocessor, createKernelSession, isCleanKernelTemplate, KERNEL_ARGS, KERNEL_BUDGET, kernelBasis, kernelLiveStatus, kernelOutputs, procTreeKernelTransport } from './notebook-kernel.mjs'
import { binaryOutputNote, osTopic, runOnOs } from './os-browser.mjs'
import { resolveTopicDomain } from './internal/util.mjs'
import { isSealed } from './run-output.mjs'
import { stoppedCommands, stopSummary, takeBackCommand } from './stopped.mjs'
import { createProcessTemplatePool, DEFAULT_TEMPLATE_PROGRAMS, procTreeTemplateTransport, templatePidFor } from './proc-templates.mjs'
import { OS_PATH } from './accounts.mjs'
import { PYTHON_FUEL, pythonEnv } from './jobs.mjs'

/** @import { OsApp, CasRef, RunResult, LogTopicUpdate, Session, VfsEntry } from './shapes.mjs' */
/** @import { KernelName, KernelLiveStatus, KernelRun, KernelTransport, OnKernelProgress, CreateKernelSessionOptions } from './notebook-kernel.mjs' */
/** @import { FailureExplanation } from './friendly-errors.mjs' */

/** The parent application, or a page's attachment. @typedef {OsApp & Partial<Pick<Session, 'signals' | 'withdraw' | 'cas'>>} SandboxApp */
/** @typedef {Awaited<ReturnType<typeof forkComputer>>} ComputerFork */
/** @typedef {Awaited<ReturnType<ComputerFork['diff']>>} ComputerDiff */
/** @typedef {Parameters<ComputerFork['publish']>[0]} PublishForkOptions */
/** @typedef {Awaited<ReturnType<ComputerFork['publish']>>} PublishedFork */
/** @typedef {ReturnType<typeof createKernelSession>} KernelSession */
/** @typedef {ReturnType<typeof createProcessTemplatePool>} TemplatePool */

/** @typedef {{ tag: ' ' | '-' | '+', text: string }} PatchLine */
/** @typedef {{ oldStart: number, oldCount: number, newStart: number, newCount: number, lines: PatchLine[] }} PatchHunk */
/** @typedef {{ oldPath: string | null, newPath: string | null, hunks: PatchHunk[] }} PatchFile a null path is `/dev/null` */
/** @typedef {{ name: string, kind: string, line: number, signature: string }} CodeSymbol */
/** @typedef {{ startLine: number, endLine: number, score: number, snippet: string }} ClosestMatch */
/** @typedef {{ text: string, truncated: boolean, totalLines: number, omittedLines: number, logPath: string | null }} TruncatedOutput */
/** @typedef {{ name: string, message: string, runner: 'node:test' | 'pytest' }} FailedTest */
/** @typedef {{ file: string, line: number, col: number | null, severity: string, message: string }} Diagnostic */

/** @typedef {{ operationId: string, accepted: boolean, forked: boolean }} SandboxWrite */
/** A drive path as `stat` and `tree` answer it. @typedef {{ kind: string, size?: number, mode?: number, contentRef?: string | null, version?: number }} SandboxStat */
/** @typedef {SandboxStat & { path: string }} SandboxEntry */
/** @typedef {{ name: string | undefined, path: string, kind?: string | null, size?: number | null }} SandboxDirEntry */
/** @typedef {{ path: string, action: 'added' | 'modified' | 'deleted', hunks: number, bytes?: number }} PatchedFile */
/**
 * The shared drive. Paths are `/...` or `/mnt/...`.
 * @typedef {object} SandboxFs
 * @property {(path: string) => Promise<VfsEntry | null>} stat
 * @property {(path: string) => Promise<boolean>} exists
 * @property {(path: string) => Promise<Uint8Array | null>} readBytes
 * @property {(path: string) => Promise<string | null>} read
 * @property {(path: string, options?: { parents?: boolean, operationId?: string }) => Promise<{ path: string, created?: boolean } & Partial<SandboxWrite>>} mkdir
 * @property {(path: string, content: string | Uint8Array | { ref: CasRef, size: number }, options?: { mkdirp?: boolean, expectedVersion?: number, operationId?: string }) =>
 *   Promise<{ path: string, bytes: number } & SandboxWrite>} write
 * @property {(path: string, edit: { oldText: string, newText: string, replaceAll?: boolean, operationId?: string }) =>
 *   Promise<{ path: string, replacements: number, bytes: number, operationId: string }>} edit
 * @property {(patchText: string, options?: { operationId?: string }) => Promise<{ files: PatchedFile[] } & SandboxWrite>} applyPatch
 * @property {(path: string) => Promise<{ path: string, symbols: CodeSymbol[] }>} symbols
 * @property {(path: string, options?: { recursive?: boolean, operationId?: string }) => Promise<{ path: string } & SandboxWrite>} rm
 * @property {(from: string, to: string, options?: { operationId?: string }) => Promise<{ from: string, to: string } & SandboxWrite>} mv
 * @property {(dir?: string) => Promise<SandboxDirEntry[]>} list
 * @property {(prefix?: string) => Promise<SandboxEntry[]>} tree
 * @property {(pattern: string | RegExp, options?: { path?: string, glob?: string | null, ignoreCase?: boolean, maxResults?: number }) =>
 *   Promise<{ ok: boolean, exitCode: number | null, matches: { path: string | null, line: number | null, text: string }[], raw: string, stderr: string }>} search
 * @property {(options?: { path?: string, ext?: string | null, name?: string | null, kind?: string | null, maxResults?: number }) => Promise<SandboxEntry[]>} find
 */

/** Options of one command; the rest go to `runOnOs`. */
/** @typedef {{ operationId?: string, maxOutputLines?: number, spillover?: boolean, cwd?: string, accountName?: string, ephemeral?: 'auto' | 'always' | 'never', maxFuel?: number, stdin?: string, env?: Record<string, string>, writes?: readonly string[], signal?: AbortSignal }} SandboxExecOptions */
/** @typedef {{ operation: string, forked: boolean, code: string | null, message: string, phase?: string, operationId?: string, reason?: string, outcome?: string, pid?: string }} SandboxError */
/**
 * @typedef {object} SandboxExecResult
 * @property {boolean} ok
 * @property {number | null} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {string} cwd
 * @property {RunResult['reads'] | null} reads
 * @property {readonly string[] | null} wrote the drive paths it changed (at most 64); null for a refused run
 * @property {RunResult['usage']} usage
 * @property {{ durationMs: number, fuelUsed: number | null, fuelLimit: number | null, ephemeral: boolean, modified: boolean }} telemetry
 * @property {boolean} truncated
 * @property {RunResult['binary']} [binary] the streams that are not text, by reference
 * @property {string | null} logPath where the full output of a truncated run is
 * @property {boolean} ephemeral
 * @property {boolean} modified
 * @property {string} operationId
 * @property {string | null} code why a run was refused
 * @property {FailureExplanation | null} failure
 * @property {ReturnType<typeof explainMissingCommand>} missingCommand
 * @property {ReturnType<typeof suggestRecovery> | null} recovery
 * @property {{ operationId: string, cmd: string | string[], cwd: string, exitCode: number | null, code: string | null } | null} repro
 * @property {SandboxError[]} [warnings]
 */
/** @typedef {{ calls: number, failures: number, totalMs: number, maxMs: number }} LatencyStats */
/** @typedef {{ syncError: unknown, contentPublishError: unknown, lastPrefetchError: unknown, stopped: ReturnType<typeof stopSummary>[], latency?: Record<string, LatencyStats>, recentErrors: SandboxError[] }} SandboxDiagnostics */
/** @typedef {Awaited<ReturnType<NonNullable<Awaited<ReturnType<Session['operations']['get']>>>['inspect']>> | null} OperationReport */

/**
 * @typedef {object} RepoMap
 * @property {number} fileCount
 * @property {Record<string, number>} languages files by language
 * @property {Record<string, string>} scripts `package.json` scripts
 * @property {string[]} makeTargets
 * @property {string[]} testFiles
 * @property {{ path: string, size: number | null }[]} topFiles
 * @property {{ hasRepo: boolean, branch: string | null }} git
 */
/** @typedef {{ name: string, descriptor?: CasRef, argv?: string[], env?: Record<string, string>, maxFuel?: number }} SandboxJob */
/**
 * @typedef {object} SandboxInfo
 * @property {'chronolog-sandbox-info/v1'} format
 * @property {string} osName
 * @property {string} topic
 * @property {string} domain
 * @property {string} drive
 * @property {boolean} forked
 * @property {unknown} image
 * @property {number} envRevision
 * @property {object} policy
 * @property {{ vfs: boolean, db: boolean, source: boolean, procs: boolean }} topics
 * @property {{ shell: string, python: boolean, javascript: boolean, c: boolean, rust: boolean, sqlite: boolean, git: boolean }} runtimes
 * @property {string[]} builtins
 * @property {{ name: string, ref: CasRef, description: string | null }[]} packages
 * @property {SandboxJob[]} jobs
 * @property {RepoMap} [repoMap]
 */
/** @typedef {string | { name?: string, cmd: string }} SandboxCheck */
/**
 * @typedef {object} CheckResult
 * @property {string} name
 * @property {string} cmd
 * @property {boolean} ok
 * @property {number | null} exitCode
 * @property {number} durationMs
 * @property {FailedTest[]} failedTests
 * @property {Diagnostic[]} diagnostics
 * @property {string} stdout
 * @property {string} stderr
 * @property {SandboxExecResult['recovery']} recovery
 */
/** @typedef {{ label: string, createdAt: number, files: number }} CheckpointInfo */
/** @typedef {{ label: string, added: string[], modified: string[], deleted: string[] }} CheckpointDiff */

/**
 * @template [T=unknown]
 * @typedef {object} Speculation
 * @property {T} result
 * @property {ComputerDiff} diff
 * @property {ForkedSandbox} fork
 * @property {(options?: PublishForkOptions) => Promise<PublishedFork>} publish
 * @property {() => ReturnType<ComputerFork['discard']>} discard
 */
/** @typedef {{ title?: string, author?: string | null } & SandboxForkOptions} ProposeOptions */
/**
 * @template [T=unknown]
 * @typedef {Speculation<T> & { id: string, title: string, author: string | null, patch: string,
 *   saveProposal(path?: string, options?: { operationId?: string }): Promise<{ path: string, bytes: number } & SandboxWrite> }} Proposal
 */
/** @typedef {{ cmd: string, ok: boolean, exitCode: number | null, operationId: string, durationMs: number, failedTests: FailedTest[], diagnostics: Diagnostic[] }} VerifiedRun */
/**
 * @template [T=unknown]
 * @typedef {Proposal<T> & { verified: VerifiedRun | null, previewUrl: string | null,
 *   saveBundle(path?: string, options?: { operationId?: string }): Promise<{ path: string, bytes: number } & SandboxWrite> }} ProposalBundle
 */
/** @typedef {{ name?: string, patch?: string, cmd?: string, fn?: (fork: ForkedSandbox) => unknown }} Candidate */
/** @typedef {{ name: string, ok: boolean, result: unknown, diff: ComputerDiff | null, error: string | null }} CandidateResult */

/** @typedef {{ format: 'chronolog-lease/v1', id: string, agent: string, paths: string[], intent: string | null, createdAt: number, expiresAt: number }} Lease */
/** @typedef {{ leaseId: string, agent: string, intent: string | null, paths: string[], expiresAt: number }} LeaseConflict */
/**
 * Advisory edit leases kept on the drive.
 * @typedef {object} SandboxLeases
 * @property {(options?: { includeExpired?: boolean, now?: number }) => Promise<Lease[]>} list
 * @property {(paths: string | readonly string[], options?: { agent?: string | null, now?: number }) => Promise<LeaseConflict[]>} checkConflicts
 * @property {(paths: string | readonly string[], options?: { agent?: string, ttlMs?: number, intent?: string | null, force?: boolean, operationId?: string }) => Promise<Lease>} claim
 * @property {(leaseId: string, options?: { operationId?: string }) => Promise<{ released: boolean, id: string }>} release
 */
/** A tool for a model's function calling; `execute` takes what `inputSchema` describes. */
/** @typedef {{ name: string, description: string, inputSchema: object, execute(input?: unknown): unknown }} AgentTool */

/**
 * @typedef {object} SandboxShell a `cwd` and environment kept across commands
 * @property {string} cwd
 * @property {Record<string, string>} env
 * @property {() => void} reset
 * @property {(cmd: string, options?: SandboxExecOptions) => Promise<SandboxExecResult>} exec
 */

/**
 * @typedef {object} SandboxKernelOptions
 * @property {string | null} [pid] a live kernel to attach to
 * @property {KernelName | null} [named]
 * @property {string} [window]
 * @property {CasRef | null} [descriptorRef]
 * @property {string} [procsTopic]
 * @property {number} [cellFuel]
 * @property {Record<string, string>} [env]
 * @property {object} [permissions]
 * @property {((input: { updates: import('./notebook-kernel.mjs').KernelUpdate[], signal?: AbortSignal }) => unknown) | null} [simulate]
 * @property {KernelTransport | null} [transport]
 * @property {boolean} [attest]
 * @property {number} [maxQuanta]
 * @property {string | null} [templatePid]
 * @property {CreateKernelSessionOptions['useTemplate']} [useTemplate]
 * @property {boolean} [autoSeedTemplate]
 */
/** @typedef {import('./notebook-kernel.mjs').CreateKernelCoprocessorOptions} CoprocessorOptions */
/**
 * @typedef {object} SandboxKernel
 * @property {string | null} pid
 * @property {KernelName | null} named
 * @property {(options?: { deviceKey?: string | null }) =>
 *   Promise<(KernelLiveStatus & { window: string, status: string | null, waitReason: string | null }) | null>} state
 * @property {() => Promise<ReturnType<typeof kernelOutputs>>} outputs
 * @property {(source: string, options?: { cell?: string, intent?: string, named?: KernelName | null, requestId?: string, signal?: AbortSignal | null,
 *   onProgress?: OnKernelProgress | null, maxQuanta?: number, yieldAfterFirst?: boolean }) => Promise<KernelRun>} run
 * @property {(options?: { signal?: AbortSignal | null }) => ReturnType<KernelSession['stepOnce']>} stepOnce
 * @property {(requestId: string, options?: { cell?: string, maxQuanta?: number, signal?: AbortSignal | null, onProgress?: OnKernelProgress | null }) =>
 *   ReturnType<KernelSession['continueRun']>} continueRun
 * @property {(options?: { window?: string, fromStep?: number | null, fromCheckpointRoot?: CasRef | null }) => Promise<SandboxKernel>} fork
 * @property {() => Promise<boolean>} end
 * @property {(pid?: string) => ReturnType<KernelSession['warmTemplate']>} warmTemplate
 * @property {(options?: Partial<Pick<CoprocessorOptions, 'signals' | 'peerId' | 'by' | 'maxQuanta' | 'leaseMs' | 'mode' | 'relayHandOffMs' | 'onStatus' | 'onError'>>) =>
 *   Promise<ReturnType<typeof createKernelCoprocessor>>} coprocess
 */

/**
 * What a warm template is booted from; unset fields come from the OS's job of that name.
 * @typedef {object} TemplateOverrides
 * @property {CasRef} [descriptorRef]
 * @property {string[]} [argv]
 * @property {Record<string, string>} [env]
 * @property {string} [cwd]
 * @property {{ cols: number, rows: number, raw?: boolean }} [tty]
 * @property {number} [maxFuel]
 * @property {AbortSignal | null} [signal]
 */
/** @typedef {import('./proc-templates.mjs').WarmedProgram} WarmedProgram */
/**
 * @typedef {object} SandboxTemplates
 * @property {TemplatePool} pool
 * @property {typeof templatePidFor} templatePidFor
 * @property {TemplatePool['list']} list
 * @property {TemplatePool['evictStale']} evictStale
 * @property {(program?: string, overrides?: TemplateOverrides) => ReturnType<TemplatePool['warm']>} warm
 * @property {(options?: { programs?: readonly string[], signal?: AbortSignal | null }) => Promise<WarmedProgram[]>} warmDefaults
 * @property {(programOrSpec: string | Parameters<TemplatePool['forkOrSpawn']>[0], options: TemplateOverrides & Parameters<TemplatePool['forkOrSpawn']>[1]) =>
 *   ReturnType<TemplatePool['forkOrSpawn']>} forkOrSpawn
 */

/** @typedef {{ shared?: boolean, follow?: boolean, at?: import('./fork.mjs').ForkComputerOptions['at'], cwd?: string, accountName?: string | null }} SandboxForkOptions */
/**
 * @typedef {object} SandboxOptions
 * @property {SandboxApp} [rootApp] the parent, when the sandbox wraps a branch
 * @property {string} [name] the `os/<name>`
 * @property {string} [domain]
 * @property {string} [drive]
 * @property {string} [dbTopic]
 * @property {string} [sourceTopic]
 * @property {string} [procTopic]
 * @property {string} [cwd]
 * @property {string | null} [accountName]
 * @property {boolean} [isFork]
 * @property {ComputerFork | null} [forkHandle]
 * @property {SandboxError[]} [recentErrors]
 * @property {boolean} [latency] keep per-operation timings
 * @property {Map<string, LatencyStats> | null} [timings]
 */
/**
 * The computer as an agent uses it. A fork also has `branch`, `diff`, `publish` and `discard`.
 * @typedef {object} Sandbox
 * @property {string} name
 * @property {string} topic
 * @property {string} domain
 * @property {string} drive
 * @property {boolean} forked
 * @property {ComputerFork['branch']} [branch]
 * @property {() => Promise<ComputerDiff>} [diff]
 * @property {(options?: PublishForkOptions) => Promise<PublishedFork>} [publish]
 * @property {() => ReturnType<ComputerFork['discard']>} [discard]
 * @property {(cmdOrArgv: string | string[], options?: SandboxExecOptions) => Promise<SandboxExecResult>} exec
 * @property {(options?: { cwd?: string, env?: Record<string, string> }) => SandboxShell} shell
 * @property {SandboxFs} fs
 * @property {(args: string | string[], options?: SandboxExecOptions) => Promise<SandboxExecResult>} git
 * @property {(statement: string, params?: unknown[], options?: { write?: boolean, operationId?: string }) => Promise<unknown>} sql the query's answer, or the write
 * @property {(options?: { repoMap?: boolean, maxFiles?: number }) => Promise<SandboxInfo>} inspect
 * @property {() => SandboxDiagnostics} diagnostics
 * @property {(factId: string, options?: { confirmed?: boolean }) => Promise<import('./stopped.mjs').TakenBack>} takeBack
 * @property {(operationId: string) => Promise<OperationReport>} operation
 * @property {(options?: { cwd?: string, checks?: SandboxCheck[] | null }) => Promise<{ ok: boolean, checks: CheckResult[] }>} verify
 * @property {(label?: string) => Promise<CheckpointInfo>} checkpoint
 * @property {() => CheckpointInfo[]} checkpoints
 * @property {(label: string) => Promise<CheckpointDiff>} diffSince
 * @property {(label: string, options?: { operationId?: string }) =>
 *   Promise<{ label: string, restored: string[], deleted: string[] } & Partial<Omit<SandboxWrite, 'operationId'>> & { operationId: string | null }>} rewind
 * @property {(options?: SandboxForkOptions) => Promise<ForkedSandbox>} fork
 * @property {<T>(fn: (fork: ForkedSandbox) => T | Promise<T>, options?: SandboxForkOptions) => Promise<Speculation<T>>} try
 * @property {(candidates: Candidate[], options?: { publishWinner?: boolean }) =>
 *   Promise<{ ok: boolean, winner: string | null, published: boolean, results: CandidateResult[] }>} tryAll
 * @property {<T>(fn: (fork: ForkedSandbox) => T | Promise<T>, options?: ProposeOptions) => Promise<Proposal<T>>} propose
 * @property {<T>(fn: (fork: ForkedSandbox) => T | Promise<T>, options?: ProposeOptions & { verifyCmd?: string | null, previewUrl?: string | null }) =>
 *   Promise<ProposalBundle<T>>} proposeBundle
 * @property {SandboxLeases} leases
 * @property {typeof HTTP_EGRESS_PRESETS} egressPresets
 * @property {(options?: SandboxKernelOptions) => SandboxKernel} kernel
 * @property {(options?: { procsTopic?: string, maxTemplates?: number, transport?: import('./proc-templates.mjs').TemplateTransport | null, attest?: boolean }) => SandboxTemplates} templates
 * @property {() => AgentTool[]} agentTools
 */
/** @typedef {Sandbox & Required<Pick<Sandbox, 'branch' | 'diff' | 'publish' | 'discard'>>} ForkedSandbox */

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()
const ONE_PER_BYTE = new TextDecoder('latin1')

function sandboxError(/** @type {string} */ code, /** @type {string} */ message, /** @type {Record<string, unknown>} */ extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}

/**
 * Normalize a guest or drive path to a canonical `chronolog/vfs` path (`/...`, without `/mnt`).
 * Accepts either `/mnt/work/a.txt` or `/work/a.txt`. Rejects relative paths, `..` traversal,
 * backslashes and NUL bytes.
 */
export function normalizeDrivePath(/** @type {string} */ rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw sandboxError('SANDBOX_INVALID_PATH', `Invalid sandbox path: ${String(rawPath)}`)
  }
  let stripped = rawPath === '/mnt' ? '/' : rawPath.startsWith('/mnt/') ? rawPath.slice(4) : rawPath
  /** @type {string[]} */
  const parts = []
  for (const seg of stripped.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') throw sandboxError('SANDBOX_INVALID_PATH', `Path traversal not allowed: ${rawPath}`)
    parts.push(seg)
  }
  return parts.length === 0 ? '/' : '/' + parts.join('/')
}

/** Convert a canonical drive path (`/...`) to its guest shell path (`/mnt/...`). */
export function toGuestPath(/** @type {string} */ drivePath) {
  const norm = normalizeDrivePath(drivePath)
  return norm === '/' ? '/mnt' : '/mnt' + norm
}

function parentDir(/** @type {string} */ drivePath) {
  const idx = drivePath.lastIndexOf('/')
  return idx <= 0 ? '/' : drivePath.slice(0, idx)
}

/**
 * Parse a standard unified diff into per-file hunks (`{ oldPath, newPath, hunks }`).
 * Rejects empty or malformed patches with `SANDBOX_PATCH_FAILED`.
 */
/** @returns {PatchFile[]} */
export function parseUnifiedPatch(/** @type {string} */ patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) {
    throw sandboxError('SANDBOX_PATCH_FAILED', 'Patch text must be a non-empty unified diff.')
  }
  const lines = patchText.replace(/\r\n/gu, '\n').split('\n')
  /** @type {PatchFile[]} */
  const files = []
  let i = 0
  const stripPrefix = (/** @type {string} */ raw) => {
    const clean = raw.split('\t')[0].trim()
    if (clean === '/dev/null') return null
    const stripped = clean.replace(/^[ab]\//u, '')
    return stripped.startsWith('/') ? stripped : '/' + stripped
  }
  while (i < lines.length) {
    const line = lines[i]
    if (!line.startsWith('--- ')) { i += 1; continue }
    const oldRaw = line.slice(4)
    const next = lines[i + 1]
    if (typeof next !== 'string' || !next.startsWith('+++ ')) {
      throw sandboxError('SANDBOX_PATCH_FAILED', `Missing +++ header after: ${line}`)
    }
    const oldPath = stripPrefix(oldRaw)
    const newPath = stripPrefix(next.slice(4))
    if (!oldPath && !newPath) throw sandboxError('SANDBOX_PATCH_FAILED', 'Patch file entry has neither old nor new path.')
    i += 2
    /** @type {PatchHunk[]} */
    const hunks = []
    while (i < lines.length && !lines[i].startsWith('--- ') && !lines[i].startsWith('diff --git ')) {
      const hdr = lines[i]
      if (!hdr.startsWith('@@ ')) { i += 1; continue }
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(hdr)
      if (!m) throw sandboxError('SANDBOX_PATCH_FAILED', `Malformed hunk header: ${hdr}`)
      const oldStart = Number(m[1])
      const oldCount = m[2] === undefined ? 1 : Number(m[2])
      const newStart = Number(m[3])
      const newCount = m[4] === undefined ? 1 : Number(m[4])
      i += 1
      /** @type {PatchLine[]} */
      const hunkLines = []
      let seenOld = 0
      let seenNew = 0
      while (i < lines.length && (seenOld < oldCount || seenNew < newCount)) {
        const hl = lines[i]
        if (hl === '\\ No newline at end of file') { i += 1; continue }
        const tag = hl[0]
        if (tag === ' ') { hunkLines.push({ tag: ' ', text: hl.slice(1) }); seenOld += 1; seenNew += 1 }
        else if (tag === '-') { hunkLines.push({ tag: '-', text: hl.slice(1) }); seenOld += 1 }
        else if (tag === '+') { hunkLines.push({ tag: '+', text: hl.slice(1) }); seenNew += 1 }
        else if (hl === '' && seenOld === oldCount && seenNew === newCount) break
        else throw sandboxError('SANDBOX_PATCH_FAILED', `Unexpected hunk line: ${hl}`)
        i += 1
      }
      if (seenOld !== oldCount || seenNew !== newCount) {
        throw sandboxError('SANDBOX_PATCH_FAILED', `Hunk line count mismatch in ${newPath ?? oldPath}`)
      }
      hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines })
    }
    if (hunks.length === 0) throw sandboxError('SANDBOX_PATCH_FAILED', `No hunks found for ${newPath ?? oldPath}`)
    files.push({ oldPath, newPath, hunks })
  }
  if (files.length === 0) throw sandboxError('SANDBOX_PATCH_FAILED', 'No unified diff file headers (--- / +++) found.')
  return files
}

function applyHunksToText(/** @type {string} */ beforeText, /** @type {PatchHunk[]} */ hunks, /** @type {string} */ pathLabel) {
  const hadTrailingNewline = beforeText.endsWith('\n')
  const origLines = beforeText === '' ? [] : (hadTrailingNewline ? beforeText.slice(0, -1).split('\n') : beforeText.split('\n'))
  /** @type {string[]} */
  const out = []
  let cursor = 0
  for (const hunk of hunks) {
    const startIdx = Math.max(0, hunk.oldStart === 0 ? 0 : hunk.oldStart - 1)
    if (startIdx < cursor || startIdx > origLines.length) {
      throw sandboxError('SANDBOX_PATCH_FAILED', `Hunk out of range at line ${hunk.oldStart} in ${pathLabel}`)
    }
    while (cursor < startIdx) out.push(origLines[cursor++])
    for (const hl of hunk.lines) {
      if (hl.tag === ' ') {
        if (origLines[cursor] !== hl.text) {
          throw sandboxError('SANDBOX_PATCH_FAILED', `Patch context mismatch at line ${cursor + 1} in ${pathLabel}`)
        }
        out.push(origLines[cursor++])
      } else if (hl.tag === '-') {
        if (origLines[cursor] !== hl.text) {
          throw sandboxError('SANDBOX_PATCH_FAILED', `Patch deletion mismatch at line ${cursor + 1} in ${pathLabel}`)
        }
        cursor += 1
      } else if (hl.tag === '+') {
        out.push(hl.text)
      }
    }
  }
  while (cursor < origLines.length) out.push(origLines[cursor++])
  return out.length === 0 ? '' : out.join('\n') + '\n'
}

/** Generate a simple unified diff between two UTF-8 strings for one file path. */
function makeSimpleUnifiedDiff(/** @type {string} */ path, /** @type {string | null} */ beforeText, /** @type {string | null} */ afterText) {
  const aLines = beforeText === null ? [] : (beforeText.endsWith('\n') ? beforeText.slice(0, -1).split('\n') : beforeText === '' ? [] : beforeText.split('\n'))
  const bLines = afterText === null ? [] : (afterText.endsWith('\n') ? afterText.slice(0, -1).split('\n') : afterText === '' ? [] : afterText.split('\n'))
  const oldHdr = beforeText === null ? '/dev/null' : `a${path}`
  const newHdr = afterText === null ? '/dev/null' : `b${path}`
  const oldStart = aLines.length === 0 ? 0 : 1
  const newStart = bLines.length === 0 ? 0 : 1
  return [
    `--- ${oldHdr}`,
    `+++ ${newHdr}`,
    `@@ -${oldStart},${aLines.length} +${newStart},${bLines.length} @@`,
    ...aLines.map(l => '-' + l),
    ...bLines.map(l => '+' + l),
  ].join('\n') + '\n'
}

/** Extract top-level symbol declarations with 1-based line numbers for common coding languages. */
export function extractSymbols(/** @type {string | null | undefined} */ source, path = '') {
  const ext = String(path).split('.').pop()?.toLowerCase() ?? ''
  const lines = String(source ?? '').split('\n')
  /** @type {CodeSymbol[]} */
  const symbols = []
  const push = (/** @type {string} */ kind, /** @type {string} */ name, /** @type {number} */ line, /** @type {string} */ signature) => symbols.push({ name, kind, line, signature: signature.trim().slice(0, 140) })
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const n = i + 1
    if (ext === 'py') {
      const cls = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (cls) { push('class', cls[2], n, line); continue }
      const fn = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(line)
      if (fn) { push(fn[1].length > 0 ? 'method' : 'function', fn[2], n, line); continue }
    } else if (ext === 'rs') {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (m) { push(m[1] === 'fn' ? 'function' : m[1], m[2], n, line); continue }
    } else if (ext === 'go') {
      const fn = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(line)
      if (fn) { push('function', fn[1], n, line); continue }
      const ty = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/u.exec(line)
      if (ty) { push(ty[2], ty[1], n, line); continue }
    } else if (['c', 'h', 'cc', 'cpp', 'hpp'].includes(ext)) {
      const ty = /^(?:typedef\s+)?(struct|enum|union|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (ty) { push(ty[1], ty[2], n, line); continue }
      const fn = /^[A-Za-z_][A-Za-z0-9_\s*]+?\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*\)\s*\{/u.exec(line)
      if (fn && !['if', 'for', 'while', 'switch', 'return'].includes(fn[1])) { push('function', fn[1], n, line); continue }
    } else {
      // JS / TS / MJS / TSX default
      const cls = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
      if (cls) { push('class', cls[1], n, line); continue }
      const fn = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/u.exec(line)
      if (fn) { push('function', fn[1], n, line); continue }
      const arrow = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/u.exec(line)
      if (arrow) { push('function', arrow[1], n, line); continue }
      const iface = /^\s*(?:export\s+)?(interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
      if (iface) { push(iface[1], iface[2], n, line); continue }
    }
  }
  return symbols
}

/** What `fs.write` puts into the log itself. */
const INLINE_FILE_BYTES = 64 * 1024

/** Submit one or more topic updates cleanly on either a live `app` or a forked `branch`. */
async function submitVfs(/** @type {OsApp} */ target, /** @type {{ domain: string, updates: LogTopicUpdate[], operationId?: string, content?: string[] }} */ { domain, updates, operationId, content }) {
  const id = operationId ?? `sandbox.${globalThis.crypto.randomUUID()}`
  if (typeof target.sync !== 'function') {
    const preview = await submitOperation(target, { operationId: id, updates })
    if (!preview?.accepted) {
      const reason = refusalReason(preview) ?? 'vfs:rejected'
      throw sandboxError(`SANDBOX_WRITE_REFUSED:${reason}`, `Sandbox write refused (${reason})`, { reason, operationId: id })
    }
    return { operationId: id, accepted: true, forked: true }
  }
  const op = await submitOperation(target, { domain, operationId: id, updates, ...(content ? { content } : {}) })
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') {
    const reason = refusalReason(done) ?? 'vfs:rejected'
    throw sandboxError(`SANDBOX_WRITE_REFUSED:${reason}`, `Sandbox write refused (${reason})`, { reason, operationId: id })
  }
  const { caughtUp } = target
  if (caughtUp) await observeOperation(op, 'caughtUp', () => caughtUp.call(target))
  return { operationId: id, accepted: true, forked: false }
}

function vfsCommand(/** @type {string} */ drive, /** @type {string} */ command, /** @type {Record<string, unknown>} */ args) {
  return { topic: drive, command, input: { command, arguments: args } }
}

/**
 * Create a Sandbox view over an already-bound `os/<name>` on `app` (or a `forkComputer` branch).
 * Set `rootApp` to the parent `app` when wrapping a `branch`, so by-reference drive reads resolve
 * blobs through `rootApp.content`.
 */
/**
 * Find the closest fuzzy line window in `sourceText` when an exact `oldText` edit fails.
 * Uses whitespace-normalized line & token overlap so agents recover in 1 turn.
 */
/** @returns {ClosestMatch | null} */
export function findClosestMatch(/** @type {string | null | undefined} */ sourceText, /** @type {string | null | undefined} */ oldText) {
  const srcLines = String(sourceText ?? '').split('\n')
  const wantLines = String(oldText ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  if (srcLines.length === 0 || wantLines.length === 0) return null
  const tokenize = (/** @type {string} */ s) => new Set(s.toLowerCase().split(/[^a-z0-9_]+/u).filter(Boolean))
  const wantTokens = tokenize(wantLines.join(' '))
  const win = Math.max(1, Math.min(srcLines.length, wantLines.length))
  /** @type {ClosestMatch | null} */
  let best = null
  for (let start = 0; start <= srcLines.length - win; start++) {
    const slice = srcLines.slice(start, start + win)
    const sliceNorm = slice.map(l => l.trim())
    let exactHits = 0
    for (const wl of wantLines) if (sliceNorm.includes(wl)) exactHits++
    const tok = tokenize(sliceNorm.join(' '))
    let overlap = 0
    for (const t of wantTokens) if (tok.has(t)) overlap++
    const tokScore = wantTokens.size > 0 ? overlap / wantTokens.size : 0
    const lineScore = exactHits / wantLines.length
    const score = 0.6 * lineScore + 0.4 * tokScore
    if (!best || score > best.score) {
      best = { startLine: start + 1, endLine: start + win, score: Number(score.toFixed(3)), snippet: slice.join('\n') }
    }
  }
  return best && best.score >= 0.25 ? best : null
}

/**
 * Truncate noisy stdout/stderr to head + tail lines, preserving stack traces and pointing
 * agents to a spillover log path when full output was persisted.
 */
/** @returns {TruncatedOutput} */
export function truncateOutput(/** @type {string | null | undefined} */ text, /** @type {{ maxLines?: number, headLines?: number, tailLines?: number, logPath?: string | null }} */ { maxLines = 120, headLines = 40, tailLines = 80, logPath = null } = {}) {
  const raw = String(text ?? '')
  const lines = raw.split('\n')
  if (!Number.isInteger(maxLines) || maxLines <= 0 || lines.length <= maxLines) {
    return { text: raw, truncated: false, totalLines: lines.length, omittedLines: 0, logPath: null }
  }
  const head = Math.max(1, Math.min(headLines, maxLines - 1))
  const tail = Math.max(1, Math.min(tailLines, maxLines - head))
  const omitted = lines.length - head - tail
  if (omitted <= 0) return { text: raw, truncated: false, totalLines: lines.length, omittedLines: 0, logPath: null }
  const note = logPath
    ? `... (${omitted} lines omitted; full log saved at ${logPath} — inspect with rg or sed -n) ...`
    : `... (${omitted} lines omitted) ...`
  return {
    text: [...lines.slice(0, head), note, ...lines.slice(lines.length - tail)].join('\n'),
    truncated: true,
    totalLines: lines.length,
    omittedLines: omitted,
    logPath,
  }
}

/** Parse structured compiler/linter diagnostics and failed test names from tool stdout/stderr. */
export function parseDiagnostics(/** @type {string | null | undefined} */ output) {
  const text = String(output ?? '')
  /** @type {Diagnostic[]} */
  const diagnostics = []
  /** @type {FailedTest[]} */
  const failedTests = []
  const seenDiag = new Set()
  // node:test's spec report names each failed test again, with its error, under `✖ failing tests:`.
  const lines = text.split('\n')
  const summary = lines.findIndex(line => line.trim() === '✖ failing tests:')
  for (let at = Math.max(summary, 0); summary >= 0 && at < lines.length; at++) {
    const m = /^✖ (.+) \([\d.]+ms\)$/u.exec(lines[at].trim())
    if (m) failedTests.push({ name: m[1], message: (lines[at + 1] ?? '').trim(), runner: 'node:test' })
  }
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    let m
    if ((m = /^not ok\s*-\s*([^:]+)(?::\s*(.*))?$/u.exec(t))) {
      failedTests.push({ name: m[1].trim(), message: (m[2] ?? '').trim(), runner: 'node:test' })
    } else if ((m = /^FAILED\s+([^\s]+)(?:\s*-\s*(.*))?$/u.exec(t))) {
      failedTests.push({ name: m[1].trim(), message: (m[2] ?? '').trim(), runner: 'pytest' })
    } else if ((m = /^([^\s:][^:]*\.[a-zA-Z0-9]+):(\d+)(?::(\d+))?:\s*(error|warning|note)?\s*:?\s*(.+)$/u.exec(t))) {
      const key = `${m[1]}:${m[2]}:${m[5]}`
      if (!seenDiag.has(key)) {
        seenDiag.add(key)
        diagnostics.push({ file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : null, severity: m[4] ?? 'error', message: m[5].trim() })
      }
    } else if ((m = /^File "([^"]+)", line (\d+)(?:, in (.+))?$/u.exec(t))) {
      const key = `${m[1]}:${m[2]}`
      if (!seenDiag.has(key)) {
        seenDiag.add(key)
        diagnostics.push({ file: m[1], line: Number(m[2]), col: null, severity: 'error', message: m[3] ? `in ${m[3]}` : 'traceback' })
      }
    }
  }
  return { failedTests, diagnostics }
}

const EXT_TO_LANG = Object.freeze(/** @type {Record<string, string>} */ ({
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.mts': 'typescript', '.tsx': 'typescript',
  '.py': 'python', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
  '.rs': 'rust', '.go': 'go', '.sh': 'shell', '.sql': 'sql', '.wat': 'wasm', '.lua': 'lua',
}))

/** @returns {Sandbox} */
function buildSandbox(/** @type {SandboxApp} */ target, /** @type {SandboxOptions} */ {
  rootApp = target,
  name = 'dev',
  domain: rawDomain,
  drive = 'vfs',
  dbTopic = 'db',
  sourceTopic = 'source',
  procTopic = 'procs',
  cwd = '/mnt',
  accountName = null,
  isFork = false,
  forkHandle = null,
  recentErrors = [],
  latency = false,
  timings = latency ? new Map() : null,
} = {}) {
  const topic = osTopic(name)
  const domain = resolveTopicDomain(rootApp, topic, rawDomain)
  // What reads files stored by reference and long output: a fork has a store of its own
  const stored = target.content ? target : rootApp
  // Fixed labels only. No path, payload, command text or per-request samples.
  /**
   * @template {Function} F
   * @param {string} label
   * @param {F} fn
   * @returns {F}
   */
  function timed(label, fn) {
    if (!timings) return fn
    /** @this {unknown} @param {unknown[]} args */
    const timedFn = async function (...args) {
      const start = performance.now()
      let failed = false
      try {
        const value = await fn.apply(this, args)
        failed = value?.ok === false
        return value
      } catch (error) {
        failed = true
        throw error
      } finally {
        const elapsed = performance.now() - start
        let stats = timings.get(label)
        if (!stats) {
          stats = { calls: 0, failures: 0, totalMs: 0, maxMs: 0 }
          timings.set(label, stats)
        }
        stats.calls++
        if (failed) stats.failures++
        stats.totalMs += elapsed
        stats.maxMs = Math.max(stats.maxMs, elapsed)
      }
    }
    return /** @type {F} */ (/** @type {unknown} */ (timedFn))
  }
  const queryFn = timed('drive.query', (/** @type {string} */ t, /** @type {unknown} */ input) => target.query(t, input))
  const writeDrive = timed('drive.commit', submitVfs)
  async function operation(/** @type {string} */ operationId) {
    if (typeof operationId !== 'string' || !operationId) throw new TypeError('An operation ID is required.')
    if (!rootApp?.operations?.get) throw sandboxError('SANDBOX_OPERATION_UNAVAILABLE', 'Session has no operation index.')
    const handle = await rootApp.operations.get(operationId)
    return handle ? handle.inspect() : null
  }
  /** @type {string[] | null} */
  let cachedCommands = null

  // Local to the agent and its speculative children. Never append diagnostics to the log.
  function recordError(/** @type {unknown} */ thrown, /** @type {string} */ operation, /** @type {{ operationId?: string, pid?: string }} */ context = {}) {
    const error = /** @type {Partial<Record<'phase' | 'operationId' | 'reason' | 'outcome' | 'code' | 'message', unknown>> | null | undefined} */ (thrown)
    /** @type {SandboxError} */
    const entry = {
      operation, ...context, forked: isFork,
      ...Object.fromEntries(/** @type {const} */ (['phase', 'operationId', 'reason', 'outcome']).filter(k => typeof error?.[k] === 'string').map(k => [k, error?.[k]])),
      code: typeof error?.code === 'string' ? error.code : null,
      message: String(error?.message ?? thrown).slice(0, 2048),
    }
    if (recentErrors.length >= 32) recentErrors.shift()
    recentErrors.push(entry)
    return { ...entry }
  }

  /** @returns {SandboxDiagnostics} */
  function diagnostics() {
    const status = rootApp?.status
    return {
      syncError: status?.syncError ?? null,
      contentPublishError: status?.contentPublishError ?? null,
      lastPrefetchError: status?.lastPrefetchError ?? null,
      stopped: rootApp ? stoppedCommands(rootApp).map(stopSummary) : [],
      ...(timings && { latency: Object.fromEntries([...timings].map(([label, stats]) => [label, { ...stats }])) }),
      recentErrors: recentErrors.map(entry => ({ ...entry })),
    }
  }

  /** Take back the command the shared page stands still at (`diagnostics().stopped`); it cannot be undone. */
  function takeBack(/** @type {string} */ factId, /** @type {{ confirmed?: boolean }} */ options = {}) {
    return takeBackCommand(rootApp, factId, options)
  }

  async function jobDescriptors() {
    const jobs = /** @type {SandboxJob[]} */ (await target.query(topic, { query: 'jobs', includeDescriptors: true }))
    return Object.fromEntries(jobs.filter(job => typeof job?.name === 'string').map(job => [job.name, job]))
  }

  async function knownCommands() {
    if (cachedCommands !== null) return cachedCommands
    const desc = /** @type {{ builtins?: string[], packages?: { name: string }[] } | null | undefined} */ (await target.query(topic, { query: 'describe' }))
    const names = new Set([...(desc?.builtins ?? []), ...((desc?.packages ?? []).map(p => p.name))])
    cachedCommands = [...names].sort()
    return cachedCommands
  }

  /** Execute a command (`cmd` string or `argv` array) with telemetry, optional output spillover, repro handle, and recovery hints. */
  const exec = timed('exec', executeCommand)
  /** @returns {Promise<SandboxExecResult>} */
  async function executeCommand(/** @type {string | string[]} */ cmdOrArgv, /** @type {SandboxExecOptions} */ opts = {}) {
    const isArgv = Array.isArray(cmdOrArgv)
    const operationId = opts.operationId ?? `sandbox.exec.${globalThis.crypto.randomUUID()}`
    const { maxOutputLines = 0, spillover = true, ...runOpts } = opts
    const effectiveCwd = runOpts.cwd ?? cwd
    const t0 = Date.now()
    const run = /** @type {import('./shapes.mjs').OsRun} */ (await runOnOs(target, {
      name,
      domain,
      cwd: effectiveCwd,
      ...(accountName !== null && runOpts.accountName === undefined ? { accountName } : {}),
      ...runOpts,
      ...(isArgv ? { argv: cmdOrArgv } : { cmd: String(cmdOrArgv) }),
      operationId,
    }))
    const durationMs = Date.now() - t0
    const result = run.result ?? null
    const ok = result !== null && result.exitCode === 0
    const rawStderr = result?.stderr ?? ''
    const rawStdout = result?.stdout ?? ''
    /** @type {SandboxError[]} */
    const warnings = []
    /** @type {FailureExplanation | null} */
    let failure = null
    /** @type {SandboxExecResult['missingCommand']} */
    let missingCommand = null
    /** @type {SandboxExecResult['recovery']} */
    let recovery = null
    if (!ok) {
      failure = explainFailure(run.code ?? result, { status: /** @type {number | undefined} */ (result?.exitCode), stderr: rawStderr })
      if (rawStderr) {
        const commands = await knownCommands().catch(error => {
          warnings.push(recordError(error, 'Looking up commands', { operationId }))
          return []
        })
        missingCommand = explainMissingCommand(rawStderr, { commands })
      }
      recovery = suggestRecovery(failure, { stderr: rawStderr, code: run.code, missingCommand })
    }
    let stdout = rawStdout
    let stderr = rawStderr
    /** @type {string | null} */
    let logPath = null
    let truncated = false
    if (Number.isInteger(maxOutputLines) && maxOutputLines > 0) {
      const needOut = rawStdout.split('\n').length > maxOutputLines
      const needErr = rawStderr.split('\n').length > maxOutputLines
      if (needOut || needErr) {
        truncated = true
        if (spillover && runOpts.ephemeral !== 'always') {
          const safeId = String(run.operationId ?? operationId).replace(/[^A-Za-z0-9._-]/gu, '_')
          const candidatePath = `/shared/.runs/${safeId}.log`
          const combined = (rawStdout ? `=== STDOUT ===\n${rawStdout}\n` : '') + (rawStderr ? `=== STDERR ===\n${rawStderr}\n` : '')
          const saved = await fsApi.write(candidatePath, combined, { mkdirp: true }).catch(error => {
            warnings.push(recordError(error, 'Saving command output', { operationId }))
            return null
          })
          if (saved) logPath = toGuestPath(candidatePath)
        }
        if (needOut) stdout = truncateOutput(rawStdout, { maxLines: maxOutputLines, logPath }).text
        if (needErr) stderr = truncateOutput(rawStderr, { maxLines: maxOutputLines, logPath }).text
      }
    }
    const usage = result?.usage ?? null
    const telemetry = {
      durationMs,
      fuelUsed: usage?.wasmOps ?? null, // what `maxFuel` bounds
      fuelLimit: runOpts.maxFuel ?? null,
      ephemeral: run.ephemeral === true,
      modified: run.modified === true,
    }
    const repro = ok ? null : {
      operationId: run.operationId ?? operationId,
      cmd: isArgv ? cmdOrArgv : String(cmdOrArgv),
      cwd: result?.cwd ?? effectiveCwd,
      exitCode: result?.exitCode ?? null,
      code: run.code ?? null,
    }
    return {
      ok,
      exitCode: result?.exitCode ?? null,
      stdout,
      stderr,
      cwd: result?.cwd ?? effectiveCwd,
      reads: result?.reads ?? null,
      wrote: result ? run.wrote ?? [] : null,
      usage,
      telemetry,
      truncated,
      ...(result?.binary ? { binary: result.binary } : {}),
      logPath,
      ephemeral: run.ephemeral === true,
      modified: run.modified === true,
      operationId: run.operationId ?? operationId,
      code: run.code ?? null,
      failure,
      missingCommand,
      recovery,
      repro,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  /** @type {SandboxFs} */
  const fsApi = {
    /** Stat a file or directory on the shared drive (returns null if missing). */
    async stat(path) {
      const p = normalizeDrivePath(path)
      return /** @type {VfsEntry | null} */ (await target.query(drive, { query: 'stat', arguments: { path: p } }))
    },

    /** Whether a file or directory exists at `path`. */
    async exists(path) {
      return (await fsApi.stat(path)) !== null
    },

    /** Read raw bytes from a drive file (returns null if missing or a directory). */
    async readBytes(path) {
      const p = normalizeDrivePath(path)
      return readDriveFile(stored, queryFn, drive, p)
    },

    /** Read a UTF-8 text file from the drive (returns null if missing or a directory). */
    async read(path) {
      const bytes = await fsApi.readBytes(path)
      return bytes === null ? null : TEXT_DECODER.decode(bytes)
    },

    /** Create a directory (`parents: true` by default). */
    async mkdir(path, { parents = true, operationId } = {}) {
      const p = normalizeDrivePath(path)
      if (p === '/') return { path: '/', created: false }
      const res = await writeDrive(target, {
        domain,
        operationId,
        updates: [vfsCommand(drive, 'mkdir', { path: p, parents })],
      })
      return { path: p, ...res }
    },

    /**
     * Write a UTF-8 string or Uint8Array directly to `vfs` (zero shell escaping).
     * Creates missing parent directories automatically when `mkdirp` is true (default).
     * More than 64 KiB go as a blob beside the log, and only their reference into it. `{ ref, size }`
     * is such a blob that this device has stored already.
     */
    async write(path, content, { mkdirp = true, expectedVersion, operationId } = {}) {
      const p = normalizeDrivePath(path)
      if (p === '/') throw sandboxError('SANDBOX_INVALID_PATH', 'Cannot write to drive root /')
      let blob = typeof content === 'object' && 'ref' in content ? content : null
      const bytes = blob ? null : content instanceof Uint8Array ? content : TEXT_ENCODER.encode(String(content))
      /** @type {string[] | undefined} */
      let stores
      // A fork's writes are said again when it is published, and carry their bytes until then
      if (bytes && bytes.length > INLINE_FILE_BYTES && !isFork && rootApp.cas) {
        const { hash } = await putBlobDag(rootApp.cas, bytes, isSealed(rootApp, domain) ? 'private' : 'public')
        blob = { ref: casRef(hash), size: bytes.length }
        stores = [hash]
      }
      /** @type {LogTopicUpdate[]} */
      const updates = []
      const parent = parentDir(p)
      if (mkdirp && parent !== '/') {
        const st = await fsApi.stat(parent)
        if (!st) updates.push(vfsCommand(drive, 'mkdir', { path: parent, parents: true }))
      }
      updates.push(vfsCommand(drive, 'writeFile', {
        path: p,
        ...(blob ? { ref: blob.ref, size: blob.size } : { base64: bytesToBase64(bytes ?? new Uint8Array()) }),
        ...(expectedVersion !== undefined ? { expectedVersion, onConflict: 'reject' } : {}),
      }))
      const res = await writeDrive(target, { domain, operationId, updates, content: stores })
      return { path: p, bytes: bytes?.byteLength ?? blob?.size ?? 0, ...res }
    },

    /**
     * Exact search-and-replace edit with optimistic concurrency (`expectedVersion`).
     * Refuses with `SANDBOX_FILE_NOT_FOUND` if missing, `SANDBOX_EDIT_NOT_FOUND` if `oldText`
     * does not match, or `SANDBOX_EDIT_AMBIGUOUS` if it matches more than once without `replaceAll`.
     */
    async edit(path, { oldText, newText, replaceAll = false, operationId } = /** @type {{ oldText: string, newText: string }} */ ({})) {
      if (typeof oldText !== 'string' || oldText.length === 0 || typeof newText !== 'string') {
        throw sandboxError('SANDBOX_EDIT_NOT_FOUND', 'oldText must be a non-empty string and newText a string')
      }
      const p = normalizeDrivePath(path)
      const st = await fsApi.stat(p)
      if (!st || st.kind !== 'file') throw sandboxError('SANDBOX_FILE_NOT_FOUND', `File not found: ${p}`)
      const bytes = await readDriveFile(stored, queryFn, drive, p, { expect: st })
      const before = TEXT_DECODER.decode(bytes)
      const first = before.indexOf(oldText)
      if (first < 0) {
        const closestMatch = findClosestMatch(before, oldText)
        const hint = closestMatch
          ? ` (closest match at lines ${closestMatch.startLine}-${closestMatch.endLine}, score ${closestMatch.score}:\n${closestMatch.snippet}\n)`
          : ''
        throw sandboxError('SANDBOX_EDIT_NOT_FOUND', `Target text not found in ${p}${hint}`, {
          closestMatch,
          recovery: suggestRecovery(null, { code: 'SANDBOX_EDIT_NOT_FOUND' }),
        })
      }
      let count = 0
      let after
      if (replaceAll) {
        const parts = before.split(oldText)
        count = parts.length - 1
        after = parts.join(newText)
      } else {
        if (before.indexOf(oldText, first + oldText.length) >= 0) {
          throw sandboxError('SANDBOX_EDIT_AMBIGUOUS', `Target text appears multiple times in ${p}; provide more context or set replaceAll: true`)
        }
        count = 1
        after = before.slice(0, first) + newText + before.slice(first + oldText.length)
      }
      const written = await fsApi.write(p, after, {
        mkdirp: false,
        expectedVersion: st.version,
        operationId,
      })
      return { path: p, replacements: count, bytes: written.bytes, operationId: written.operationId }
    },

    /**
     * Atomically apply a unified diff patch across one or more files on the shared drive.
     * Validates all hunks and file versions in memory before submitting one atomic VFS batch.
     */
    async applyPatch(patchText, { operationId } = {}) {
      const parsed = parseUnifiedPatch(patchText)
      /** @type {LogTopicUpdate[]} */
      const updates = []
      /** @type {PatchedFile[]} */
      const planned = []
      const ensuredDirs = new Set()
      for (const entry of parsed) {
        const oldP = entry.oldPath ? normalizeDrivePath(entry.oldPath) : null
        const newP = entry.newPath ? normalizeDrivePath(entry.newPath) : null
        if (newP === null && oldP !== null) {
          const st = await fsApi.stat(oldP)
          if (!st || st.kind !== 'file') throw sandboxError('SANDBOX_FILE_NOT_FOUND', `File not found: ${oldP}`)
          const before = TEXT_DECODER.decode(await readDriveFile(stored, queryFn, drive, oldP, { expect: st }))
          applyHunksToText(before, entry.hunks, oldP)
          updates.push(vfsCommand(drive, 'delete', { path: oldP, recursive: false }))
          planned.push({ path: oldP, action: 'deleted', hunks: entry.hunks.length })
          continue
        }
        const targetPath = /** @type {string} */ (newP) // the parser refuses a file with neither path
        const st = oldP ? await fsApi.stat(oldP) : null
        if (oldP && (!st || st.kind !== 'file')) {
          throw sandboxError('SANDBOX_FILE_NOT_FOUND', `File not found: ${oldP}`)
        }
        const before = st && oldP ? TEXT_DECODER.decode(await readDriveFile(stored, queryFn, drive, oldP, { expect: st })) : ''
        const after = applyHunksToText(before, entry.hunks, targetPath)
        const parent = parentDir(targetPath)
        if (parent !== '/' && !ensuredDirs.has(parent)) {
          ensuredDirs.add(parent)
          if (!(await fsApi.stat(parent))) updates.push(vfsCommand(drive, 'mkdir', { path: parent, parents: true }))
        }
        const bytes = TEXT_ENCODER.encode(after)
        updates.push(vfsCommand(drive, 'writeFile', {
          path: targetPath,
          base64: bytesToBase64(bytes),
          ...(st ? { expectedVersion: st.version, onConflict: 'reject' } : {}),
        }))
        planned.push({ path: targetPath, action: st ? 'modified' : 'added', hunks: entry.hunks.length, bytes: bytes.byteLength })
      }
      const res = await writeDrive(target, { domain, operationId, updates })
      return { files: planned, ...res }
    },

    /** Zero-commit symbol outline (functions, classes, methods, types) for a source file on the drive. */
    async symbols(path) {
      const p = normalizeDrivePath(path)
      const text = await fsApi.read(p)
      if (text === null) throw sandboxError('SANDBOX_FILE_NOT_FOUND', `File not found: ${p}`)
      return { path: p, symbols: extractSymbols(text, p) }
    },

    /** Delete a file or directory (`recursive` for non-empty directories). */
    async rm(path, { recursive = false, operationId } = {}) {
      const p = normalizeDrivePath(path)
      if (p === '/') throw sandboxError('SANDBOX_INVALID_PATH', 'Cannot delete drive root /')
      const res = await writeDrive(target, {
        domain,
        operationId,
        updates: [vfsCommand(drive, 'delete', { path: p, recursive })],
      })
      return { path: p, ...res }
    },

    /** Move or rename a file or directory. */
    async mv(from, to, { operationId } = {}) {
      const src = normalizeDrivePath(from)
      const dst = normalizeDrivePath(to)
      const res = await writeDrive(target, {
        domain,
        operationId,
        updates: [vfsCommand(drive, 'move', { from: src, to: dst })],
      })
      return { from: src, to: dst, ...res }
    },

    /** List direct children of a directory. */
    async list(dir = '/') {
      const p = normalizeDrivePath(dir)
      const res = /** @type {ReaddirAnswer} */ (await target.query(drive, { query: 'readdir', arguments: { path: p } }))
      /** @typedef {(string | { name?: string, path?: string, kind?: string, size?: number })[]} Listing */
      /** @typedef {Listing | { entries?: Listing } | null | undefined} ReaddirAnswer */
      const entries = !Array.isArray(res) && Array.isArray(res?.entries) ? res.entries : Array.isArray(res) ? res : []
      return entries.map(e => (typeof e === 'string'
        ? { name: e, path: p === '/' ? `/${e}` : `${p}/${e}` }
        : { name: e.name ?? e.path?.split('/').pop(), path: e.path ?? (p === '/' ? `/${e.name}` : `${p}/${e.name}`), kind: e.kind ?? null, size: e.size ?? null }))
    },

    /** List all entries under `prefix` using a single `tree` query (zero Wasm cost). */
    async tree(prefix = '/') {
      const p = normalizeDrivePath(prefix)
      const all = await snapshotVfsEntries(target, drive)
      /** @type {SandboxEntry[]} */
      const out = []
      for (const [path, info] of all) {
        if (p === '/' || path === p || path.startsWith(p + '/')) out.push({ path, ...info })
      }
      return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    },

    /**
     * Fast regex code search over the drive using `rg` (ephemeral, zero log writes).
     * Returns `{ ok, matches: [{ path, line, text }], raw, exitCode }`.
     */
    async search(pattern, { path = '/mnt', glob = null, ignoreCase = false, maxResults = 200 } = {}) {
      // `-H`: a search of one file would leave its name out
      const argv = ['rg', '-n', '-H']
      if (ignoreCase) argv.push('-i')
      if (glob) argv.push('-g', String(glob))
      argv.push('--', String(pattern), toGuestPath(path))
      const run = await exec(argv, { ephemeral: 'always' })
      /** @type {{ path: string | null, line: number | null, text: string }[]} */
      const matches = []
      for (const line of run.stdout.split('\n')) {
        if (!line) continue
        const m = /^([^:]+):(\d+):(.*)$/u.exec(line)
        if (m) matches.push({ path: m[1], line: Number(m[2]), text: m[3] })
        else matches.push({ path: null, line: null, text: line })
        if (matches.length >= maxResults) break
      }
      return { ok: run.exitCode === 0 || run.exitCode === 1, exitCode: run.exitCode, matches, raw: run.stdout, stderr: run.stderr }
    },

    /**
     * Find files under `path` by extension or name substring using the drive index (zero Wasm cost).
     */
    async find({ path = '/', ext = null, name = null, kind = null, maxResults = 500 } = {}) {
      const entries = await fsApi.tree(path)
      const suffix = ext ? (ext.startsWith('.') ? ext : '.' + ext) : null
      /** @type {SandboxEntry[]} */
      const out = []
      for (const entry of entries) {
        if (kind && entry.kind !== kind) continue
        const base = entry.path.split('/').pop() ?? ''
        if (suffix && !base.endsWith(suffix)) continue
        if (name && !base.includes(name)) continue
        out.push(entry)
        if (out.length >= maxResults) break
      }
      return out
    },
  }

  /**
   * Single-call structured capability & environment introspection for coding agents.
   * Eliminates wasted exploration turns probing installed commands, runtimes and topics.
   */
  async function topicBound(/** @type {string} */ t) {
    const bindings = rootApp?.session?.authority?.latest?.()?.registers?.bindings ?? null
    if (bindings !== null) return bindings.has(t)
    const state = await queryOptionalTopic(target, t, null)
    return state !== null && state !== undefined
  }

  /** @returns {Promise<RepoMap>} */
  async function buildRepoMap({ maxFiles = 60 } = {}) {
    const entries = await fsApi.tree('/')
    const files = entries.filter(e => e.kind === 'file' && !e.path.startsWith('/.git/') && !e.path.includes('/.git/') && !e.path.includes('/node_modules/') && !e.path.startsWith('/shared/.'))
    /** @type {Record<string, number>} */
    const languages = {}
    /** @type {string[]} */
    const testFiles = []
    for (const f of files) {
      const base = f.path.split('/').pop() ?? ''
      const dot = base.lastIndexOf('.')
      const ext = dot > 0 ? base.slice(dot).toLowerCase() : ''
      if (EXT_TO_LANG[ext]) languages[EXT_TO_LANG[ext]] = (languages[EXT_TO_LANG[ext]] ?? 0) + 1
      if (/(?:^|\.)test\.[cm]?[jt]sx?$|_test\.[cm]?[jt]sx?$|^test_.*\.py$|_test\.py$/u.test(base)) {
        testFiles.push(f.path)
      }
    }
    /** @type {Record<string, string>} */
    let scripts = {}
    const pkgText = await fsApi.read('/package.json')
    if (pkgText) {
      try { const parsed = JSON.parse(pkgText); if (parsed?.scripts && typeof parsed.scripts === 'object') scripts = parsed.scripts } catch (error) { recordError(error, 'Parsing package.json') }
    }
    /** @type {string[]} */
    const makeTargets = []
    const makeText = await fsApi.read('/Makefile')
    if (makeText) {
      for (const line of makeText.split('\n')) {
        const m = /^([A-Za-z0-9_.-]+)\s*:/u.exec(line)
        if (m && !m[1].startsWith('.')) makeTargets.push(m[1])
      }
    }
    /** @type {{ hasRepo: boolean, branch: string | null }} */
    let gitInfo = { hasRepo: false, branch: null }
    const gitMetaText = await fsApi.read('/.git/chronolog.json')
    if (gitMetaText) {
      try {
        const gm = JSON.parse(gitMetaText)
        gitInfo = { hasRepo: true, branch: String(gm.headRef ?? 'refs/heads/main').replace(/^refs\/heads\//u, '') }
      } catch (error) { recordError(error, 'Parsing Git metadata'); gitInfo = { hasRepo: true, branch: null } }
    }
    return {
      fileCount: files.length,
      languages,
      scripts,
      makeTargets,
      testFiles: testFiles.slice(0, 30),
      topFiles: files.slice(0, maxFiles).map(f => ({ path: f.path, size: f.size ?? null })),
      git: gitInfo,
    }
  }

  if (timings) {
    const methods = /** @type {Record<string, Function>} */ (/** @type {unknown} */ (fsApi))
    for (const key of Object.keys(methods)) methods[key] = timed('fs.' + key, methods[key])
  }

  const inspect = timed('inspect', inspectSandbox)
  /** @returns {Promise<SandboxInfo>} */
  async function inspectSandbox({ repoMap = true, maxFiles = 60 } = {}) {
    /** @typedef {{ builtins?: string[], runtime?: string } | null | undefined} Described */
    /** @typedef {{ packages?: Record<string, { ref: CasRef, description?: string }>, envRevision?: number, policy?: object } | null | undefined} Environment */
    const [desc, envState, jobs, image] = /** @type {[Described, Environment, unknown, unknown]} */ (await Promise.all([
      target.query(topic, { query: 'describe' }),
      target.query(topic, { query: 'environment' }),
      target.query(topic, { query: 'jobs' }),
      target.query(topic, { query: 'image' }),
    ]))
    const installed = Object.entries(envState?.packages ?? {}).map(([pkgName, info]) => ({
      name: pkgName,
      ref: info.ref,
      description: info.description ?? null,
    })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const builtins = [...(desc?.builtins ?? [])].sort()
    cachedCommands = [...new Set([...builtins, ...installed.map(p => p.name)])].sort()
    const commandSet = new Set(cachedCommands)
    const [hasDb, hasSource, hasProcs, map] = await Promise.all([
      topicBound(dbTopic), topicBound(sourceTopic), topicBound(procTopic),
      repoMap ? buildRepoMap({ maxFiles }) : Promise.resolve(null),
    ])
    return {
      format: 'chronolog-sandbox-info/v1',
      osName: name,
      topic,
      domain,
      drive,
      forked: isFork,
      image,
      envRevision: envState?.envRevision ?? 0,
      policy: envState?.policy ?? {},
      topics: { vfs: true, db: hasDb, source: hasSource, procs: hasProcs },
      runtimes: {
        shell: desc?.runtime ?? 'chronolog-shell/cposix-v1',
        python: commandSet.has('python3') || commandSet.has('python'),
        javascript: commandSet.has('js') || commandSet.has('node'),
        c: commandSet.has('cc') || commandSet.has('clang') || commandSet.has('wcc'),
        rust: commandSet.has('rustc') || commandSet.has('cargo'),
        sqlite: commandSet.has('sqlite3') || hasDb,
        git: commandSet.has('git'),
      },
      builtins,
      packages: installed,
      jobs: Array.isArray(jobs) ? jobs : [],
      ...(map ? { repoMap: map } : {}),
    }
  }

  /** Run a CAS-native `git` command safely via argv (no shell escaping). */
  async function git(/** @type {string | string[]} */ args, /** @type {SandboxExecOptions} */ opts = {}) {
    const list = Array.isArray(args) ? args : String(args).trim().split(/\s+/u).filter(Boolean)
    const writes = opts.writes ?? (list[0] === 'push' ? [sourceTopic] : [])
    return exec(['git', ...list], { ...opts, writes })
  }

  /** Execute a read-only SQL query against the bound `db` topic, or stage a write when `write: true`. */
  async function sql(/** @type {string} */ statement, /** @type {unknown[]} */ params = [], /** @type {{ write?: boolean, operationId?: string }} */ { write = false, operationId } = {}) {
    if (!await topicBound(dbTopic)) throw sandboxError('SANDBOX_SQL_UNBOUND', `SQL topic ${dbTopic} is not bound`)
    if (!write) {
      return target.query(dbTopic, { query: 'sql', arguments: { sql: statement, params } })
    }
    const id = operationId ?? `sandbox.sql.${globalThis.crypto.randomUUID()}`
    return writeDrive(target, {
      domain,
      operationId: id,
      updates: [{ topic: dbTopic, command: 'exec', input: { command: 'exec', arguments: { sql: statement, params } } }],
    })
  }

  /**
   * Fork the entire computer (VFS, SQL, Git, `/pkg`, suspended processes) in O(1) CoW.
   * Pass `shared: true` to create a collaborative P2P sub-log branch others can join and review,
   * or `at: { factId }` to fork from an earlier historical moment.
   */
  /** @returns {Promise<ForkedSandbox>} */
  async function fork(/** @type {SandboxForkOptions} */ opts = {}) {
    // forkComputer checks that what it is given can branch
    const handle = await forkComputer(/** @type {Session} */ (target), {
      domain,
      osName: name,
      drive,
      procTopic,
      shared: opts.shared ?? false,
      follow: opts.follow ?? true,
      at: opts.at ?? null,
    })
    return /** @type {ForkedSandbox} */ (buildSandbox(handle.branch, {
      rootApp,
      name,
      domain,
      drive,
      dbTopic,
      sourceTopic,
      procTopic,
      cwd: opts.cwd ?? cwd,
      accountName: opts.accountName ?? accountName,
      isFork: true,
      forkHandle: handle,
      recentErrors, timings,
    }))
  }

  /**
   * Speculative execution helper: forks the computer in O(1), runs `fn(forkSandbox)`, computes
   * the exact VFS + process diff, and returns `{ result, diff, publish, discard }`.
   * Automatically discards the fork if `fn` throws so no speculative branch leaks.
   */
  /**
   * @template T
   * @param {(fork: ForkedSandbox) => T | Promise<T>} fn
   * @param {SandboxForkOptions} [opts]
   * @returns {Promise<Speculation<T>>}
   */
  async function trySpeculative(fn, opts = {}) {
    const child = await fork(opts)
    try {
      const result = await fn(child)
      const diff = await child.diff()
      return {
        result,
        diff,
        fork: child,
        publish: (/** @type {PublishForkOptions} */ publishOpts) => child.publish(publishOpts),
        discard: () => child.discard(),
      }
    } catch (error) {
      await child.discard().catch(error => recordError(error, 'Discarding speculative sandbox'))
      throw error
    }
  }

  /**
   * Run `fn(forkSandbox)` in an O(1) fork and package its changes as a reviewable proposal
   * with a structured diff and unified patch text. Call `saveProposal()` to write the reviewable
   * JSON artifact to `/shared/proposals/`, `publish()` to merge atomically, or `discard()`.
   */
  /**
   * @template T
   * @param {(fork: ForkedSandbox) => T | Promise<T>} fn
   * @param {ProposeOptions} [options]
   * @returns {Promise<Proposal<T>>}
   */
  async function propose(fn, { title = 'Agent proposal', author = null, ...forkOpts } = {}) {
    const spec = await trySpeculative(fn, forkOpts)
    /** @type {string[]} */
    const patches = []
    const vfsDiff = /** @type {{ added?: unknown, modified?: unknown, deleted?: unknown }} */ (spec.diff?.vfs ?? {})
    const entries = [
      ...(Array.isArray(vfsDiff.added) ? vfsDiff.added.map(path => ({ path, change: 'added' })) : []),
      ...(Array.isArray(vfsDiff.modified) ? vfsDiff.modified.map(path => ({ path, change: 'modified' })) : []),
      ...(Array.isArray(vfsDiff.deleted) ? vfsDiff.deleted.map(path => ({ path, change: 'deleted' })) : []),
    ]
    for (const { path, change } of entries) {
      const before = change === 'added' ? null : await fsApi.read(path)
      const after = change === 'deleted' ? null : await spec.fork.fs.read(path)
      if (before === null && after === null) continue
      if ((before === null || before.length <= 128 * 1024) && (after === null || after.length <= 128 * 1024)) {
        patches.push(makeSimpleUnifiedDiff(path, before, after))
      }
    }
    const patch = patches.join('')
    const id = globalThis.crypto.randomUUID().slice(0, 12)
    return {
      id,
      title,
      author,
      result: spec.result,
      diff: spec.diff,
      patch,
      fork: spec.fork,
      publish: (/** @type {PublishForkOptions} */ publishOpts) => spec.publish(publishOpts),
      discard: () => spec.discard(),
      async saveProposal(path = `/shared/proposals/proposal-${id}.json`, /** @type {{ operationId?: string }} */ { operationId } = {}) {
        const record = {
          format: 'chronolog-proposal/v1',
          id,
          title,
          ...(author ? { author } : {}),
          createdAt: Date.now(),
          diff: spec.diff,
          patch,
        }
        return fsApi.write(path, JSON.stringify(record, null, 2) + '\n', { operationId })
      },
    }
  }

  /**
   * Auto-detect project verifiers (npm test, node --test, pytest, make test) or run caller-provided
   * `checks`, returning structured pass/fail status, failed test names, and file:line diagnostics.
   */
  async function verify(/** @type {{ cwd?: string, checks?: SandboxCheck[] | null }} */ { cwd: dir = cwd, checks = null } = {}) {
    /** @type {SandboxCheck[] | null} */
    let plan = Array.isArray(checks) && checks.length > 0 ? checks : null
    if (!plan) {
      plan = []
      const map = await buildRepoMap()
      if (map.scripts?.test) plan.push({ name: 'npm-test', cmd: 'npm test' })
      else if (map.testFiles.some(f => /\.[cm]?js$/u.test(f))) plan.push({ name: 'node-test', cmd: 'node --test' })
      if (map.testFiles.some(f => f.endsWith('.py'))) plan.push({ name: 'pytest', cmd: 'pytest' })
      if (map.makeTargets.includes('test')) plan.push({ name: 'make-test', cmd: 'make test' })
    }
    /** @type {CheckResult[]} */
    const results = []
    for (const item of plan) {
      const cmd = typeof item === 'string' ? item : item.cmd
      const label = typeof item === 'string' ? item : (item.name ?? item.cmd)
      const r = await exec(cmd, { cwd: dir, ephemeral: 'always' })
      const parsed = parseDiagnostics(`${r.stdout}\n${r.stderr}`)
      results.push({
        name: label,
        cmd,
        ok: r.ok,
        exitCode: r.exitCode,
        durationMs: r.telemetry.durationMs,
        failedTests: parsed.failedTests,
        diagnostics: parsed.diagnostics,
        stdout: r.stdout,
        stderr: r.stderr,
        recovery: r.recovery,
      })
    }
    return { ok: results.length > 0 && results.every(r => r.ok), checks: results }
  }

  // Named O(1) VFS checkpoints & atomic rollback (never pollutes Git history)
  /** @type {Map<string, { label: string, createdAt: number, files: Map<string, { bytes: Uint8Array, size: number, version: number | undefined }> }>} */
  const savedCheckpoints = new Map()
  async function checkpoint(label = `cp-${savedCheckpoints.size + 1}`) {
    if (typeof label !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/u.test(label)) {
      throw sandboxError('SANDBOX_CHECKPOINT_INVALID', `Invalid checkpoint label: ${String(label)}`)
    }
    const entries = await snapshotVfsEntries(target, drive)
    const files = new Map()
    for (const [p, info] of entries) {
      if (info.kind !== 'file' || p.startsWith('/shared/.')) continue
      const bytes = await fsApi.readBytes(p)
      if (bytes !== null) files.set(p, { bytes, size: bytes.byteLength, version: /** @type {{ version?: number }} */ (info).version })
    }
    const record = { label, createdAt: Date.now(), files }
    savedCheckpoints.set(label, record)
    return { label, files: files.size, createdAt: record.createdAt }
  }

  function checkpoints() {
    return [...savedCheckpoints.values()].map(c => ({ label: c.label, files: c.files.size, createdAt: c.createdAt }))
  }

  async function diffSince(/** @type {string} */ label) {
    const cp = savedCheckpoints.get(label)
    if (!cp) throw sandboxError('SANDBOX_CHECKPOINT_NOT_FOUND', `Unknown checkpoint: ${String(label)}`)
    const entries = await snapshotVfsEntries(target, drive)
    /** @type {Map<string, SandboxStat>} */
    const liveFiles = new Map()
    for (const [p, info] of entries) {
      if (info.kind === 'file' && !p.startsWith('/shared/.')) liveFiles.set(p, info)
    }
    /** @type {string[]} */
    const added = []
    /** @type {string[]} */
    const modified = []
    /** @type {string[]} */
    const deleted = []
    for (const [p, info] of liveFiles) {
      const prev = cp.files.get(p)
      if (!prev) { added.push(p); continue }
      if (prev.version !== info.version || prev.size !== info.size) {
        const nowBytes = await fsApi.readBytes(p)
        if (!nowBytes || nowBytes.byteLength !== prev.bytes.byteLength || nowBytes.some((b, i) => b !== prev.bytes[i])) {
          modified.push(p)
        }
      }
    }
    for (const p of cp.files.keys()) if (!liveFiles.has(p)) deleted.push(p)
    return { label, added: added.sort(), modified: modified.sort(), deleted: deleted.sort() }
  }

  async function rewind(/** @type {string} */ label, /** @type {{ operationId?: string }} */ { operationId } = {}) {
    const cp = savedCheckpoints.get(label)
    if (!cp) throw sandboxError('SANDBOX_CHECKPOINT_NOT_FOUND', `Unknown checkpoint: ${String(label)}`)
    const delta = await diffSince(label)
    /** @type {LogTopicUpdate[]} */
    const updates = []
    const ensuredDirs = new Set()
    for (const p of [...delta.modified, ...delta.deleted]) {
      const prev = /** @type {{ bytes: Uint8Array }} */ (cp.files.get(p)) // diffSince names only checkpoint files here
      const parent = parentDir(p)
      if (parent !== '/' && !ensuredDirs.has(parent)) {
        ensuredDirs.add(parent)
        if (!(await fsApi.stat(parent))) updates.push(vfsCommand(drive, 'mkdir', { path: parent, parents: true }))
      }
      updates.push(vfsCommand(drive, 'writeFile', { path: p, base64: bytesToBase64(prev.bytes) }))
    }
    for (const p of delta.added) {
      updates.push(vfsCommand(drive, 'delete', { path: p, recursive: false }))
    }
    if (updates.length === 0) return { label, restored: [], deleted: [], operationId: null }
    const res = await writeDrive(target, { domain, operationId, updates })
    return { label, restored: [...delta.modified, ...delta.deleted].sort(), deleted: delta.added, ...res }
  }

  /**
   * Parallel hypothesis racing: evaluate multiple candidate patches/commands/functions concurrently
   * in isolated O(1) forks, compare diffs + outcomes, and optionally publish the first passing winner.
   */
  async function tryAll(/** @type {Candidate[]} */ candidates, { publishWinner = false } = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw sandboxError('SANDBOX_INVALID_CANDIDATES', 'tryAll requires a non-empty candidates array')
    }
    const runs = await Promise.all(candidates.map(async (cand, idx) => {
      const cname = cand.name ?? `candidate-${idx + 1}`
      const child = await fork()
      try {
        let result
        if (typeof cand.fn === 'function') {
          result = await cand.fn(child)
        } else {
          if (typeof cand.patch === 'string' && cand.patch.trim()) await child.fs.applyPatch(cand.patch)
          result = typeof cand.cmd === 'string' && cand.cmd.trim()
            ? await child.exec(cand.cmd)
            : { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        const diff = await child.diff()
        const answer = /** @type {{ ok?: unknown, exitCode?: unknown } | null | undefined} */ (result)
        const ok = typeof answer?.ok === 'boolean' ? answer.ok : answer?.exitCode === 0
        return { name: cname, ok, result, diff, child, error: null }
      } catch (err) {
        await child.discard().catch(error => recordError(error, 'Discarding speculative sandbox'))
        return { name: cname, ok: false, result: null, diff: null, child: null, error: /** @type {Error | null} */ (err)?.message ?? String(err) }
      }
    }))
    const winner = runs.find(r => r.ok && r.child) ?? null
    let published = false
    try {
      if (publishWinner && winner) {
        await /** @type {ForkedSandbox} */ (winner.child).publish() // a winner has its fork
        published = true
      }
    } finally {
      await Promise.all(runs.map(r => (r.child && !(published && r === winner)) ? r.child.discard().catch(error => recordError(error, 'Discarding speculative sandbox')) : null))
    }
    return {
      ok: winner !== null,
      winner: winner ? winner.name : null,
      published,
      results: runs.map(({ name: n, ok, result, diff, error }) => ({ name: n, ok, result, diff, error })),
    }
  }

  /**
   * Stateful shell session that persists `cwd` and exported `env` deterministically across turns.
   */
  function shell(/** @type {{ cwd?: string, env?: Record<string, string> }} */ { cwd: initialCwd = cwd, env: initialEnv = {} } = {}) {
    let curCwd = initialCwd
    /** @type {Record<string, string>} */
    let curEnv = { ...initialEnv }
    return {
      get cwd() { return curCwd },
      get env() { return { ...curEnv } },
      reset() { curCwd = initialCwd; curEnv = { ...initialEnv } },
      async exec(/** @type {string} */ cmd, /** @type {SandboxExecOptions} */ opts = {}) {
        const marker = `__CL_ST_${globalThis.crypto.randomUUID().replace(/-/gu, '')}__`
        const wrapped = `${String(cmd)}\n__cl_rc=$?\nprintf '\\n${marker}\\n%s\\n' "$PWD"\nenv\nexit $__cl_rc`
        const r = await exec(wrapped, { ...opts, cwd: opts.cwd ?? curCwd, env: { ...curEnv, ...(opts.env ?? {}) } })
        // Output that is not text has the marker among its bytes: one character stands for each here
        const ref = r.binary?.stdout?.ref.slice('cas:sha256-'.length)
        const bytes = ref === undefined ? null : await stored.content?.get(ref)
        const printed = bytes ? ONE_PER_BYTE.decode(bytes) : r.stdout
        const idx = printed.lastIndexOf(`\n${marker}\n`)
        let cleanStdout = r.stdout
        if (idx >= 0) {
          cleanStdout = bytes ? binaryOutputNote(idx) : printed.slice(0, idx)
          const rest = idx + marker.length + 2
          const tail = (bytes ? TEXT_DECODER.decode(bytes.subarray(rest)) : printed.slice(rest)).split('\n')
          if (tail[0] && tail[0].startsWith('/')) curCwd = tail[0].trim()
          /** @type {Record<string, string>} */
          const nextEnv = {}
          for (const line of tail.slice(1)) {
            const eq = line.indexOf('=')
            if (eq > 0) {
              const k = line.slice(0, eq)
              if (!['PWD', 'OLDPWD', 'SHLVL', '_', 'CHRONOLOG_PACKAGES'].includes(k)) nextEnv[k] = line.slice(eq + 1)
            }
          }
          curEnv = nextEnv
        }
        return { ...r, stdout: cleanStdout, cwd: curCwd }
      },
    }
  }

  /**
   * Multi-agent advisory edit leases persisted on the shared drive under `/shared/.leases/`.
   * Surfaces overlapping active claims so parallel agents do not silently clobber each other.
   */
  /** @type {SandboxLeases} */
  const leases = {
    async list({ includeExpired = false, now = Date.now() } = {}) {
      const entries = await fsApi.tree('/shared/.leases')
      const out = []
      for (const e of entries) {
        if (e.kind !== 'file' || !e.path.endsWith('.json')) continue
        const raw = await fsApi.read(e.path)
        if (raw === null) continue
        try {
          const rec = JSON.parse(raw)
          if (includeExpired || (rec.expiresAt ?? 0) > now) out.push(rec)
        } catch (cause) {
          throw sandboxError('SANDBOX_INVALID_LEASE', 'Cannot parse lease ' + e.path, { cause })
        }
      }
      return out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    },
    async checkConflicts(paths, { agent = null, now = Date.now() } = {}) {
      const want = new Set((Array.isArray(paths) ? paths : [paths]).map(normalizeDrivePath))
      const active = await leases.list({ includeExpired: false, now })
      const conflicts = []
      for (const l of active) {
        if (agent && l.agent === agent) continue
        const overlap = (l.paths ?? []).filter(p => want.has(p))
        if (overlap.length > 0) conflicts.push({ leaseId: l.id, agent: l.agent, intent: l.intent ?? null, paths: overlap, expiresAt: l.expiresAt })
      }
      return conflicts
    },
    async claim(paths, { agent = 'agent', ttlMs = 300_000, intent = null, force = false, operationId } = {}) {
      const norm = [...new Set((Array.isArray(paths) ? paths : [paths]).map(normalizeDrivePath))].sort()
      if (norm.length === 0) throw sandboxError('SANDBOX_INVALID_PATH', 'At least one path is required to claim a lease')
      const now = Date.now()
      const conflicts = await leases.checkConflicts(norm, { agent, now })
      if (conflicts.length > 0 && !force) {
        throw sandboxError('SANDBOX_LEASE_CONFLICT', `Path lease conflict with ${conflicts[0].agent} on ${conflicts[0].paths.join(', ')}`, { conflicts })
      }
      const id = globalThis.crypto.randomUUID().slice(0, 12)
      const record = { format: /** @type {const} */ ('chronolog-lease/v1'), id, agent, paths: norm, intent, createdAt: now, expiresAt: now + ttlMs }
      await fsApi.write(`/shared/.leases/${id}.json`, JSON.stringify(record, null, 2) + '\n', { operationId })
      return record
    },
    async release(leaseId, { operationId } = {}) {
      const p = `/shared/.leases/${String(leaseId).replace(/[^A-Za-z0-9_-]/gu, '')}.json`
      if (!(await fsApi.exists(p))) return { released: false, id: leaseId }
      await fsApi.rm(p, { operationId })
      return { released: true, id: leaseId }
    },
  }

  /**
   * Verifiable PR / review bundle: runs `fn` in an O(1) fork, optionally runs `verifyCmd` inside
   * the same fork, and packages diff + unified patch + verification receipt + previewUrl into
   * one `chronolog-pr-bundle/v1` record.
   */
  /**
   * @template T
   * @param {(fork: ForkedSandbox) => T | Promise<T>} fn
   * @param {ProposeOptions & { verifyCmd?: string | null, previewUrl?: string | null }} [options]
   * @returns {Promise<ProposalBundle<T>>}
   */
  async function proposeBundle(fn, { title = 'Agent PR bundle', author = null, verifyCmd = null, previewUrl = null, ...forkOpts } = {}) {
    /** @type {VerifiedRun | null} */
    let verified = null
    const prop = await propose(async f => {
      const res = await fn(f)
      if (typeof verifyCmd === 'string' && verifyCmd.trim()) {
        const vr = await f.exec(verifyCmd)
        const parsed = parseDiagnostics(`${vr.stdout}\n${vr.stderr}`)
        verified = { cmd: verifyCmd, ok: vr.ok, exitCode: vr.exitCode, operationId: vr.operationId, durationMs: vr.telemetry.durationMs, failedTests: parsed.failedTests, diagnostics: parsed.diagnostics }
      }
      return res
    }, { title, author, ...forkOpts })
    return {
      ...prop,
      verified,
      previewUrl,
      async saveBundle(path = `/shared/proposals/bundle-${prop.id}.json`, /** @type {{ operationId?: string }} */ { operationId } = {}) {
        const record = {
          format: 'chronolog-pr-bundle/v1',
          id: prop.id,
          title: prop.title,
          ...(author ? { author } : {}),
          createdAt: Date.now(),
          verified,
          previewUrl,
          diff: prop.diff,
          patch: prop.patch,
        }
        return fsApi.write(path, JSON.stringify(record, null, 2) + '\n', { operationId })
      },
    }
  }

  /**
   * Generate structured tool definitions (`{ name, description, inputSchema, execute }`) ready for
   * MCP servers or LLM function-calling agent harnesses (OpenAI / Anthropic / Gemini tool schemas).
   */
  function agentTools() {
    /** @type {AgentTool[]} */
    const tools = [
      {
        name: 'sandbox_operation',
        description: 'Inspect a live session write by its original operation ID before retrying. Null means this device has no record yet.',
        inputSchema: { type: 'object', properties: { operationId: { type: 'string', minLength: 1 } }, required: ['operationId'], additionalProperties: false },
        execute: (/** @type {{ operationId: string }} */ { operationId }) => operation(operationId),
      },
      {
        name: 'sandbox_diagnostics',
        description: 'Read session sync, publication and prefetch errors and recent local sandbox warnings without querying the drive. stopped lists the commands the shared page stands still at: what, who, when, and who may take them back.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: diagnostics,
      },
      {
        name: 'sandbox_take_back_command',
        description: 'Take back the one command the shared page stands still at (factId from sandbox_diagnostics stopped), so the page goes on. The command is dropped for everyone and this cannot be undone: ask the person you work for first, then pass confirmed: true. Needs the right to moderate the page.',
        inputSchema: {
          type: 'object',
          properties: {
            factId: { type: 'string', minLength: 1 },
            confirmed: { type: 'boolean', description: 'The person agreed to drop this command for everyone' },
          },
          required: ['factId'],
          additionalProperties: false,
        },
        execute: async (/** @type {{ factId: string, confirmed?: boolean }} */ { factId, confirmed }) => {
          const { stopped, ...taken } = await takeBack(factId, { confirmed })
          return { ...taken, stopped: stopped.map(stopSummary) }
        },
      },
      {
        name: 'sandbox_inspect',
        description: 'Inspect available shell builtins, installed /pkg/* tools, runtimes (Python/JS/C/Git/SQL), jobs, and bound topics.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => inspect(),
      },
      {
        name: 'sandbox_exec',
        description: 'Execute a deterministic shell command inside the shared Chronolog OS Wasm sandbox. Read-only commands stay ephemeral; writes commit atomically.',
        inputSchema: {
          type: 'object',
          properties: {
            cmd: { type: 'string', description: 'Shell command line to run' },
            cwd: { type: 'string', description: 'Working directory (default /mnt)' },
            stdin: { type: 'string', description: 'Optional UTF-8 stdin' },
            operationId: { type: 'string', description: 'Stable idempotency ID for retries' },
          },
          required: ['cmd'],
          additionalProperties: false,
        },
        execute: (/** @type {{ cmd: string, cwd?: string, stdin?: string, operationId?: string }} */ { cmd, cwd: dir, stdin, operationId }) => exec(cmd, { maxOutputLines: 120, ...(dir ? { cwd: dir } : {}), ...(stdin !== undefined ? { stdin } : {}), ...(operationId ? { operationId } : {}) }),
      },
      {
        name: 'sandbox_read_file',
        description: 'Read a UTF-8 file from the shared sandbox drive (/mnt/... or /...).',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
        execute: async (/** @type {{ path: string }} */ { path }) => ({ path: normalizeDrivePath(path), content: await fsApi.read(path) }),
      },
      {
        name: 'sandbox_write_file',
        description: 'Write a UTF-8 file to the shared sandbox drive, creating parent directories automatically.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
            operationId: { type: 'string' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
        execute: (/** @type {{ path: string, content: string, operationId?: string }} */ { path, content, operationId }) => fsApi.write(path, content, { ...(operationId ? { operationId } : {}) }),
      },
      {
        name: 'sandbox_edit_file',
        description: 'Exact search-and-replace edit on a drive file with optimistic concurrency version checking.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            oldText: { type: 'string' },
            newText: { type: 'string' },
            replaceAll: { type: 'boolean' },
            operationId: { type: 'string' },
          },
          required: ['path', 'oldText', 'newText'],
          additionalProperties: false,
        },
        execute: (/** @type {{ path: string, oldText: string, newText: string, replaceAll?: boolean, operationId?: string }} */ { path, oldText, newText, replaceAll, operationId }) => fsApi.edit(path, { oldText, newText, replaceAll, ...(operationId ? { operationId } : {}) }),
      },
      {
        name: 'sandbox_list_files',
        description: 'List files and directories under a prefix on the shared drive.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Directory prefix (default /)' },
            ext: { type: 'string', description: 'Optional file extension filter (e.g. .py or js)' },
          },
          additionalProperties: false,
        },
        execute: (/** @type {{ path?: string, ext?: string | null }} */ { path = '/', ext = null } = {}) => fsApi.find({ path, ext }),
      },
      {
        name: 'sandbox_search_code',
        description: 'Regex code search across the shared sandbox drive using ripgrep (read-only, zero log writes).',
        inputSchema: {
          type: 'object',
          properties: {
            pattern: { type: 'string' },
            path: { type: 'string' },
            glob: { type: 'string' },
            ignoreCase: { type: 'boolean' },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
        execute: (/** @type {{ pattern: string, path?: string, glob?: string, ignoreCase?: boolean }} */ { pattern, path, glob, ignoreCase }) => fsApi.search(pattern, { ...(path ? { path } : {}), ...(glob ? { glob } : {}), ignoreCase: ignoreCase === true }),
      },
      {
        name: 'sandbox_apply_patch',
        description: 'Atomically apply a unified diff patch across one or more files on the shared drive with optimistic version checks.',
        inputSchema: {
          type: 'object',
          properties: {
            patch: { type: 'string', description: 'Standard unified diff text (--- / +++ / @@ hunks)' },
            operationId: { type: 'string' },
          },
          required: ['patch'],
          additionalProperties: false,
        },
        execute: (/** @type {{ patch: string, operationId?: string }} */ { patch, operationId }) => fsApi.applyPatch(patch, { ...(operationId ? { operationId } : {}) }),
      },
      {
        name: 'sandbox_symbols',
        description: 'Extract top-level symbol declarations (functions, classes, methods, types) and line numbers from a file without log writes.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
        execute: (/** @type {{ path: string }} */ { path }) => fsApi.symbols(path),
      },
      {
        name: 'sandbox_propose',
        description: 'Run a shell command or patch speculatively inside an O(1) fork, inspect the resulting diff + unified patch, and save a reviewable proposal under /shared/proposals/ without modifying live files.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            cmd: { type: 'string', description: 'Optional shell command to run inside the fork' },
            patch: { type: 'string', description: 'Optional unified diff to apply inside the fork before running cmd' },
            savePath: { type: 'string', description: 'Optional path under /shared/proposals/ to save the proposal JSON' },
          },
          required: ['title'],
          additionalProperties: false,
        },
        execute: async (/** @type {{ title: string, cmd?: string, patch?: string, savePath?: string }} */ { title, cmd, patch, savePath }) => {
          const prop = await propose(async f => {
            if (typeof patch === 'string' && patch.trim()) await f.fs.applyPatch(patch)
            return typeof cmd === 'string' && cmd.trim() ? f.exec(cmd) : { ok: true, exitCode: 0, stdout: '', stderr: '' }
          }, { title })
          try {
            const saved = await prop.saveProposal(savePath)
            return { id: prop.id, title: prop.title, savedPath: saved.path, result: prop.result, diff: prop.diff, patch: prop.patch }
          } finally {
            await prop.discard()
          }
        },
      },
      {
        name: 'sandbox_fork_and_test',
        description: 'Run a shell command speculatively inside an O(1) full-computer fork, inspect the resulting drive diff, and discard or publish atomically.',
        inputSchema: {
          type: 'object',
          properties: {
            cmd: { type: 'string' },
            publishOnPass: { type: 'boolean', description: 'Atomically publish the fork back to the shared room iff exitCode === 0' },
          },
          required: ['cmd'],
          additionalProperties: false,
        },
        execute: async (/** @type {{ cmd: string, publishOnPass?: boolean }} */ { cmd, publishOnPass = false }) => {
          const spec = await trySpeculative(f => f.exec(cmd))
          let published = false
          if (publishOnPass && spec.result.ok) {
            await spec.publish()
            published = true
          } else {
            await spec.discard()
          }
          return { result: spec.result, diff: spec.diff, published }
        },
      },
      {
        name: 'sandbox_verify',
        description: 'Auto-detect and run project tests/checks (npm test, node --test, pytest, make test), returning structured pass/fail status and parsed file:line diagnostics.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            checks: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, cmd: { type: 'string' } }, required: ['cmd'] } },
          },
          additionalProperties: false,
        },
        execute: (/** @type {{ cwd?: string, checks?: SandboxCheck[] }} */ { cwd: dir, checks } = {}) => verify({ ...(dir ? { cwd: dir } : {}), ...(checks ? { checks } : {}) }),
      },
      {
        name: 'sandbox_checkpoint',
        description: 'Create a named O(1) VFS checkpoint before a refactor (zero Git history pollution).',
        inputSchema: { type: 'object', properties: { label: { type: 'string' } }, additionalProperties: false },
        execute: (/** @type {{ label?: string }} */ { label } = {}) => checkpoint(label),
      },
      {
        name: 'sandbox_rewind',
        description: 'Atomically rewind the drive to a previously saved named checkpoint.',
        inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false },
        execute: (/** @type {{ label: string }} */ { label }) => rewind(label),
      },
      {
        name: 'sandbox_try_all',
        description: 'Race multiple candidate patches/commands concurrently in isolated O(1) forks and optionally publish the winning candidate.',
        inputSchema: {
          type: 'object',
          properties: {
            candidates: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, patch: { type: 'string' }, cmd: { type: 'string' } } } },
            publishWinner: { type: 'boolean' },
          },
          required: ['candidates'],
          additionalProperties: false,
        },
        execute: (/** @type {{ candidates: Candidate[], publishWinner?: boolean }} */ { candidates, publishWinner = false }) => tryAll(candidates, { publishWinner }),
      },
      {
        name: 'sandbox_lease_claim',
        description: 'Claim an advisory multi-agent edit lease on one or more paths under /shared/.leases/ (rejects overlapping active claims by other agents).',
        inputSchema: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' } },
            agent: { type: 'string' },
            intent: { type: 'string' },
            ttlMs: { type: 'number' },
          },
          required: ['paths'],
          additionalProperties: false,
        },
        execute: (/** @type {{ paths: string[], agent?: string, intent?: string, ttlMs?: number }} */ { paths, agent, intent, ttlMs }) => leases.claim(paths, { agent, intent, ttlMs }),
      },
      {
        name: 'sandbox_lease_release',
        description: 'Release an advisory edit lease by ID.',
        inputSchema: { type: 'object', properties: { leaseId: { type: 'string' } }, required: ['leaseId'], additionalProperties: false },
        execute: (/** @type {{ leaseId: string }} */ { leaseId }) => leases.release(leaseId),
      },
      {
        name: 'sandbox_lease_list',
        description: 'List active multi-agent advisory edit leases in this shared sandbox.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => leases.list(),
      },
    ]
    return tools.map(tool => tool.name === 'sandbox_diagnostics' ? tool : {
      ...tool,
      async execute(/** @type {unknown} */ input) {
        try { return await tool.execute(input) }
        catch (error) {
          recordError(error, tool.name)
          throw error
        }
      },
    })
  }

  /**
   * Open or attach to a shared collaborative Python notebook kernel on the `procs` topic.
   *
   * Peer A can start a stateful computation (`const k1 = sbA.kernel(); await k1.run('x = 41')`)
   * and Peer B can attach to the same live kernel (`const k2 = sbB.kernel({ pid: k1.pid })`)
   * to continue from Peer A's exact checkpoint, fork O(1) branches, cooperatively step a
   * long-running multi-quantum cell (`maxQuanta > 1` + `continueRun()`), or inspect outputs
   * lazily without executing (`outputs()`).
   */
  /** @returns {SandboxKernel} */
  function kernel(/** @type {SandboxKernelOptions} */ {
    pid: initialPid = null,
    named: initialNamed = null,
    window: win = 'sandbox',
    descriptorRef = null,
    procsTopic = 'procs',
    cellFuel,
    env,
    permissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    simulate = null,
    transport: customTransport = null,
    attest = true,
    maxQuanta: defaultMaxQuanta = 1,
    templatePid = null,
    useTemplate = 'auto',
    autoSeedTemplate = false,
  } = {}) {
    const base = customTransport ?? procTreeKernelTransport(target, { topic: procsTopic, domain, attest, simulate })
    const transport = timings ? {
      get: timed('kernel.read', base.get.bind(base)),
      apply: timed('kernel.apply', /** @type {KernelTransport['apply']} */ ((...args) => base.apply(...args))),
      ...(base.settled && { settled: timed('kernel.settled', base.settled.bind(base)) }),
    } : base
    /** @type {KernelName | null} */
    let current = initialNamed ?? null
    /** @type {string | null} */
    let attachedPid = initialNamed?.pid ?? initialPid ?? null
    let cellCounter = 0

    async function resolveDescriptorRef() {
      if (typeof descriptorRef === 'string' && descriptorRef.startsWith('cas:sha256-')) return descriptorRef
      const jobs = await jobDescriptors()
      const ref = jobs.python3?.descriptor ?? jobs.python?.descriptor ?? jobs.cpython?.descriptor ?? null
      if (typeof ref === 'string' && ref.startsWith('cas:sha256-')) return ref
      throw sandboxError('SANDBOX_NO_KERNEL_PROGRAM', 'No CPython kernel descriptorRef available on this OS or procs topic.')
    }

    async function makeSession(sessionWindow = win, requireDescriptor = true) {
      const ref = requireDescriptor ? await resolveDescriptorRef() : descriptorRef
      return createKernelSession({
        transport,
        window: sessionWindow,
        descriptorRef: ref,
        topic: procsTopic,
        ...(cellFuel !== undefined ? { cellFuel } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(templatePid !== null ? { templatePid } : {}),
        ...(useTemplate !== undefined ? { useTemplate } : {}),
        ...(autoSeedTemplate ? { autoSeedTemplate: true } : {}),
        permissions,
      })
    }

    async function resolveNamed(/** @type {KernelName | null} */ explicitNamed = null) {
      if (explicitNamed) return explicitNamed
      if (current) {
        const live = await transport.get(current.pid)
        if (live && live.status !== 'exited' && live.status !== 'killed') {
          return { ...current, ...kernelBasis(live, current.pid) }
        }
        return current
      }
      if (attachedPid) {
        const live = await transport.get(attachedPid)
        if (live && live.status !== 'exited' && live.status !== 'killed') {
          return /** @type {KernelName} */ ({ ...kernelBasis(live, attachedPid), window: win })
        }
      }
      return null
    }

    return {
      get pid() { return current?.pid ?? attachedPid },
      get named() { return current },
      async state({ deviceKey = rootApp?.publicKeyHex ? principalOf(rootApp.publicKeyHex) : null } = {}) {
        const pid = current?.pid ?? attachedPid
        if (!pid) return null
        const proc = await transport.get(pid)
        if (!proc) return null
        return {
          ...kernelLiveStatus(proc, { deviceKey, pid }),
          window: current?.window ?? win,
          status: proc.status ?? null,
          waitReason: proc.waitReason ?? null,
        }
      },
      async outputs() {
        const pid = current?.pid ?? attachedPid
        if (!pid) return { cells: {}, runs: [] }
        const proc = await transport.get(pid)
        return kernelOutputs(proc)
      },
      async run(source, { cell = `c${++cellCounter}`, intent = 'run', named = null, requestId, signal = null, onProgress = null, maxQuanta = defaultMaxQuanta, yieldAfterFirst = false } = {}) {
        const basis = await resolveNamed(named)
        const needsDescriptor = !basis?.pid
        const session = await makeSession(basis?.window ?? win, needsDescriptor)
        const result = await session.execute({
          named: basis, cell, source, intent,
          ...(requestId ? { requestId } : {}),
          signal, onProgress, maxQuanta, yieldAfterFirst,
        })
        current = result.kernel
        attachedPid = result.kernel.pid
        return result
      },
      async stepOnce({ signal = null } = {}) {
        const pid = current?.pid ?? attachedPid
        if (!pid) throw sandboxError('SANDBOX_NO_KERNEL_PROGRAM', 'No kernel process attached to step.')
        const session = await makeSession(win, false)
        const res = await session.stepOnce(pid, { signal })
        if (res.basis) current = { ...(current ?? {}), ...res.basis, window: current?.window ?? win }
        return res
      },
      async continueRun(requestId, { cell = '', maxQuanta = 16, signal = null, onProgress = null } = {}) {
        const pid = current?.pid ?? attachedPid
        if (!pid) throw sandboxError('SANDBOX_NO_KERNEL_PROGRAM', 'No kernel process attached to continue.')
        const session = await makeSession(win, false)
        const res = await session.continueRun({ pid, requestId, cell, maxQuanta, signal, onProgress })
        current = /** @type {KernelName} */ ({ ...(current ?? {}), ...res.kernel, window: current?.window ?? win })
        return res
      },
      async fork({ window: forkWindow = `${win}-fork-${globalThis.crypto.randomUUID().slice(0, 6)}`, fromStep = null, fromCheckpointRoot = null } = {}) {
        const basis = await resolveNamed()
        if (!basis?.pid) throw sandboxError('SANDBOX_NO_KERNEL_PROGRAM', 'No live kernel process to fork.')
        const from = {
          ...basis,
          ...(Number.isSafeInteger(fromStep) ? { step: fromStep } : {}),
          ...(typeof fromCheckpointRoot === 'string' ? { checkpointRoot: fromCheckpointRoot } : {}),
        }
        const session = await makeSession(forkWindow, false)
        const forked = await session.fork(from)
        return kernel({
          named: forked,
          window: forkWindow,
          descriptorRef,
          procsTopic,
          cellFuel,
          env,
          permissions,
          simulate,
          transport,
          attest,
          maxQuanta: defaultMaxQuanta,
        })
      },
      async end() {
        const pid = current?.pid ?? attachedPid
        if (!pid) return false
        const session = await makeSession(win, false)
        return session.end(pid)
      },
      async warmTemplate(pid = templatePid ?? undefined) {
        const session = await makeSession(win, true)
        return session.warmTemplate(pid)
      },
      async coprocess({ signals = rootApp?.signals ?? null, peerId, by = 'peer', maxQuanta = 32, leaseMs = 2500, mode = 'auto', relayHandOffMs = 120, onStatus = null, onError = null } = {}) {
        const pid = current?.pid ?? attachedPid
        if (!pid) throw sandboxError('SANDBOX_NO_KERNEL_PROGRAM', 'No kernel process attached to coprocess.')
        const session = await makeSession(win, false)
        return createKernelCoprocessor({ session, transport, pid, signals, peerId, by, maxQuanta, leaseMs, mode, relayHandOffMs, onStatus,
          onError(error, operation) {
            recordError(error, operation, { pid })
            if (onError) onError(error, operation)
            else console.warn(operation, error)
          },
        })
      },
    }
  }

  /**
   * Tier 1 semi-automatic Process Template Pool (Zygote / forkserver) on `procs`.
   * Pre-boots heavy resident programs (`python-kernel`, `python3`, `ipython`, `pi`, `sqlite3`, `js`)
   * once into write-protected clean templates so every subsequent launch O(1) CoW forks in one fact.
   */
  /** @returns {SandboxTemplates} */
  function templates(/** @type {NonNullable<Parameters<Sandbox['templates']>[0]>} */ { procsTopic = 'procs', maxTemplates, transport: customTransport = null, attest = true } = {}) {
    const tx = customTransport ?? procTreeTemplateTransport(target, { topic: procsTopic, domain, attest })
    const pool = createProcessTemplatePool({
      transport: tx,
      topic: procsTopic,
      ...(maxTemplates !== undefined ? { maxTemplates } : {}),
    })
    /** @param {string} program @param {TemplateOverrides} [overrides] @param {Record<string, SandboxJob> | null} [jobs] */
    async function specFor(program, overrides = {}, jobs = null) {
      jobs ??= overrides.descriptorRef ? {} : await jobDescriptors()
      const jobKey = program === 'python-kernel' ? (jobs.python3 ? 'python3' : jobs.python ? 'python' : 'cpython') : program
      const entry = jobs[jobKey]
      const descriptorRef = overrides.descriptorRef ?? (typeof entry === 'string' ? entry : entry?.descriptor) ?? null
      if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-')) {
        throw sandboxError('SANDBOX_NO_KERNEL_PROGRAM', `No job descriptorRef available for template program: ${program}`)
      }
      if (program === 'python-kernel') {
        return {
          program: 'python-kernel',
          descriptorRef,
          argv: [...KERNEL_ARGS],
          env: { ...pythonEnv(), PYTHONUNBUFFERED: '1', ...(overrides.env ?? {}) },
          cwd: overrides.cwd ?? '/mnt',
          tty: { cols: 80, rows: 24, raw: true },
          maxFuel: overrides.maxFuel ?? KERNEL_BUDGET.cellFuel,
          readyCheck: (/** @type {import('./notebook-kernel.mjs').KernelProc} */ proc) => isCleanKernelTemplate(proc, descriptorRef),
          ...overrides,
        }
      }
      const isPython = program === 'python3' || program === 'python' || program === 'ipython'
      return {
        program,
        descriptorRef,
        argv: overrides.argv ?? (Array.isArray(entry?.argv) ? entry.argv : [program]),
        env: { PATH: OS_PATH, ...(isPython ? pythonEnv() : {}), ...(entry?.env ?? {}), ...(overrides.env ?? {}) },
        cwd: overrides.cwd ?? '/mnt',
        tty: overrides.tty ?? { cols: 80, rows: 24, raw: program === 'pi' },
        maxFuel: overrides.maxFuel ?? (Number.isSafeInteger(entry?.maxFuel) ? entry.maxFuel : isPython ? PYTHON_FUEL : undefined),
        ...overrides,
      }
    }
    return {
      pool,
      templatePidFor,
      list: () => pool.list(),
      evictStale: opts => pool.evictStale(opts),
      async warm(program = 'python-kernel', overrides = {}) {
        return pool.warm(await specFor(program, overrides), { signal: overrides.signal ?? null })
      },
      async warmDefaults({ programs = DEFAULT_TEMPLATE_PROGRAMS, signal = null } = {}) {
        if (!programs.length) return []
        const jobs = await jobDescriptors()
        /** @type {WarmedProgram[]} */
        const results = []
        for (const program of programs) {
          try {
            const spec = await specFor(program, {}, jobs)
            results.push({ ok: true, program, ...(await pool.warm(spec, { signal })) })
          } catch (thrown) {
            if (signal?.aborted) throw thrown
            const error = /** @type {{ code?: string, reason?: string, message?: string } | null | undefined} */ (thrown)
            results.push({ ok: false, program, code: error?.code ?? 'template:error', ...(error?.reason && { reason: error.reason }), message: error?.message ?? String(thrown) })
          }
        }
        return results
      },
      async forkOrSpawn(programOrSpec, opts = /** @type {TemplateOverrides & Parameters<TemplatePool['forkOrSpawn']>[1]} */ ({})) {
        const spec = typeof programOrSpec === 'string' ? await specFor(programOrSpec, opts) : programOrSpec
        return pool.forkOrSpawn(spec, opts)
      },
    }
  }

  return {
    name,
    topic,
    domain,
    drive,
    forked: isFork,
    ...(forkHandle ? {
      branch: forkHandle.branch,
      diff: () => forkHandle.diff(),
      publish: (/** @type {PublishForkOptions} */ opts) => forkHandle.publish(opts),
      discard: () => forkHandle.discard(),
    } : {}),
    exec,
    shell,
    fs: fsApi,
    git,
    sql,
    inspect,
    diagnostics,
    takeBack,
    operation,
    verify,
    checkpoint,
    checkpoints,
    diffSince,
    rewind,
    fork,
    try: trySpeculative,
    tryAll,
    propose,
    proposeBundle,
    leases,
    egressPresets: HTTP_EGRESS_PRESETS,
    kernel,
    templates,
    agentTools,
  }
}

/**
 * Open a high-level agentic P2P coding sandbox on an existing Chronolog `app` session.
 * Waits for `app.caughtUp()` by default so fresh or reopened devices never read stale state.
 */
/**
 * @param {SandboxApp} app
 * @param {SandboxOptions & { caughtUp?: boolean }} [opts]
 * @returns {Promise<Sandbox>}
 */
export async function openSandbox(app, opts = {}) {
  if (opts.caughtUp !== false && typeof app?.caughtUp === 'function') {
    await app.caughtUp()
  }
  return buildSandbox(app, { ...opts, rootApp: app })
}
