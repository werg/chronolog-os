// SPDX-License-Identifier: MIT
// The data shapes several modules share, as JSDoc types only: this module exports nothing at run time.
// A shape one module owns is a typedef in that module; Chronolog's own types come from
// @chronolog/peer-session and are never restated here.

/** @typedef {import('@chronolog/peer-session').LogApplicationSession} Session */
/** @typedef {import('@chronolog/peer-session').LogSession} LogSession the log under a session (`app.session`) */
/** @typedef {import('@chronolog/peer-session').LogBranch} LogBranch */
/** @typedef {import('@chronolog/peer-session').LogTopicUpdate} LogTopicUpdate */
/** @typedef {import('@chronolog/peer-session').LogSubmission} LogSubmission */
/** @typedef {import('@chronolog/peer-session').LogOperation} LogOperation */
/** @typedef {import('@chronolog/peer-session').LogMaterialized} LogMaterialized */
/** @typedef {import('@chronolog/peer-session').LogBranchOutcome} LogBranchOutcome */
/** @typedef {import('@chronolog/peer-session').LogBranchSubmitResult} LogBranchSubmitResult */
/** @typedef {import('@chronolog/peer-session').BindTopicParams} BindTopicParams */
/** @typedef {import('@chronolog/peer-session/kernel').ContentAddressedStore} Cas */
/** @typedef {Pick<Cas, 'getRaw'>} CasSource where missing nodes are copied from; each is checked against its hash */
/** @typedef {import('@chronolog/peer-session/kernel').JsonValue} JsonValue */
/** @typedef {Readonly<{ [key: string]: JsonValue }>} JsonObject */

// ---- The application an OS helper runs on --------------------------------------------------------

/**
 * What can answer a topic's queries: a session, a branch or a read view. The answer is the topic
 * program's own, so the caller names its shape (a cast) at the read.
 * @typedef {{ query(topic: string, input?: unknown): Promise<unknown> }} TopicReader
 */
/**
 * A write an OS helper submits. A log finds the domain by the topics; the name is for an application that routes by it.
 * @typedef {LogSubmission & { domain?: string }} OsSubmission
 */
/**
 * What `submit` gives back: a session's handle on a stored write, or a branch's answer at once
 * (`materialized` tells them apart).
 * @typedef {(LogOperation & { accepted?: undefined, outcomes?: undefined }) |
 *   (LogBranchSubmitResult & { operationId?: undefined, materialized?: undefined, finalized?: undefined })} Submitted
 */
/**
 * The parts of the log under a session the OS helpers use, each checked before use.
 * @typedef {Partial<Pick<LogSession, 'authority' | 'identity' | 'domains' | 'domainOfTopic' | 'bindTopic' | 'bindTopics' |
 *   'fetchContent' | 'nextAuthorTime' | 'publishAttestations' | 'interruptedFolds' | 'knownFact'>> & { genesis?: Session['genesis'] }} OsLog
 */
/**
 * The application an OS helper reads, runs and writes on. A `Session` is one. So is a `LogBranch` (it
 * has no `sync`: its writes answer at once) and a page's attachment, which may lack more: what is
 * optional here is checked before it is used.
 * @typedef {TopicReader & { submit(submission: OsSubmission): Promise<Submitted> } &
 *   Partial<Pick<Session, 'sync' | 'caughtUp' | 'publicKeyHex' | 'logId' | 'applicationId' | 'genesis' | 'cas' | 'isReader' |
 *     'members' | 'operations' | 'status' |
 *     'onChange' | 'prefetch' | 'prefetchWasiDescriptor' | 'warmCompute'>> &
 *   { session?: OsLog, content?: Pick<Session['content'], 'get'> & Partial<Pick<Session['content'], 'visibilityFor'>>, simulate?: Session['simulate'] | LogBranch['simulate'],
 *     scopeOperationId?(operationId: string): string, stoppedCommands?(): Promise<readonly import('./stopped.mjs').StoppedCommand[]> }} OsApp
 *   `scopeOperationId`: how an attachment's store names a local id. `stoppedCommands`: asks the session
 *   an attachment is served from, which holds the command the page stopped at, to describe it
 */

// ---- Content and packages ------------------------------------------------------------------------

/** @typedef {string} CasRef a content reference, `cas:sha256-<64 hex>` */
/**
 * A program's own caps, within the OS's (`tool.limits` of a package).
 * @typedef {object} ProgramLimits
 * @property {number} [maxMemoryBytes] a multiple of 64 KiB
 * @property {number} [maxFuel]
 */
/** @typedef {Record<string, CasRef>} PackageRefs packages by the name they mount under (`/pkg/<name>`) */
/**
 * A job build: how an OS starts a terminal program as a process (`config.jobs[name]`).
 * @typedef {object} JobSpec
 * @property {CasRef} descriptor
 * @property {readonly string[]} [argv] in place of the command name (a launcher's)
 * @property {Readonly<Record<string, string>>} [env] the program's own environment, under the account's
 * @property {number} [maxFuel] per input
 * @property {readonly string[]} [effects] what it may ask of the device (`tty`, `http`, `compute`, …)
 * @property {Readonly<PackageRefs>} [packages]
 */
/** @typedef {Record<string, CasRef | JobSpec>} JobMap jobs by command; a bare ref is `{ descriptor }` */

// ---- The drive (`chronolog/vfs`) -----------------------------------------------------------------

/**
 * An entry of the drive, as `stat`, `readdir` and `tree` answer it. A file's bytes are its pages
 * (`pageRoot`) or, stored by reference, one blob (`ref`).
 * @typedef {object} VfsEntry
 * @property {'file' | 'dir' | 'symlink'} kind
 * @property {string} path
 * @property {number} ino
 * @property {number} mode
 * @property {number} version
 * @property {number} [size]
 * @property {CasRef | null} [pageRoot]
 * @property {number} [pageSize]
 * @property {CasRef} [ref]
 * @property {string} [target] a symlink's
 * @property {string} [opId] the write that made this content
 * @property {string} [createdBy]
 * @property {string} [updatedBy]
 * @property {number} [createdAtMs]
 * @property {number} [updatedAtMs]
 * @property {string} [conflictOf] the path this copy conflicts with
 */
/**
 * The drive's answer to `readRange`: `text` when asked for `utf8`, else `base64`. A file stored by
 * reference gives neither, only its `ref` (`readDriveRange` reads the blob).
 * @typedef {object} VfsRange
 * @property {number} size the whole file's
 * @property {number} offset
 * @property {number} length
 * @property {number} version
 * @property {CasRef | null} pageRoot
 * @property {CasRef | null} [ref]
 * @property {string} [base64]
 * @property {string} [text]
 */
/** @typedef {{ path?: string, offset?: number, length?: number, encoding?: 'utf8' | 'text' | 'base64' }} VfsRangeRequest */
/** @typedef {{ format?: string, treeRoot: CasRef | null, nextIno?: number }} VfsState */
/** @typedef {{ topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }} CommandUpdate a named command as a part of a write */
/** @typedef {{ command: string, arguments: Record<string, unknown> }} StagedCommand a command a run or process left for another topic to apply */
/**
 * What a write left for its own fact to apply: drive commands. `opId` names that write.
 * @typedef {{ opId: string, commands: readonly StagedCommand[], topics?: readonly string[] }} DriveOutput
 */
/** @typedef {{ opId: string, topics: Record<string, readonly StagedCommand[]> }} StagedWrites the same for other topics */

// ---- Processes (`chronolog/proc-tree`) -----------------------------------------------------------

/** @typedef {'running' | 'ready' | 'yielded' | 'waiting' | 'exited' | 'killed'} ProcStatus `running` at step 0: started, no quantum run yet */
/** @typedef {'quantum' | 'stdin' | 'input' | 'child' | 'pipe' | 'http' | `http:${string}`} ProcWaitReason */
/** @typedef {'owner' | 'writers' | 'members' | 'admins' | 'anyone' | { principals: readonly string[] }} PermissionRule */
/** @typedef {{ compute: PermissionRule, deliver: PermissionRule, signal: PermissionRule, fork: PermissionRule }} ProcPermissions */
/** @typedef {{ vfsAllow?: readonly string[], topicWrites?: readonly string[], fuelBudget?: number }} ProcCapabilities a missing field is unrestricted */
/** @typedef {{ cols: number, rows: number, raw?: boolean, echo?: boolean, blockingStdin?: boolean }} Tty */
/** @typedef {{ cols: number, rows: number }} TtySize */
/**
 * @typedef {object} ProcHalt when a process's step ends, and what it may spend
 * @property {'quantum' | 'runToCompletion'} [mode]
 * @property {'lifetime' | 'per-transition'} [fuelPolicy]
 * @property {number} [maxFuel]
 * @property {number} [quantumFuel]
 * @property {'checkpoint' | 'abort'} [onSuspend]
 */
/** @typedef {{ id: string, method?: string, url?: string, also?: string[], headers?: Record<string, string>, body?: string }} ProcHttpRequest */
/** @typedef {{ format?: string, request?: ProcHttpRequest | null, [key: string]: unknown }} ProcFrame what the program last drew or asked, in its own format */
/**
 * One delivery a process has not read yet.
 * @typedef {object} ProcInboxItem
 * @property {'stdin' | 'message' | 'signal' | 'http' | 'timer' | 'child' | 'output'} kind
 * @property {string} [data]
 * @property {string} [signal]
 * @property {number} [signo]
 * @property {string} [requestId]
 * @property {number} [pid] a child's, in the parent's numbering
 * @property {number} [status]
 * @property {number} [fd]
 * @property {string} [author]
 * @property {string} [opId]
 * @property {number} [timestampMs]
 * @property {number} [deadlineMs]
 */
/**
 * One remembered step: a checkpoint a fork may start from. A `history: 'refs'` query leaves out what
 * the terminal showed (`stdout`, `frame`).
 * @typedef {object} ProcStep
 * @property {number} step
 * @property {string} [stepId] the write that ran it
 * @property {CasRef | null} [checkpointRoot]
 * @property {CasRef | null} [ramRoot]
 * @property {number} [timeMs]
 * @property {string} [stdout]
 * @property {ProcFrame | null} [frame]
 */
/** @typedef {{ stepId: string, incarnation: number, checkpointRoot: CasRef, reason: string, wakeAtMs: number | null }} PendingContinuation */
/**
 * A process as the tree keeps it (`{ query: 'get' }`, a value of `procs`).
 * @typedef {object} ProcRecord
 * @property {string} pid
 * @property {string | null} parentPid
 * @property {string[]} children
 * @property {string} owner the account (or key) that started it
 * @property {string} ownerKey
 * @property {CasRef} descriptorRef
 * @property {CasRef | null} programRef
 * @property {'resident' | 'ephemeral'} lifecycle
 * @property {Required<ProcHalt>} halt
 * @property {ProcCapabilities} capabilities
 * @property {PackageRefs} [packages]
 * @property {ProcPermissions} permissions
 * @property {string} entry
 * @property {boolean} wasi
 * @property {unknown[]} args the entry's arguments
 * @property {string[]} argv
 * @property {Record<string, string>} env
 * @property {string} cwd
 * @property {Tty | null} tty
 * @property {ProcStatus} status
 * @property {ProcWaitReason | null} waitReason
 * @property {number | null} [waitPid] with `child`: the child it waits for
 * @property {ProcHttpRequest | null} httpRequest
 * @property {string} fuelUsed a decimal count
 * @property {string | null} [vmgenid] the fork generation id `chronolog/proc-tree` gives each branch
 * @property {number[]} openFds
 * @property {number} incarnation one more in each fork
 * @property {number} step
 * @property {CasRef | null} checkpointRoot
 * @property {CasRef | null} ramRoot
 * @property {ProcStep[]} stepHistory
 * @property {number} [savedStep] its last step that wrote files
 * @property {PendingContinuation | null} pendingContinuation what the next step must name (its fence)
 * @property {ProcInboxItem[]} inbox
 * @property {string} stdout all it printed, or the end of it: then `stdoutBytes` is the whole length (run-output.mjs `followOutput`)
 * @property {number} [stdoutBytes]
 * @property {string} stdoutDelta what the write `deltaOp` added, or the end of it: then `stdoutDeltaBytes` is the whole length
 * @property {number} [stdoutDeltaBytes]
 * @property {CasRef} [stdoutDeltaRef] and this the bytes, of its last step that was cut (`readStepOutput`)
 * @property {string} [deltaOp]
 * @property {string} stderr
 * @property {number} [stderrBytes]
 * @property {ProcFrame | null} frame
 * @property {unknown} resultValue
 * @property {number | null} exitCode
 * @property {number | null} [signal] the signal that ended it
 * @property {string | null} lastSignal
 * @property {string} [lastInput] the write that last typed into it
 * @property {number | null} nextDeadlineMs
 * @property {string} stateRoot
 * @property {number} createdAtMs
 * @property {number} lastTimeMs
 * @property {string} [command] set on a child the job started: the package command it runs
 * @property {string} [group] that child's job
 * @property {number} [guestPid]
 * @property {boolean} [sharedTemplate] booted by an administrator as a template (proc-tree-topic.mjs)
 * @property {{ path: string, digest: string }} [fileGuard] the file an interaction may write, as it was at launch
 * @property {unknown[]} [kernelRuns] the notebook runs' ledger (kernel-runs.mjs)
 */
/** @typedef {Partial<ProcRecord>} ProcView a record, or the part of one an inspector is shown */
/** @typedef {Record<string, ProcRecord>} ProcMap */
/**
 * A process tree's state: its `list` answer, and what the last command left to apply.
 * @typedef {object} ProcTreeState
 * @property {string} [format]
 * @property {string} [drive]
 * @property {ProcMap} procs
 * @property {string[]} [order]
 * @property {DriveOutput | null} [driveOutput]
 * @property {StagedWrites | null} [staged]
 */
/** @typedef {{ incarnation?: number, expectedCheckpointRoot?: CasRef, consumedStepId?: string }} ProcFence */
/** @typedef {{ stateRoot: string, incarnation: number }} ExpectedProcess the exact process state a delivery was made for */

// ---- Runs of an OS (`os/<name>`) -----------------------------------------------------------------

/** @typedef {{ user: string, uid: number }} OsAccount */
/** @typedef {Record<string, OsAccount>} OsAccounts by principal */
/** @typedef {{ maxFuel?: number, writes?: readonly string[], env?: Record<string, string> }} OsPolicy */
/**
 * A package installed on an OS.
 * @typedef {object} OsPackage
 * @property {CasRef} ref
 * @property {string} [description]
 * @property {JsonObject} [schema]
 * @property {CasRef} [job] its job build's descriptor
 * @property {string} [addedBy]
 * @property {number} [addedAtMs]
 * @property {string} [sudo] the approved request a root run installed it under
 * @property {readonly string[]} [requiredBy] the packages that need it, `*` for whoever asked for it; absent: asked for (package-needs.mjs)
 */
/**
 * An OS topic's state.
 * @typedef {object} OsState
 * @property {string} format
 * @property {string} drive
 * @property {OsAccounts} accounts
 * @property {number} nextUid
 * @property {Record<string, OsPackage>} packages
 * @property {OsPolicy} [policy]
 * @property {number} [envRevision]
 * @property {string} [migration]
 * @property {DriveOutput | null} driveOutput
 * @property {StagedWrites | null} staged
 * @property {{ opId: string, sudo: string, user: string, command: RanCommand }} [root]
 */
/**
 * The configuration an OS topic is bound with (`osTopicConfig`).
 * @typedef {object} OsConfig
 * @property {{ descriptors: readonly CasRef[] }} [derive]
 * @property {number} [results]
 * @property {number} [maxFuel]
 * @property {readonly OsOwner[]} [owners]
 * @property {'claimed'} [accounts]
 * @property {'generated' | 'allow'} [anonymousNames]
 * @property {string} [sudo]
 * @property {JobMap} [jobs]
 * @property {string} [procs]
 * @property {string} [image]
 * @property {CasRef} [osImage]
 * @property {JsonObject | null} [chronologFs]
 */
/** @typedef {{ account: string, key?: undefined } | { key: string, account?: undefined }} OsOwner */
/**
 * What a run executes: a shell line (`cmd`) or a program and its arguments (`argv`).
 * @typedef {object} RunCommand
 * @property {string} [cmd]
 * @property {readonly string[]} [argv]
 * @property {string} [stdin]
 * @property {string} [stdinBase64]
 * @property {string} [cwd]
 * @property {Record<string, string>} [env]
 * @property {string} [name] the account name to take
 */
/** @typedef {{ cmd?: string, argv?: readonly string[], cwd?: string }} RanCommand */
/**
 * What a run found at a drive path it looked up, by content.
 * @typedef {{ kind: string, contentRef: CasRef | null, size: number, target?: string }} DriveRead
 */
/** @typedef {{ stdout?: { ref: CasRef, size: number }, stderr?: { ref: CasRef, size: number } }} BinaryOutput the bytes are under `ref`: `app.content.get(ref.slice('cas:sha256-'.length))` */
/**
 * What a command left when it ended. `exitCode` is null for a job, which goes on as a process.
 * @typedef {object} RunResult
 * @property {number | null} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {CasRef} [stdoutRef] a stream too large to keep inline, as a blob
 * @property {CasRef} [stderrRef]
 * @property {BinaryOutput} [binary] the streams that are not text: `stdout` / `stderr` then say so
 * @property {string} cwd
 * @property {string} user
 * @property {RunUsage | null} usage
 * @property {Record<string, DriveRead | null>} [reads] the drive paths it looked up
 * @property {number | true} [readsOver] how many, when they were too many to keep; true: too many to count
 * @property {{ topic: string, pid: string }} [job] the process an `exec` started
 */
/**
 * What a run spent, by Chronolog's counters (its `UsageVector`).
 * @typedef {Readonly<Record<'wasmOps' | 'jsTicks' | 'sqlSteps' | 'pageReads' | 'pageWrites' | 'casBytes' | 'bytesHashed' | 'sigVerifies', number>>} RunUsage
 */
/**
 * A run's record, as the OS topic answers it.
 * @typedef {object} RunRecord
 * @property {string} opId
 * @property {string} principal
 * @property {string} user
 * @property {RanCommand} command
 * @property {string} [sudo]
 * @property {readonly string[]} [wrote] the drive paths it wrote
 * @property {RunResult} result
 */
/** @typedef {RunRecord & { factId: string, operationId: string, timeMs: number }} KeptRun a record the topic keeps, with its write's ids */
/**
 * What `runOnOs` answers: `result` is null for a run that was refused (`code` says why) or, with
 * `wait: false`, is still queued.
 * @typedef {object} OsRun
 * @property {string} operationId
 * @property {RunResult | null} [result]
 * @property {readonly string[]} [wrote] the drive paths the run's write stored; absent when it was only simulated
 * @property {string} [code]
 * @property {boolean} ephemeral it was only simulated: nothing was written
 * @property {boolean} modified
 * @property {boolean} [queued]
 * @property {Submitted} [operation]
 */
/** @typedef {Pick<OsState, 'format' | 'drive' | 'accounts' | 'packages'> & { results: KeptRun[] }} OsSummary what an OS topic answers to `null` */
/** @typedef {{ topic: string, descriptor: CasRef, shellRef: CasRef | null, state: OsSummary }} BoundOs what `createOs` answers */
/**
 * What an OS offers a person or an agent (`{ query: 'describe' }`).
 * @typedef {object} OsDescription
 * @property {string} format
 * @property {string} kind
 * @property {string} profile
 * @property {string} runtime
 * @property {string} drive
 * @property {string[]} capabilities
 * @property {string[]} builtins the shell's own commands
 * @property {{ name: string, ref: CasRef, description: string | null, schema: JsonObject | null }[]} packages
 * @property {Record<string, { description: string, inputSchema?: JsonObject }>} commands
 * @property {boolean} supportsBranchPreview
 */

// ---- Inside a reducer ----------------------------------------------------------------------------

/** @typedef {import('@chronolog/peer-session/reducer-types').ReducerTx} ReducerTx */
/** @typedef {import('@chronolog/peer-session/reducer-types').ReducerContext} ReducerContext */
/** @typedef {{ topic: string, input?: { command?: string, arguments?: Record<string, unknown>, [key: string]: unknown } | null }} FactUpdate a part of a write */
/**
 * The write a reducer folds, its payload as `P`.
 * @template [P=Record<string, unknown>]
 * @typedef {Omit<ReducerTx, 'payload' | 'updates' | 'updateIndex'> & { payload: P, updates: readonly FactUpdate[], updateIndex: number }} OsTx
 */
/**
 * @template T
 * @typedef {Readonly<{ factId: string, operationId: string, authorHex: string, timeMs: number, result: T }>} WriteResult what a kept command answered, and its write
 */
/**
 * What a reducer reads besides its state: its configuration as `C`, other topics' states and queries
 * as the caller names them.
 * @template [C=unknown]
 * @typedef {Omit<ReducerContext, 'config' | 'views' | 'topic' | 'query' | 'can' | 'results' | 'resultOf' | 'importLocalView'> & { config: C, views: unknown,
 *   topic<T = unknown>(name: string): T | undefined, query<T = unknown>(topic: string, input?: unknown): T,
 *   can(capability: string, actor?: string): boolean, results<T = unknown>(): readonly WriteResult<T>[] | null, resultOf<T = unknown>(updateIndex: number): T | null,
 *   importLocalView<T = unknown>(domain: string, viewName: string, key: string): T | undefined }} OsContext
 */
/** @typedef {{ ok: false, code: string, detail?: string }} Refusal */
/** @typedef {{ type?: string, payload?: Record<string, unknown> }} TopicEvent */

export {}
