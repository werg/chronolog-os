/// <reference types="@chronolog/materializer/reducer-env" />
// SPDX-License-Identifier: MIT
// The data shapes several modules share, as JSDoc types only: this module exports nothing at run time.
// A shape one module owns is a typedef in that module; Chronolog's own types come from
// @chronolog/peer-session and are never restated here.

export type Session = import('@chronolog/peer-session').LogApplicationSession
/** the log under a session (`app.session`) */
export type LogSession = import('@chronolog/peer-session').LogSession
export type LogBranch = import('@chronolog/peer-session').LogBranch
export type LogTopicUpdate = import('@chronolog/peer-session').LogTopicUpdate
export type LogSubmission = import('@chronolog/peer-session').LogSubmission
export type LogAsking = import('@chronolog/peer-session').LogAsking
export type LogAnswer = import('@chronolog/peer-session').LogAnswer
export type LogPlace = import('@chronolog/peer-session').LogPlace
export type LogOperation = import('@chronolog/peer-session').LogOperation
export type LogMaterialized = import('@chronolog/peer-session').LogMaterialized
export type LogBranchOutcome = import('@chronolog/peer-session').LogBranchOutcome
export type LogBranchSubmitResult = import('@chronolog/peer-session').LogBranchSubmitResult
export type BindTopicParams = import('@chronolog/peer-session').BindTopicParams
export type Cas = import('@chronolog/peer-session/kernel').ContentAddressedStore
/** where missing nodes are copied from; each is checked against its hash */
export type CasSource = Pick<Cas, 'getRaw'>
export type JsonValue = import('@chronolog/peer-session/kernel').JsonValue
export type JsonObject = Readonly<{ [key: string]: JsonValue }>

// ---- The application an OS helper runs on --------------------------------------------------------

/**
 * What can answer a topic's queries: a session, a branch or a read view. The answer is the topic
 * program's own, so the caller names its shape (a cast) at the read.
 */
export type TopicReader = { query(topic: string, input?: unknown): Promise<unknown> }
/** A write an OS helper submits. `mayOnlyRead`: it perhaps changes nothing, and is then answered without being sent. */
export type OsSubmission = LogSubmission & Partial<Pick<LogAsking, 'mayOnlyRead'>>
/** What `submit` gives back: a session's handle on a stored write, the answer of one that only read, or a branch's. */
export type Submitted = LogOperation | LogAnswer | LogBranchSubmitResult
/** The parts of the log under a session the OS helpers use, each checked before use. */
export type OsLog = Partial<Pick<LogSession, 'authority' | 'identity' | 'domainOf' | 'bindTopic' | 'bindTopics' |
   'fetchContent' | 'nextAuthorTime' | 'interruptedFolds' | 'retryFold' | 'knownFact'>> & { genesis?: Session['genesis'] }
/**
 * The application an OS helper reads, runs and writes on: a log, a branch of it, or a page's attachment to a
 * session elsewhere. What only some of them have is optional, and checked before it is used.
 * `scopeOperationId`: how an attachment's store names a local id. `stoppedCommands`: asks the session
 * an attachment is served from, which holds the command the page stopped at, to describe it
 */
export type OsApp = Omit<LogPlace, 'submit' | 'content' | 'onChange'> & { submit(submission: OsSubmission): Promise<Submitted>,
     onChange(listener: (change?: import('@chronolog/peer-session').LogChange) => void): () => void } &
   Partial<Pick<Session, 'sync' | 'caughtUp' | 'publicKeyHex' | 'logId' | 'applicationId' | 'genesis' | 'cas' | 'isMember' |
     'members' | 'operations' | 'status' | 'show' | 'prefetch' | 'prefetchWasiDescriptor' | 'warmCompute'>> &
   { session?: OsLog, content?: Pick<Session['content'], 'get'> & Partial<Pick<Session['content'], 'visibilityFor'>>,
     scopeOperationId?(operationId: string): string, stoppedCommands?(): Promise<readonly import('./stopped.ts').StoppedCommand[]> }

// ---- Content and packages ------------------------------------------------------------------------

/** a content reference, `cas:sha256-<64 hex>` */
export type CasRef = string
/** A program's own caps, within the OS's (`tool.limits` of a package). */
export interface ProgramLimits {
  maxMemoryBytes?: number // a multiple of 64 KiB
  maxFuel?: number
}
/** packages by the name they mount under (`/pkg/<name>`) */
export type PackageRefs = Record<string, CasRef>
/** A job build: how an OS starts a terminal program as a process (`config.jobs[name]`). */
export interface JobSpec {
  descriptor: CasRef
  argv?: readonly string[] // in place of the command name (a launcher's)
  env?: Readonly<Record<string, string>> // the program's own environment, under the account's
  maxFuel?: number // per input
  effects?: readonly string[] // what it may ask of the device (`tty`, `http`, `compute`, …)
  packages?: Readonly<PackageRefs>
}
/** jobs by command; a bare ref is `{ descriptor }` */
export type JobMap = Record<string, CasRef | JobSpec>

// ---- The drive (`chronolog/vfs`) -----------------------------------------------------------------

/**
 * An entry of the drive, as `stat`, `readdir` and `tree` answer it. A file's bytes are its pages
 * (`pageRoot`) or, stored by reference, one blob (`ref`).
 */
export interface VfsEntry {
  kind: 'file' | 'dir' | 'symlink'
  path: string
  ino: number
  mode: number
  version: number
  size?: number
  pageRoot?: CasRef | null
  pageSize?: number
  ref?: CasRef
  target?: string // a symlink's
  opId?: string // the write that made this content
  createdBy?: string
  updatedBy?: string
  createdAtMs?: number
  updatedAtMs?: number
  conflictOf?: string // the path this copy conflicts with
}
/**
 * The drive's answer to `readRange`: `text` when asked for `utf8`, else `base64`. A file stored by
 * reference gives neither, only its `ref` (`readDriveRange` reads the blob).
 */
export interface VfsRange {
  size: number // the whole file's
  offset: number
  length: number
  version: number
  pageRoot: CasRef | null
  ref?: CasRef | null
  base64?: string
  text?: string
}
export type VfsRangeRequest = { path?: string, offset?: number, length?: number, encoding?: 'utf8' | 'text' | 'base64' }
export type VfsState = { format?: string, treeRoot: CasRef | null, nextIno?: number }
/** a named command as a part of a write */
export type CommandUpdate = { topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }
/** a command a run or process sends to another topic */
export type StagedCommand = { command: string, arguments: Record<string, unknown> }
/** what a command sent to another topic with its answer (`applies`) */
export type SentCommands = { topic: string, commands: readonly StagedCommand[] }

// ---- Processes (`chronolog/proc-tree`) -----------------------------------------------------------

/** `running` at step 0: started, no quantum run yet */
export type ProcStatus = 'running' | 'ready' | 'yielded' | 'waiting' | 'exited' | 'killed'
/** `http:<id>`: for nothing but that answer */
/** `writer`: nothing goes on until a device of one of the accounts in `waitsFor` signs a step. */
export type ProcWaitReason = 'quantum' | 'stdin' | 'input' | 'writer' | 'http' | `http:${string}`
/** `writers` and `members`: in an OS's process tree both are members alone, never a guest. `binders`: nobody but who may `bind` there, who may always. */
export type PermissionRule = 'owner' | 'writers' | 'members' | 'binders' | 'anyone' | { principals: readonly string[] }
export type ProcPermissions = { compute: PermissionRule, deliver: PermissionRule, signal: PermissionRule, fork: PermissionRule }
/** a missing field is unrestricted */
export type ProcCapabilities = { vfsAllow?: readonly string[], topicWrites?: readonly string[], fuelBudget?: number }
export type Tty = { cols: number, rows: number, raw?: boolean, echo?: boolean, blockingStdin?: boolean }
export type TtySize = { cols: number, rows: number }
/** when a process's step ends, and what it may spend */
export interface ProcHalt {
  mode?: 'quantum' | 'runToCompletion'
  fuelPolicy?: 'lifetime' | 'per-transition'
  maxFuel?: number
  quantumFuel?: number
  onSuspend?: 'checkpoint' | 'abort'
}
export type ProcHttpRequest = { id: string, method?: string, url?: string, also?: string[], headers?: Record<string, string>, body?: string }
/** what the program last drew or asked, in its own format */
export type ProcFrame = { format?: string, request?: ProcHttpRequest | null, [key: string]: unknown }
/** One delivery a process has not read yet. */
export interface ProcInboxItem {
  kind: 'stdin' | 'message' | 'signal' | 'http' | 'timer'
  data?: string
  signal?: string
  signo?: number
  requestId?: string
  author?: string
  opId?: string
  timestampMs?: number
  deadlineMs?: number
}
/**
 * One remembered step: a checkpoint a fork may start from. A `history: 'refs'` query leaves out what
 * the terminal showed (`stdout`, `frame`).
 */
export interface ProcStep {
  step: number
  stepId?: string // the write that ran it
  checkpointRoot?: CasRef | null
  ramRoot?: CasRef | null
  timeMs?: number
  stdout?: string
  frame?: ProcFrame | null
}
export type PendingContinuation = { stepId: string, incarnation: number, checkpointRoot: CasRef, reason: string, wakeAtMs: number | null }
/** A process as the tree keeps it (`{ query: 'get' }`, a value of `procs`). */
export interface ProcRecord {
  pid: string
  parentPid: string | null
  children: string[]
  owner: string // the account (or key) that started it
  ownerKey: string
  descriptorRef: CasRef
  programRef: CasRef | null
  lifecycle: 'resident' | 'ephemeral'
  halt: Required<ProcHalt>
  capabilities: ProcCapabilities
  packages?: PackageRefs
  permissions: ProcPermissions
  entry: string
  wasi: boolean
  args: unknown[] // the entry's arguments
  argv: string[]
  env: Record<string, string>
  cwd: string
  tty: Tty | null
  status: ProcStatus
  waitReason: ProcWaitReason | null
  waitsFor?: readonly string[] // the accounts that processes of the job wait for to write for them (also beside another wait)
  exchanges?: readonly import('./outside.ts').Exchange[] // open `/dev/http` exchanges of this process
  watching?: { readonly drive: string | null, readonly paths: readonly string[] } | null // drive paths watched via `fs.watch` / inotify
  processes?: readonly { pid: number, ppid: number, name: string, state: 'ready' | 'waiting', fuelUsed: string }[] // those that live of a job of several
  leader?: { exitCode: number, signal?: number } // how its first process ended while others go on
  fuelUsed: string // a decimal count
  vmgenid?: string | null // the fork generation id `chronolog/proc-tree` gives each branch
  openFds: number[]
  incarnation: number // one more in each fork
  step: number
  checkpointRoot: CasRef | null
  ramRoot: CasRef | null
  /** Persisted `/tmp` snapshot (`chronolog-proc-tmp/v4`) on exit when `persistTmp` or `tmpRoot` was supplied and `/tmp` is non-empty. */
  tmpRoot?: CasRef | null
  stepHistory: ProcStep[]
  savedStep?: number // its last step that wrote files
  pendingContinuation: PendingContinuation | null // what the next step must name (its fence)
  inbox: ProcInboxItem[]
  stdout: string // all it printed, or the end of it: then `stdoutBytes` is the whole length (run-output.ts `followOutput`)
  stdoutBytes?: number
  stdoutDelta: string // what the write `deltaFact` added, or the end of it: then `stdoutDeltaBytes` is the whole length
  stdoutDeltaBytes?: number
  stdoutDeltaRef?: CasRef // and this the bytes, of its last step that was cut (`readStepOutput`)
  deltaFact?: string
  stderr: string
  stderrBytes?: number
  frame: ProcFrame | null
  resultValue: unknown
  exitCode: number | null
  signal?: number | null // the signal that ended it
  lastSignal: string | null
  lastInput?: string // the write that last typed into it
  nextDeadlineMs: number | null
  stateRoot: string
  createdAtMs: number
  startedMs: number // what its waits and its monotonic clock count from, also in a fork
  lastTimeMs: number
  fileGuard?: { path: string, digest: string } // the file an interaction may write, as it was at launch
  kernelRuns?: unknown[] // the notebook runs' ledger (kernel-runs.ts)
}
/** a record, or the part of one an inspector is shown */
export type ProcView = Partial<ProcRecord>
export type ProcMap = Record<string, ProcRecord>
/** A process tree's state: its `list` answer. */
export interface ProcTreeState {
  format?: string
  drive?: string
  procs: ProcMap
  order?: string[]
}
export type ProcFence = { incarnation?: number, checkpoint?: string, consumedStepId?: string }
/** the exact process state a delivery was made for */
export type ExpectedProcess = { stateRoot: string, incarnation: number }

// ---- Runs of an OS (`os/<name>`) -----------------------------------------------------------------

export type OsAccount = { user: string, uid: number }
/** by principal */
export type OsAccounts = Record<string, OsAccount>
/** `network`: which sites programs use without a question (network.ts): any, or these origins; absent or `ask`: whoever started one is asked. */
export type OsPolicy = { maxFuel?: number, writes?: readonly string[], env?: Record<string, string>, network?: 'ask' | 'any' | readonly string[] }
/** A package installed on an OS. */
export interface OsPackage {
  ref: CasRef
  description?: string
  schema?: JsonObject
  job?: CasRef // its job build's descriptor
  addedBy?: string
  addedAtMs?: number
  sudo?: string // the approved request a root run installed it under
  requiredBy?: readonly string[] // the packages that need it, `*` for whoever asked for it; absent: asked for (package-needs.ts)
}
/** An OS topic's state. */
export interface OsState {
  format: string
  drive: string
  accounts: OsAccounts
  nextUid: number
  packages: Record<string, OsPackage>
  policy?: OsPolicy
  envRevision?: number
  migration?: string
}
/** The configuration an OS topic is bound with (`osTopicConfig`). */
export interface OsConfig {
  derive?: { descriptors: readonly CasRef[] }
  results?: number
  maxFuel?: number
  owners?: readonly OsOwner[]
  accounts?: 'claimed'
  anonymousNames?: 'generated' | 'allow'
  sudo?: string
  installs?: OsInstalls // absent: writers
  jobs?: JobMap
  programs?: readonly string[] // the names the image has under /pkg
  procs?: string
  image?: string
  osImage?: CasRef
  packagesImage?: CasRef // an image of the creator's own packages, when they are more than a descriptor pins
  chronologFs?: JsonObject | null
}
export type OsInstalls = 'administrators' | 'writers'
export type OsOwner = { account: string, key?: undefined } | { key: string, account?: undefined }
/** What a run executes: a shell line (`cmd`) or a program and its arguments (`argv`). */
export interface RunCommand {
  cmd?: string
  argv?: readonly string[]
  stdin?: string
  stdinBase64?: string
  cwd?: string
  env?: Record<string, string>
  name?: string // the account name to take
}
export type RanCommand = { cmd?: string, argv?: readonly string[], cwd?: string }
/** What a run found at a drive path it looked up, by content. */
export type DriveRead = { kind: string, contentRef: CasRef | null, size: number, target?: string }
/** the bytes are under `ref`: `app.content.get(ref.slice('cas:sha256-'.length))` */
export type BinaryOutput = { stdout?: { ref: CasRef, size: number }, stderr?: { ref: CasRef, size: number } }
/** What a command left when it ended. `exitCode` is null for a job, which goes on as a process. */
export interface RunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  stdoutRef?: CasRef // a stream too large to keep inline, as a blob
  stderrRef?: CasRef
  binary?: BinaryOutput // the streams that are not text: `stdout` / `stderr` then say so
  cwd: string
  /** Persisted `/tmp` snapshot (`chronolog-proc-tmp/v4`) when `persistTmp` or `tmpRoot` was supplied and `/tmp` is non-empty. */
  tmpRoot?: CasRef
  user: string
  usage: RunUsage | null
  reads?: Record<string, DriveRead | null> // the drive paths it looked up
  readsOver?: number | true // how many, when they were too many to keep; true: too many to count
  job?: { topic: string, pid: string } // the process an `exec` started
}
/** What a run spent, by Chronolog's counters (its `UsageVector`). */
export type RunUsage = Readonly<Record<'wasmOps' | 'jsTicks' | 'sqlSteps' | 'pageReads' | 'pageWrites' | 'casBytes' | 'bytesHashed' | 'sigVerifies', number>>
/** A run's record, as the OS topic answers it. */
export interface RunRecord {
  opId: string
  principal: string
  user: string
  command: RanCommand
  sudo?: string
  packages?: Readonly<Record<string, CasRef | null>> // what it installed, by name; null: removed
  brings?: readonly CasRef[] // the packages it would install and its write didn't bring: nothing it did applies (run-write.ts)
  wrote?: readonly string[] // the drive paths it wrote
  unsaved?: readonly StagedCommand[] // with `applyDrive: false`: the drive commands it left out
  result: RunResult
}
/** What a run answers that ended for want of rows (`run.asks`): nothing it did applies. */
export type WantsRows = Pick<RunRecord, 'opId' | 'principal' | 'user'> & { wants: readonly WantedRow[], result: null }
/** What a run asked of the outside, as Chronolog's `/dev/http` says it: `headers` or `body` may be content. */
export interface AskedRequest {
  digest: string
  method: string
  url: string
  headers: readonly (readonly [string, string])[] | { ref: CasRef, size: number }
  body: { refs: readonly CasRef[], bytes: number } | null
}
/** What a run answers that asked for something its write has no answer to. Nothing of it was kept. */
export type AsksOutside = Pick<RunRecord, 'opId' | 'principal' | 'user'> & { asks: AskedRequest, result: null }
/** a record the topic keeps, with its write's ids */
export type KeptRun = RunRecord & { factId: string, operationId: string, timeMs: number }
/**
 * What `runOnOs` answers: `result` is null for a run that was refused (`code` says why) or, with
 * `wait: false`, is still queued.
 */
export interface OsRun {
  operationId: string
  result?: RunResult | null
  wrote?: readonly string[] // the drive paths the run's write stored; absent for a preview
  code?: string
  stored: boolean // false for a run that changed nothing, or was only a preview: nobody was sent anything
  queued?: boolean
  operation?: Submitted
}
/** what an OS topic answers to `null` */
export type OsSummary = Pick<OsState, 'format' | 'drive' | 'accounts' | 'packages'> & { results: KeptRun[] }
/** what `createOs` answers */
export type BoundOs = { topic: string, descriptor: CasRef, shellRef: CasRef | null, state: OsSummary }
/** What an OS offers a person or an agent (`{ query: 'describe' }`). */
export interface OsDescription {
  format: string
  kind: string
  profile: string
  runtime: string
  drive: string
  capabilities: string[]
  builtins: string[] // the shell's own commands
  packages: { name: string, ref: CasRef, description: string | null, schema: JsonObject | null }[]
  commands: Record<string, { description: string, inputSchema?: JsonObject }>
  supportsBranchPreview: boolean
}

// ---- Inside a reducer ----------------------------------------------------------------------------

export type ReducerTx = import('@chronolog/peer-session/reducer-types').ReducerTx
export type ReducerContext = import('@chronolog/peer-session/reducer-types').ReducerContext
/** a part of a write */
export type FactUpdate = { topic: string, input: { command?: string, arguments?: Record<string, unknown>, [key: string]: unknown } | null | undefined }
/** The write a reducer folds, its payload as `P`. */
export type OsTx<P = Record<string, unknown>> = Omit<import('chronolog/reducer').ReducerTx, 'payload' | 'updates' | 'updateIndex'> & { payload: P, updates: readonly FactUpdate[], updateIndex: number }
/** what a kept command answered, and its write */
export type WriteResult<T> = Readonly<{ factId: string, operationId: string, authorHex: string, timeMs: number, result: T }>
/**
 * What a reducer reads besides its state: its configuration as `C`, other topics' states and queries
 * as the caller names them.
 */
export type OsContext<C = unknown> = Omit<ReducerContext, 'config' | 'topic' | 'query' | 'results' | 'resultOf'> & { config: C,
   topic<T = unknown>(name: string): T | undefined, query<T = unknown>(topic: string, input?: unknown): T,
   results<T = unknown>(): readonly WriteResult<T>[] | null, resultOf<T = unknown>(updateIndex: number): T | null }
/** A row of another domain that a program asks for (shown-rows.ts). `domain` is as its caller names it, a bytes step of the path `{ hex }`. */
export interface WantedRow { domain: string, path: readonly (string | number | { hex: string })[] }
export type Refusal = { ok: false, code: string, detail?: string }
export type TopicEvent = { type?: string, payload?: Record<string, unknown> }

export {}
