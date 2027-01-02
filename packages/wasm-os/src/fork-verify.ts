// SPDX-License-Identifier: MIT
// Browser-safe: O(1) fork-and-verify and branch-and-select combinators over `forkComputer`.
//
// `proposeAndVerify`: iteratively propose changes on fresh O(1) CoW forks, verify each attempt
// with crisp deterministic checks (compiler, tests, SQL assertions), feed failure diagnostics
// into the next attempt, and atomically publish only when verification passes (always discarding
// failed forks in `finally`).
//
// `branchAndSelect`: evaluate N candidate strategies concurrently on independent O(1) forks,
// optionally filter through a crisp verifier, invoke an async selector (such as NatLang's
// debiased semantic ranker or a custom judge), optionally publish the winner atomically, and
// guarantee `discard()` on every non-winning fork.

import { forkComputer, type ForkComputerOptions } from './fork.ts'
import type { Session } from './shapes.ts'

export type ComputerFork = Awaited<ReturnType<typeof forkComputer>>
export type ComputerDiff = Awaited<ReturnType<ComputerFork['diff']>>
export type PublishForkOptions = Parameters<ComputerFork['publish']>[0]
export type PublishedFork = Awaited<ReturnType<ComputerFork['publish']>>

/** Minimal fork handle shared by `ComputerFork` and `ForkedSandbox`. */
export interface VerifiableForkHandle {
  readonly diff: () => Promise<ComputerDiff>
  readonly publish: (opts?: PublishForkOptions) => Promise<PublishedFork>
  readonly discard: () => Promise<unknown>
}

export interface VerifyResult<TFeedback = unknown> {
  readonly ok: boolean
  readonly feedback?: TFeedback
  readonly summary?: string
}

export interface AttemptRecord<TProposal = unknown, TFeedback = unknown> {
  readonly attempt: number
  readonly ok: boolean
  readonly proposal: TProposal | null
  readonly verification: VerifyResult<TFeedback> | null
  readonly diff: ComputerDiff | null
  readonly error: string | null
}

export interface ProposeContext<TFork extends VerifiableForkHandle, TProposal = unknown, TFeedback = unknown> {
  readonly fork: TFork
  readonly attempt: number
  readonly previousFeedback: NoInfer<TFeedback> | null
  readonly previousError: string | null
  readonly previousAttempts: readonly AttemptRecord<NoInfer<TProposal>, NoInfer<TFeedback>>[]
}

export interface ProposeAndVerifyCoreOptions<TFork extends VerifiableForkHandle, TProposal, TFeedback = unknown> {
  /** Maximum attempts before failing (default 3). */
  readonly maxAttempts?: number
  /** Mutate `fork` and return a proposal descriptor. Receives feedback from the prior failed attempt. */
  readonly propose: (context: ProposeContext<TFork, TProposal, TFeedback>) => TProposal | Promise<TProposal>
  /** Run crisp verification inside `fork` (e.g. `fork.run(...)` or SQL queries). */
  readonly verify: (fork: TFork, proposal: TProposal, attempt: number) => VerifyResult<TFeedback> | boolean | Promise<VerifyResult<TFeedback> | boolean>
  /** When `true`, atomically publish the passing fork before returning. */
  readonly publish?: boolean
  /** Options forwarded to `fork.publish(publishOptions)` when `publish: true`. */
  readonly publishOptions?: PublishForkOptions
  /** Optional hook invoked after each attempt finishes (pass or fail). */
  readonly onAttempt?: (record: AttemptRecord<TProposal, TFeedback>) => void | Promise<void>
}

export interface ProposeAndVerifyOptions<TProposal, TFeedback = unknown>
  extends ForkComputerOptions, ProposeAndVerifyCoreOptions<ComputerFork, TProposal, TFeedback> {}

export interface ProposeAndVerifySuccess<TFork extends VerifiableForkHandle, TProposal, TFeedback = unknown> {
  readonly ok: true
  readonly attempts: number
  readonly history: readonly AttemptRecord<TProposal, TFeedback>[]
  readonly proposal: TProposal
  readonly verification: VerifyResult<TFeedback>
  readonly diff: ComputerDiff
  readonly published: boolean
  readonly publishedResult: PublishedFork | null
  readonly fork: TFork | null
  readonly publish: (opts?: PublishForkOptions) => Promise<PublishedFork>
  readonly discard: () => Promise<void>
}

export interface ProposeAndVerifyFailure<TProposal, TFeedback = unknown> {
  readonly ok: false
  readonly attempts: number
  readonly history: readonly AttemptRecord<TProposal, TFeedback>[]
  readonly proposal: TProposal | null
  readonly verification: VerifyResult<TFeedback> | null
  readonly diff: ComputerDiff | null
  readonly published: false
  readonly publishedResult: null
  readonly fork: null
  readonly error: string | null
}

export type ProposeAndVerifyResult<TFork extends VerifiableForkHandle, TProposal, TFeedback = unknown> =
  | ProposeAndVerifySuccess<TFork, TProposal, TFeedback>
  | ProposeAndVerifyFailure<TProposal, TFeedback>

export interface BranchSpec<TFork extends VerifiableForkHandle, TResult> {
  readonly name: string
  readonly run: (fork: TFork) => TResult | Promise<TResult>
}

export interface BranchCandidate<TResult, TVerification = VerifyResult> {
  readonly name: string
  readonly ok: true
  readonly result: TResult
  readonly verification: TVerification | null
  readonly diff: ComputerDiff
}

export interface BranchOutcome<TResult, TVerification = VerifyResult> {
  readonly name: string
  readonly ok: boolean
  readonly result: TResult | null
  readonly verification: TVerification | null
  readonly diff: ComputerDiff | null
  readonly error: string | null
}

export type BranchSelection<TResult, TVerification = VerifyResult> =
  | string
  | { readonly name: string, readonly score?: number, readonly reason?: string, readonly metadata?: unknown }
  | BranchCandidate<TResult, TVerification>
  | null
  | undefined

export interface BranchAndSelectCoreOptions<TFork extends VerifiableForkHandle, TResult, TVerification = VerifyResult> {
  readonly branches: readonly BranchSpec<TFork, TResult>[]
  readonly verify?: (fork: TFork, result: TResult, name: string) => TVerification | boolean | Promise<TVerification | boolean>
  readonly select: (candidates: readonly BranchCandidate<TResult, TVerification>[]) => BranchSelection<TResult, TVerification> | Promise<BranchSelection<TResult, TVerification>>
  readonly publishWinner?: boolean
  readonly publishOptions?: PublishForkOptions
}

export interface BranchAndSelectOptions<TResult, TVerification = VerifyResult>
  extends ForkComputerOptions, BranchAndSelectCoreOptions<ComputerFork, TResult, TVerification> {}

export interface BranchAndSelectSuccess<TFork extends VerifiableForkHandle, TResult, TVerification = VerifyResult> {
  readonly ok: true
  readonly winner: string
  readonly result: TResult
  readonly verification: TVerification | null
  readonly diff: ComputerDiff
  readonly selection: NonNullable<BranchSelection<TResult, TVerification>>
  readonly published: boolean
  readonly publishedResult: PublishedFork | null
  readonly fork: TFork | null
  readonly candidates: readonly BranchCandidate<TResult, TVerification>[]
  readonly results: readonly BranchOutcome<TResult, TVerification>[]
  readonly publish: (opts?: PublishForkOptions) => Promise<PublishedFork>
  readonly discard: () => Promise<void>
}

export interface BranchAndSelectFailure<TResult, TVerification = VerifyResult> {
  readonly ok: false
  readonly winner: null
  readonly result: null
  readonly verification: null
  readonly diff: null
  readonly selection: BranchSelection<TResult, TVerification> | null
  readonly published: false
  readonly publishedResult: null
  readonly fork: null
  readonly candidates: readonly BranchCandidate<TResult, TVerification>[]
  readonly results: readonly BranchOutcome<TResult, TVerification>[]
}

export type BranchAndSelectResult<TFork extends VerifiableForkHandle, TResult, TVerification = VerifyResult> =
  | BranchAndSelectSuccess<TFork, TResult, TVerification>
  | BranchAndSelectFailure<TResult, TVerification>

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'Unknown fork verification error'
}

function normalizeVerifyResult<TFeedback>(raw: VerifyResult<TFeedback> | boolean): VerifyResult<TFeedback> {
  if (typeof raw === 'boolean') return { ok: raw }
  return {
    ok: Boolean(raw.ok),
    ...(raw.feedback !== undefined ? { feedback: raw.feedback } : {}),
    ...(raw.summary !== undefined ? { summary: raw.summary } : {}),
  }
}

function verificationPassed<TVerification>(raw: TVerification | boolean): { readonly passed: boolean, readonly value: TVerification } {
  if (typeof raw === 'boolean') {
    return { passed: raw, value: ({ ok: raw } as unknown as TVerification) }
  }
  if (raw !== null && typeof raw === 'object' && 'ok' in raw && typeof (raw as { ok?: unknown }).ok === 'boolean') {
    return { passed: (raw as { ok: boolean }).ok, value: raw }
  }
  return { passed: Boolean(raw), value: raw }
}

function makeForkControls<TFork extends VerifiableForkHandle>(fork: TFork) {
  let settled = false
  let publishedResult: PublishedFork | null = null
  const publish = async (opts?: PublishForkOptions): Promise<PublishedFork> => {
    if (publishedResult !== null) return publishedResult
    if (settled) throw new Error('FORK_ALREADY_DISCARDED')
    settled = true
    publishedResult = await fork.publish(opts)
    return publishedResult
  }
  const discard = async (): Promise<void> => {
    if (settled) return
    settled = true
    await fork.discard()
  }
  return { publish, discard }
}

/**
 * Shared generic implementation of `proposeAndVerify` usable with either `ComputerFork`
 * or `ForkedSandbox`.
 */
export async function runProposeAndVerify<TFork extends VerifiableForkHandle, TProposal, TFeedback = unknown>(
  createFork: () => Promise<TFork>,
  options: ProposeAndVerifyCoreOptions<TFork, TProposal, TFeedback>,
): Promise<ProposeAndVerifyResult<TFork, TProposal, TFeedback>> {
  const { maxAttempts = 3, propose, verify, publish: autoPublish = false, publishOptions, onAttempt } = options
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`FORK_VERIFY_MAX_ATTEMPTS_INVALID: ${maxAttempts}`)
  }

  const history: AttemptRecord<TProposal, TFeedback>[] = []
  let previousFeedback: TFeedback | null = null
  let previousError: string | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const fork = await createFork()
    let keepFork = false
    let alreadyPublished = false
    try {
      const proposal = await propose({
        fork,
        attempt,
        previousFeedback,
        previousError,
        previousAttempts: [...history],
      })
      const verification = normalizeVerifyResult(await verify(fork, proposal, attempt))
      const diff = await fork.diff()
      const record: AttemptRecord<TProposal, TFeedback> = {
        attempt,
        ok: verification.ok,
        proposal,
        verification,
        diff,
        error: null,
      }
      history.push(record)
      await onAttempt?.(record)

      if (verification.ok) {
        if (autoPublish) {
          const publishedResult = await fork.publish(publishOptions)
          alreadyPublished = true
          return {
            ok: true,
            attempts: attempt,
            history,
            proposal,
            verification,
            diff,
            published: true,
            publishedResult,
            fork: null,
            publish: async () => publishedResult,
            discard: async () => {},
          }
        }
        keepFork = true
        const controls = makeForkControls(fork)
        return {
          ok: true,
          attempts: attempt,
          history,
          proposal,
          verification,
          diff,
          published: false,
          publishedResult: null,
          fork,
          publish: controls.publish,
          discard: controls.discard,
        }
      }

      previousFeedback = verification.feedback !== undefined ? verification.feedback : null
      previousError = verification.summary ?? null
    } catch (error) {
      const message = toErrorMessage(error)
      const record: AttemptRecord<TProposal, TFeedback> = {
        attempt,
        ok: false,
        proposal: null,
        verification: null,
        diff: null,
        error: message,
      }
      history.push(record)
      await onAttempt?.(record)
      previousError = message
    } finally {
      if (!keepFork && !alreadyPublished) {
        await fork.discard().catch(() => {})
      }
    }
  }

  const last = history.at(-1)
  return {
    ok: false,
    attempts: history.length,
    history,
    proposal: last?.proposal ?? null,
    verification: last?.verification ?? null,
    diff: last?.diff ?? null,
    published: false,
    publishedResult: null,
    fork: null,
    error: last?.error ?? null,
  }
}

/**
 * Iteratively propose and verify changes on fresh O(1) `forkComputer` forks.
 * Failed forks are always discarded in `finally`; passing forks either publish atomically
 * (`publish: true`) or return `{ fork, diff, publish, discard }`.
 */
export function proposeAndVerify<TProposal, TFeedback = unknown>(
  app: Session,
  options: ProposeAndVerifyOptions<TProposal, TFeedback>,
): Promise<ProposeAndVerifyResult<ComputerFork, TProposal, TFeedback>> {
  const { osName, drive, procTopic, shared, follow, at, ...core } = options
  const forkOpts: ForkComputerOptions = {
    ...(osName !== undefined ? { osName } : {}),
    ...(drive !== undefined ? { drive } : {}),
    ...(procTopic !== undefined ? { procTopic } : {}),
    ...(shared !== undefined ? { shared } : {}),
    ...(follow !== undefined ? { follow } : {}),
    ...(at !== undefined ? { at } : {}),
  }
  return runProposeAndVerify(() => forkComputer(app, forkOpts), core)
}

/**
 * Shared generic implementation of `branchAndSelect` usable with either `ComputerFork`
 * or `ForkedSandbox`.
 */
export async function runBranchAndSelect<TFork extends VerifiableForkHandle, TResult, TVerification = VerifyResult>(
  createFork: () => Promise<TFork>,
  options: BranchAndSelectCoreOptions<TFork, TResult, TVerification>,
): Promise<BranchAndSelectResult<TFork, TResult, TVerification>> {
  const { branches, verify, select, publishWinner = false, publishOptions } = options
  if (!Array.isArray(branches) || branches.length === 0) {
    throw new RangeError('BRANCH_SELECT_BRANCHES_REQUIRED')
  }
  const seenNames = new Set<string>()
  for (const branch of branches) {
    if (typeof branch.name !== 'string' || branch.name.length === 0) {
      throw new TypeError('BRANCH_SELECT_NAME_REQUIRED')
    }
    if (seenNames.has(branch.name)) {
      throw new RangeError(`BRANCH_SELECT_DUPLICATE_NAME: ${branch.name}`)
    }
    seenNames.add(branch.name)
  }

  interface InternalRun {
    readonly name: string
    readonly ok: boolean
    readonly result: TResult | null
    readonly verification: TVerification | null
    readonly diff: ComputerDiff | null
    readonly error: string | null
    fork: TFork | null
  }

  const runs: InternalRun[] = await Promise.all(branches.map(async (branch): Promise<InternalRun> => {
    const fork = await createFork()
    let keep = false
    try {
      const result = await branch.run(fork)
      let passed = true
      let verification: TVerification | null = null
      if (verify !== undefined) {
        const checked = verificationPassed(await verify(fork, result, branch.name))
        passed = checked.passed
        verification = checked.value
      }
      const diff = await fork.diff()
      if (passed) {
        keep = true
        return { name: branch.name, ok: true, result, verification, diff, error: null, fork }
      }
      return { name: branch.name, ok: false, result, verification, diff, error: null, fork: null }
    } catch (error) {
      return { name: branch.name, ok: false, result: null, verification: null, diff: null, error: toErrorMessage(error), fork: null }
    } finally {
      if (!keep) {
        await fork.discard().catch(() => {})
      }
    }
  }))

  const results: BranchOutcome<TResult, TVerification>[] = runs.map(({ name, ok, result, verification, diff, error }) => ({
    name,
    ok,
    result,
    verification,
    diff,
    error,
  }))

  const passingRuns = runs.filter((r): r is InternalRun & { readonly ok: true, readonly diff: ComputerDiff, fork: TFork } => r.ok && r.fork !== null && r.diff !== null)
  const candidates: BranchCandidate<TResult, TVerification>[] = passingRuns.map(r => ({
    name: r.name,
    ok: true,
    result: r.result as TResult,
    verification: r.verification,
    diff: r.diff,
  }))

  let keptWinnerFork: TFork | null = null
  let publishedWinnerFork: TFork | null = null

  try {
    if (candidates.length === 0) {
      return {
        ok: false,
        winner: null,
        result: null,
        verification: null,
        diff: null,
        selection: null,
        published: false,
        publishedResult: null,
        fork: null,
        candidates,
        results,
      }
    }

    const selection = await select(candidates)
    const winnerName = typeof selection === 'string'
      ? selection
      : (selection !== null && selection !== undefined && typeof selection.name === 'string' ? selection.name : null)
    const winnerRun = winnerName === null ? undefined : passingRuns.find(r => r.name === winnerName)

    if (!winnerRun || selection === null || selection === undefined) {
      return {
        ok: false,
        winner: null,
        result: null,
        verification: null,
        diff: null,
        selection: selection ?? null,
        published: false,
        publishedResult: null,
        fork: null,
        candidates,
        results,
      }
    }

    if (publishWinner) {
      const publishedResult = await winnerRun.fork.publish(publishOptions)
      publishedWinnerFork = winnerRun.fork
      return {
        ok: true,
        winner: winnerRun.name,
        result: winnerRun.result as TResult,
        verification: winnerRun.verification,
        diff: winnerRun.diff,
        selection,
        published: true,
        publishedResult,
        fork: null,
        candidates,
        results,
        publish: async () => publishedResult,
        discard: async () => {},
      }
    }

    keptWinnerFork = winnerRun.fork
    const controls = makeForkControls(winnerRun.fork)
    return {
      ok: true,
      winner: winnerRun.name,
      result: winnerRun.result as TResult,
      verification: winnerRun.verification,
      diff: winnerRun.diff,
      selection,
      published: false,
      publishedResult: null,
      fork: winnerRun.fork,
      candidates,
      results,
      publish: controls.publish,
      discard: controls.discard,
    }
  } finally {
    await Promise.all(
      passingRuns.map(run => {
        if (run.fork === keptWinnerFork || run.fork === publishedWinnerFork) return Promise.resolve()
        return run.fork.discard().catch(() => {})
      }),
    )
  }
}

/**
 * Run N named candidate branches concurrently on independent O(1) `forkComputer` forks,
 * filter through an optional crisp verifier, pass all passing candidates to `select`,
 * optionally publish the winner atomically, and guarantee `discard()` on every non-winning fork.
 */
export function branchAndSelect<TResult, TVerification = VerifyResult>(
  app: Session,
  options: BranchAndSelectOptions<TResult, TVerification>,
): Promise<BranchAndSelectResult<ComputerFork, TResult, TVerification>> {
  const { osName, drive, procTopic, shared, follow, at, ...core } = options
  const forkOpts: ForkComputerOptions = {
    ...(osName !== undefined ? { osName } : {}),
    ...(drive !== undefined ? { drive } : {}),
    ...(procTopic !== undefined ? { procTopic } : {}),
    ...(shared !== undefined ? { shared } : {}),
    ...(follow !== undefined ? { follow } : {}),
    ...(at !== undefined ? { at } : {}),
  }
  return runBranchAndSelect(() => forkComputer(app, forkOpts), core)
}
