// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { UPDATE_FLAG } from './mutation-ledger.mjs'
import { verifyMutations } from './mutation-runner.mjs'

const native = 'experiments/linux-reentry/kernel-'
const host = native + 'auto-host.mjs'
const topic = native + 'reentry-topic.mjs'
const receipt = native + 'reentry-receipt.mjs'
const scheduler = 'packages/wasm-os/src/proc-tree.mjs'
const osTopic = 'packages/wasm-os/src/os-topic.mjs'
const accounts = 'packages/wasm-os/src/accounts.mjs'
const osBrowser = 'packages/wasm-os/src/os-browser.mjs'
const procTopic = 'packages/wasm-os/src/proc-tree-topic.mjs'
const stagedTopic = 'packages/wasm-os/src/staged-topic.mjs'
const services = 'packages/wasm-os/src/os-services-topic.mjs'
const packageCheck = 'scripts/check-wasm-os-package.mjs'
const hardening = 'tests/os-hardening.test.mjs'
const optimisticOsRun = ['tests/optimistic-os.test.mjs', 'runOnOs signs the run alone with the OS\'s write capability, submits a writing command at once, and submits a read-only one that wrote under its simulation\'s id and time']
const submitFirstRun = ['tests/image-cache.test.mjs', 'runOnOs submits a writing command at once and its write signs the run alone; a read-only one stays a simulation']
const sudoTest = 'tests/sudo-consensus.test.mjs'
const autoport = 'packages/nix-autoport/'
const autoportTest = 'tests/nix-autoport.test.mjs'
const emport = 'scripts/desktop-apps/emport/capture.mjs'
const notebook = 'packages/wasm-os/src/notebook-kernel.mjs'
const procCoprocessor = 'packages/wasm-os/src/proc-coprocessor.mjs'
const procInteractions = 'packages/wasm-os/src/proc-interactions.mjs'
const notebookOutputs = 'packages/wasm-os/src/notebook-outputs.mjs'
const kernelDriver = 'packages/wasm-os/src/chronolog_kernel.py'
const notebookPreview = 'scripts/desktop-apps/notebook-preview.mjs'
const timeline = 'packages/wasm-os/src/timeline.mjs'
// The pinned Chronolog's derivation table, where a trusting replica takes a claim instead of
// running a derivation. The bundle's chunk name changes with the pin, so find it by its code.
const peerSession = 'node_modules/@chronolog/peer-session'
const trustBranch = '} else if (policy.mode !== "execute") {'
const trustChunk = (() => {
  const dir = join(peerSession, 'chunks')
  const found = readdirSync(resolve(import.meta.dirname, '..', dir))
    .filter(name => readFileSync(resolve(import.meta.dirname, '..', dir, name), 'utf8').includes(trustBranch))
  if (found.length !== 1) throw new Error('Expected one pinned chunk with the trust branch, found ' + found.length)
  return join(dir, found[0])
})()
const lazyTest = ['tests/lazy-replicas.test.mjs',
  'a replica with no window open folds notebook runs, a terminal command and a job without running or fetching them, and runs a cell only when it acts']
const conflictTest = 'tests/conflict-markers.test.mjs'
const conflictMarkers = 'scripts/check-conflict-markers.mjs'
export const sites = [
  ['tests/optimistic-os.test.mjs', 'native command receipts use the binding scope while retries keep the local ID', osBrowser, [
    ["&& receipt.operationId !== receiptId) {", "&& false) {", 'never attribute another binding’s output to a local command'],
  ]],
  ['tests/http.test.mjs', 'a failed receipt scan cannot dispatch a request or report an empty queue', 'packages/wasm-os/src/http.mjs', [
    ["queryOptionalTopic(app, driveTopic, { query: 'readdir', arguments: { path } })", "queryOptionalTopic(app, driveTopic, { query: 'readdir', arguments: { path } }).catch(() => null)", 'a failed receipt scan must remain visible'],
  ]],
  ['tests/sandbox-sdk.test.mjs', 'uncertain sandbox writes expose the same retry id at every stage', 'packages/wasm-os/src/operation.mjs', [
    ["throw operationError(error, operationId, 'submit')", 'throw error', 'a lost response retains the submitted operation id'],
  ]],
  ['tests/proc-interactions.test.mjs', 'template discovery only treats an absent binding as a cold start', 'packages/wasm-os/src/operation.mjs', [
    ["if (error?.message === 'SESSION_TOPIC_NOT_QUERYABLE:' + topic || error?.message === 'UNKNOWN_TOPIC:' + topic) return null", 'return null', 'a failed read must not launch a duplicate template'],
  ]],
  ['tests/proc-interactions.test.mjs', 'only a refused template fork can trigger a cold notebook launch', notebook, [
    ["if (fromTemplate && error?.code === 'kernel:refused' &&", "if (false &&", 'a refused template fork must cold start'],
    ["if (fromTemplate && error?.code === 'kernel:refused' &&", "if (fromTemplate &&", 'a failed child read must not retry a committed fork'],
  ]],
  ['tests/proc-interactions.test.mjs', 'an aborted kernel launch does not touch the template or submit a preview', notebook, [
    ['    if (signal?.aborted) throw interrupted()\n    const activeTplPid', '    const activeTplPid', 'an abandoned launch must skip template reads'],
  ]],
  ['tests/proc-interactions.test.mjs', 'incomplete notebook preview cannot authorize a multi-update fork', notebook, [
    ['outcomes.length !== updates.length || deniedAt >= 0', 'deniedAt >= 0', 'a partial preview must not be signed'],
  ]],
  [hardening, 'only an administrator boots a shared tpl-* template, from its own start, and only it carries the template mark', procTopic, [
    ["if (!ctx.can('administrator', tx.author)) return refuse('template_admin_required')", '', 'a writer must not occupy a shared template PID'],
    ["if (TEMPLATE_SEEDS.some(key => tx.payload[key] !== undefined && tx.payload[key] !== null)) return refuse('template_seeded')", '',
      'a template must boot from its program, not from supplied output or state'],
    ["if (child && Object.hasOwn(child, 'sharedTemplate')) {", 'if (false) {', 'a fork must not inherit the template mark'],
  ]],
  ['tests/proc-interactions.test.mjs', 'findWarmProcessTemplate discovers warm templates for any program on demand and warmTemplateForkUpdates appends caller updates', 'packages/wasm-os/src/proc-templates.mjs', [
    ['if (shared && proc.sharedTemplate !== true) return false', '', 'a template that is not the one booted for this launch must not be forked (unmarked)'],
    ['if (profile && !templateProfileMatches(proc, profile)) return false', '', 'a template that is not the one booted for this launch must not be forked (argv)'],
  ]],
  ['tests/proc-interactions.test.mjs', 'template warm-up never approves a process it did not boot, and a refused seed launches cold', notebook, [
    ["          // Only an administrator boots a shared template: anyone else starts a kernel cold.\n          if (error?.reason !== 'proc:template_admin_required') throw error", '          throw error', 'a refused template seed must launch the kernel cold'],
  ]],
  ['tests/proc-interactions.test.mjs', 'prewarm reports only the process observed after permission reconciliation', 'packages/wasm-os/src/proc-templates.mjs', [
    ['return isClean(proc) && sameTemplatePermissions(proc.permissions, permissions)', 'return true', 'a stale template must not be reported as reused'],
  ]],
  ['tests/core-npm.test.mjs', 'distribution retains only the consumer-tested bytes and rejects a partial or changed set', packageCheck, [
    ["'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')", 'integrity', 'refuse a changed archive'],
  ]],
  [conflictTest, 'a conflict hunk is refused in code and in Markdown, and a bare separator outside Markdown', conflictMarkers, [
    ["    if (markdown && line === '=======') return\n", "    if (line === '=======') return\n", 'a bare separator outside Markdown is a conflict'],
    ['const MARKER = /^(?:<<<<<<< |=======$|>>>>>>> )/u', 'const MARKER = /^(?:<<<<<<< |=======$)/u', 'a closing marker is a conflict'],
  ]],
  ['tests/install-built.test.mjs', 'install exactly the reviewed /mnt bytes as a public WASI package in one fact',
    'packages/wasm-os/src/install-built.mjs', [
      // The guard's module test has no mutation: the instrumenter refuses every module
      // other than wasi_ext that could carry a POSIX import name, so a change is equivalent.
      ["i.module === 'wasi_ext' && POSIX_WASI_EXT_IMPORTS.includes(i.name)", "i.module === 'wasi_ext'", 'only the POSIX process imports are admitted'],
    ]],
  ['tests/install-built.test.mjs', 'install a module larger than a run records inline, which the drive keeps by reference',
    'packages/wasm-os/src/install-built.mjs', [
      ["(!stat.pageRoot && typeof stat.ref !== 'string')", '!stat.pageRoot', 'a module stored by reference must install'],
    ]],
  ['tests/notebook-kernel.test.mjs', 'a cell over budget or ending the process commits nothing; the kernel keeps its checkpoint', 'packages/wasm-os/src/notebook-kernel.mjs', [
    ["(proc?.status === 'yielded' && !spentQuantum(proc))", "proc?.status === 'yielded'", 'a cell that does not finish is refused and commits nothing'],
  ]],
  ['tests/runaway-interrupt.test.mjs', 'a runaway job is sliced by fuel, and Ctrl-C at its terminal ends it at the next boundary', 'packages/wasm-os/src/os-topic.mjs', [
    ['quantumFuel: Math.min(maxFuel, JOB_SLICE_FUEL)', 'quantumFuel: maxFuel', 'a job step ends before its whole fuel'],
  ]],
  ['tests/runaway-interrupt.test.mjs', 'a runaway job is sliced by fuel, and Ctrl-C at its terminal ends it at the next boundary', 'scripts/build-job-programs.mjs', [
    ["allowWasi: true, polls: 'io+fuel',", "allowWasi: true, polls: 'io',", 'a job program also stops after its quantum of fuel'],
  ]],
  ['tests/reproducible-wasi.test.mjs', 'two builders must supply identical complete WASI command sets', 'scripts/verify-wasi-builds.mjs', [
    ["!(i.module === 'wasi_ext' && POSIX_WASI_EXT_IMPORTS.includes(i.name))", "!(i.module === 'wasi_ext')", 'a command imports only the wasi_ext calls the OS binds'],
  ]],
  ['tests/install-built.test.mjs', 'install-built admits standardized exceptions only with an explicit OS profile and private tags',
    'packages/wasm-os/src/install-built.mjs', [
      ['exceptions === WASI_PROC_V3_EXCEPTIONS_V1 ? lowerWasmExceptions(bytes) : bytes', 'lowerWasmExceptions(bytes)', 'default profile rejects exceptions'],
    ]],
  ['tests/shell-large-files.test.mjs', 'shell commands write and read 300 KB and 5 MB files, the same on every replica', 'packages/wasm-os/src/drive-read.mjs', [
    ["  if (!res || res.pageRoot || typeof res.ref !== 'string' || !REF.test(res.ref)) return res\n",
      "  if (!res || res.pageRoot || typeof res.ref !== 'string' || !REF.test(res.ref) || true) return res\n",
      'a file stored by reference reads on the host'],
    ["  if (bytes.byteLength !== res.size) throw new Error('OS_DRIVE_BLOB_SIZE_MISMATCH')\n", '', 'a size that differs from the blob is refused'],
  ]],
  ['tests/shell-large-files.test.mjs', 'readDriveFile reads a paged or by-reference file whole and refuses one that is not what was expected', 'packages/wasm-os/src/drive-read.mjs', [
    ['(want.version !== undefined && (', '(false && (', 'a file rewritten at the same size since its stat is refused'],
    ['  await readPart(0)\n  const rest = []\n', '  const rest = [0]\n', 'its blob is fetched once for all parts'],
  ]],
  ['tests/shell-large-files.test.mjs', 'shell commands write and read 300 KB and 5 MB files, the same on every replica', osBrowser, [
    ["    streams[stream] = TEXT_DECODER.decode(await app.content.get(ref.slice('cas:sha256-'.length)))\n", '', 'a large stdout reads back'],
  ]],
  ['tests/shell-large-files.test.mjs', 'shell commands write and read 300 KB and 5 MB files, the same on every replica', osTopic, [
    ["    ...(typeof out.stdoutRef === 'string' ? { stdoutRef: out.stdoutRef } : {}),\n", '', 'a large stdout reads back'],
  ]],
  ['tests/wasm-os.test.mjs', 'a reopened session reuses the shell its store already holds and stores only what is missing', osBrowser, [
    ['if (await holdsDag(cas, hash)) return', 'if (false) return', 'a reopened session does not store the shell again'],
    ['return (await Promise.all(node.links.map(link => holdsDag(cas, link)))).every(Boolean)', 'return true', 'a shell missing a chunk is stored again'],
  ]],
  ['tests/wizer-snapshot.test.mjs', 'initialization is metered and implicit starts cannot run during admission',
    'tests/wizer-snapshot-fixture.mjs', [
      ['fuel.value = BigInt(maxFuel) * OPS_PER_FUEL', 'fuel.value = BigInt(maxFuel) * OPS_PER_FUEL * 2n', 'init cannot overspend its fuel'],
    ]],
  ['tests/wizer-snapshot.test.mjs', 'capture rejects shared memory and init changes outside the restorable state',
    'tests/wizer-snapshot-fixture.mjs', [
      ['before.some((v, j) => table.get(j) !== v)', 'false', 'table contents cannot be silently lost'],
    ]],
  ['tests/wizer-snapshot.test.mjs', 'warm admission rejects corrupted leaves and mismatched code before entry',
    'tests/wizer-snapshot-fixture.mjs', [
      ['computeCasHash(page.bytes) !== hash', 'false', 'corrupted page must not execute'],
      ['source?.wasmHash !== wasmHash', 'false', 'snapshot must agree with the compiled wasm hash'],
    ]],
  [autoportTest, 'validation admits a Preview 1 command and either exception form under its profile, and rejects SIMD, threads and scripts', autoport + 'convert.mjs', [
    ["kind === 'script' ? 'BIN_SCRIPT'", "false ? 'BIN_SCRIPT'", 'a script in bin/ is reported as a script'],
    ['else if (entry.sha256 !== sha256(bytes))', 'else if (false)', 'a changed binary no longer matches its recorded digest'],
    ["if (usesExceptions !== (entry.exceptions === 'wasm-eh-v1'))", 'if (false)', 'legacy try/catch needs the profile recorded too'],
    ['if (info.machine !== 243)', 'if (false)', 'an x86-64 ELF is refused'],
    ['if (!info.static)', 'if (false)', 'a dynamically linked ELF is refused'],
  ]],
  [autoportTest, 'check verdicts from real nixpkgs eval output and source scans', autoport + 'check.mjs', [
    ['if (posix) { if (!w.needs.some(', 'if (false) { if (!w.needs.some(',
      'a linked POSIX layer turns terminals and processes into needs'],
    ['if (hits.threads.count) w.blockers', 'if (false) w.blockers', 'threads block WASI'],
    ['if (wasi.go && !goWasip1) w.blockers', 'if (false) w.blockers', 'Go modules are not cross-compiled to wasip1'],
    ['if (wasi.go && !goWasip1) w.blockers', 'if (wasi.go) w.blockers', 'pure-Go modules convert directly to wasip1 when enabled'],
    ['if (scan.files === 0 && !wasi.rust && !wasi.go)', 'if (false)', 'cowsay is a Perl program'],
  ]],
  ['tests/nix-autoport-install.test.mjs', 'a release is trusted only from a trusted publisher with a quorum of signed matching rebuilds',
    'packages/wasm-os/src/release-trust.mjs', [
      ["if (!publishers.includes(release.publisher)) return", 'if (false) return', 'a release from an unlisted publisher is refused'],
      ["a.kind === 'build' && trusted.has(a.signer) &&", "a.kind === 'build' &&", 'only trusted builders who rebuilt the same recipe for the same runtime count'],
      ['a.drvRef === (release.drvRef ?? null) && ', '', 'only trusted builders who rebuilt the same recipe for the same runtime count'],
      ['a.runtime === release.runtime', 'true', 'only trusted builders who rebuilt the same recipe for the same runtime count'],
      ['if (rebuilt.size < quorum)', 'if (false)', 'a release without rebuilds is short of the quorum'],
    ]],
  ['tests/nix-autoport-install.test.mjs', 'a release is trusted only from a trusted publisher with a quorum of signed matching rebuilds',
    'packages/wasm-os/src/registry.mjs', [
      ['if (!verdict.ok) throw', 'if (false) throw', 'install refuses a release short of the rebuild quorum'],
    ]],
  ['tests/nix-autoport-install.test.mjs', 'a static rv64 release installs into the drive for reducer machines, never into the OS image',
    'packages/wasm-os/src/registry.mjs', [
      ["if (backendForRuntime(entry.runtime) !== 'wasi-proc-v3') throw", 'if (false) throw', 'root votes install OS packages; machine commands are drive files'],
    ]],
  ['tests/nix-autoport-install.test.mjs', 'a root install request refuses a release that any audit marked revoked, as a direct install does',
    'packages/wasm-os/src/registry.mjs', [
      ['REGISTRY_PACKAGE_NOT_FOUND:${pkgName}`)\n  if (releaseRevoked(entry))', 'REGISTRY_PACKAGE_NOT_FOUND:${pkgName}`)\n  if (entry.revoked)',
        'a member cannot ask the room to install a release an audit revoked'],
    ]],
  ['tests/interaction.test.mjs', 'replay processes restore isolated copies, validate traces and dispose interrupted probes',
    'packages/wasm-os/src/interaction.mjs', [
      ['checkpoint?.build !== build','false','foreign checkpoints must fail'],
      ['wanted !== value','false','recorded observations must match'],
      ['result?.rest !== true','false','trial boundaries require rest and isolation'],
      ['result.effects.length !== 0','false','trial boundaries require rest and isolation'],
      ['result.cost > maxCost - cost','false','one budget covers both replay branches'],
      ['signal?.throwIfAborted()\n    if (reverse','if (reverse','closed trials must not return evidence'],
    ]],
  ['tests/interaction.test.mjs', 'history admission checks every predecessor, intermediate result and total charge',
    'packages/wasm-os/src/interaction.mjs', [
      ['maxFuel:maxFuel - cost','maxFuel:maxFuel','all swaps share one budget'],
      ['result.leftOnly.exact !== expected','false','signed checkpoint must match'],
      ['prior && result.rightOnly.exact !== prior','false','adjacent swaps must agree on their shared result'],
    ]],
  ['tests/interaction.test.mjs', 'disposable order probes distinguish full state, projections and future behavior',
    'packages/wasm-os/src/interaction.mjs', [
      ['forward.exact === reverse.exact', 'equal.length > 0', 'visual agreement cannot authorize a different state'],
    ]],
  ['tests/interaction.test.mjs', 'speculative inputs require the same build and basis, rest, no effects and a live caller',
    'packages/wasm-os/src/interaction.mjs', [
      ['|| out.effects.length', '', 'effects and unfinished steps must stop speculation'],
      ['if (out.rest !== true)', 'if (false)', 'effects and unfinished steps must stop speculation'],
      ['signal?.throwIfAborted()\n  return { leftOnly', 'return { leftOnly', 'cancelled results must be discarded'],
      ['out.fuel > maxFuel - cost', 'false', 'aggregate fuel must be bounded'],
    ]],
  // A commutation profile only chooses which local proposal path runs. These
  // guards keep it from standing in for a profile of another build, from
  // rebasing past a pair that never commutes, and from learning a rule that
  // contradicts a sampled difference.
  ['tests/commutation.test.mjs', 'a profile can skip the local experiment or hold an input for review, and nothing else',
    'packages/wasm-os/src/interaction.mjs', [
      ['profile.build !== build ||\n', 'false ||\n', 'a profile for another build is ignored'],
      ["if (row?.outcome === 'never') return", 'if (false) return', 'never pairs go straight to review'],
      ["row?.outcome === 'conditional' && rowHolds(row.when, lo.index === hi.index, lo.args, hi.args)",
        "row?.outcome === 'conditional'", 'an unmet condition falls back to the live experiment'],
      ["if (step.decision === 'review') return", 'if (false) return', 'one pair that never commutes holds the input'],
    ]],
  ['tests/commutation.test.mjs', 'the profiler keeps the shortest follow-up, learns conditions and ignores refused inputs',
    'packages/wasm-os/src/interaction.mjs', [
      ['if (row.differ.some(([x, y]) => rowHolds(when, same, x, y))) return', 'if (false) return',
        'a condition never covers a differing sample'],
      ['follow:report.probes.slice(0, report.divergence)', 'follow:[]', 'the shortest distinguishing follow-up is kept'],
      ['if (!await valid(checkpoint, x) || !await valid(checkpoint, y))', 'if (false)', 'an input refused alone is not evidence'],
    ]],
  ['tests/env-convergence.test.mjs', 'environment operations preserve complete mount records and require a signed write',
    'packages/wasm-os/src/converge.mjs', [
      ['if (done.conflictRecorded)', 'if (false)', 'a conflict fact must never acknowledge installation'],
      ["if (typeof op.materialized !== 'function')", "if (false)", 'a preview must never acknowledge installation'],
    ]],
  // A computation longer than the settlement window must never be refused as late.
  ['tests/slow-derivation.test.mjs', 'a command that runs longer than the settlement window is accepted', osBrowser, [
    ["  attest = 'deferred',\n  wait = true,\n} = {}) {\n  const startedAtMs", "  attest = true,\n  wait = true,\n} = {}) {\n  const startedAtMs", 'a slow derivation must not be refused as late'],
  ]],
  ['tests/slow-derivation.test.mjs', 'a submit after a simulation longer than the window takes a fresh author time', 'packages/wasm-os/src/author-time.mjs', [
    ['return now - simulatedAtMs < slackMsOf(app, domain) / 2 ? simulatedAtMs : now', 'return simulatedAtMs', 'a stale simulation time must not be reused'],
  ]],
  // A new device's sync returns before its checkpoint is installed: the OS reads after caughtUp.
  ['tests/caught-up.test.mjs', 'a new device searches the registry only once its checkpoint is installed', 'packages/wasm-os/src/registry.mjs', [
    ["await registryApp.caughtUp()\n  return registryApp.query", "await registryApp.sync()\n  return registryApp.query", 'a read must wait for the checkpoint install'],
  ]],
  // Finality is an opt-in hook (registry claims); no OS operation may wait for it.
  ['tests/optimistic-os.test.mjs', 'installs, deferred commands, SQL writes and process steps complete on a log that never settles',
    'packages/wasm-os/src/converge.mjs', [
      ['const done = await observeOperation(op)', 'const done = await op.finalized()', 'an install must not wait for finality'],
    ]],
  ['tests/optimistic-os.test.mjs', 'installs, deferred commands, SQL writes and process steps complete on a log that never settles', osBrowser, [
    ['const result = observeOperation(op)', 'const result = op.finalized()', 'a deferred command must not wait for finality'],
  ]],
  [hardening, 'runOnOs by default runs a mutating command once, and a claims-only replica runs it zero times', osBrowser, [
    ["Promise.race([result, observeOperation(op, 'caughtUp', () => app.caughtUp()).then(() => result)])", 'app.caughtUp().then(() => result)',
      'the deferred command reports its result before uploading its execution claim'],
  ]],
  ['tests/optimistic-os.test.mjs', 'installs, deferred commands, SQL writes and process steps complete on a log that never settles',
    'packages/vm/src/db.mjs', [
      ['const mat = await observeOperation(op)', 'const mat = await op.finalized()', 'a SQL write must not wait for finality'],
    ]],
  ['tests/optimistic-os.test.mjs', 'installs, deferred commands, SQL writes and process steps complete on a log that never settles', scheduler, [
    ["not finality, answers.\n    await observeOperation(op, 'sync', () => app.sync())\n    const done = await observeOperation(op)", 'not finality, answers.\n    await app.sync()\n    const done = await op.finalized()', 'a process step must not wait for finality'],
  ]],
  ['tests/env-proc-driver.test.mjs', 'a watch wakes on provisional state, without a final read', scheduler, [
    ['const read = (target, input) => app.query(target, input)', 'const read = (target, input) => app.session.queryFinal(app.session.domainOfTopic(target), target, input).then(r => r.value)', 'a watch must not wait for a final read'],
  ]],
  ['tests/http.test.mjs', 'a delivery completes on a log that never settles; a refused delivery is sent again without a second fetch', 'packages/wasm-os/src/http.mjs', [
    ['const result = await observeOperation(op)', 'const result = await op.finalized()', 'a delivery must not wait for finality'],
    ['if (!row?.receipt) {', 'if (true) {', 'a refused delivery must not fetch again'],
  ]],
  ['tests/env-publish.test.mjs', 'a publish returns at once as pending and usable; a re-run continues its own write and the log confirms it',
    'packages/wasm-os/src/registry.mjs', [
      ["return pendingPublication(app, op, { topic, name, version, pkgRef: resolvedPkgRef, onSettled })",
        "const pending = await pendingPublication(app, op, { topic, name, version, pkgRef: resolvedPkgRef, onSettled }); await pending.settlement; return pending",
        'a publish must not wait for finality'],
    ]],
  ['tests/env-publish.test.mjs', 'two publishers racing for one name: the earlier claim in the log wins it on every replica, the other learns who took it',
    'packages/wasm-os/src/registry.mjs', [
      ["return { status: 'taken', by: winner?.publisher ?? null, release: releaseOf(winner), code }",
        "return { status: 'taken', by: null, release: releaseOf(winner), code }", 'the losing publisher must learn who took the name'],
    ]],
  ['tests/python-libs.test.mjs', 'putPythonLibrary locks loadable Wasm PIC members and rejects native wheels',
    'packages/wasm-os/src/python-libs.mjs', [
      ['!WebAssembly.validate(data)', 'false', 'invalid wheel binary must be refused'],
      ["!path.endsWith('.so')", 'false', 'invalid wheel binary must be refused'],
    ]],
  ['tests/wasi-porter-abi.test.mjs', 'packaged starter commands must pass the same ABI gate as ported tools',
    packageCheck, [
      ['validateWasiAbi(bytes,', 'void (bytes,', 'packaged command cannot bypass ABI validation'],
    ]],
  ['tests/wasi-porter-abi.test.mjs', 'wasi_ext imports require an explicit grant for the exact module and function',
    'scripts/validate-wasi-abi.mjs', [
      ['allow.includes(`${module}.${name}`)', 'true', 'wasi_ext must default to denied'],
    ]],
  ['tests/wasi-porter-abi.test.mjs', 'wasi-proc-v3 requires both exports and rejects unknown host capabilities',
    'scripts/validate-wasi-abi.mjs', [
      ["kind !== 'function' || !permitted", "kind !== 'function'", 'unexpected host import must fail'],
    ]],
  ['tests/native-replay.test.mjs', 'cold replay preserves bytes, work and ordered cuts, seed 7', host, [
    ['transition.initialFuel - fuel.value)', 'transition.initialFuel - fuel.value + 1n)', 'exact transition charge'],
    ['machineStats.transitions++', 'machineStats.transitions += 2', 'one transition per cut'],
    ["'userStops' : 'kernelStops'", "'userStops' : 'userStops'", 'one stop per cut'],
  ]],
  ['tests/native-replay.test.mjs', 'a new manifest cannot relabel a checkpoint with a different snapshot digest',
    native + 'checkpoint-cas.mjs', [
      [' && digest(snapshot) === manifest.snapshotSha256', '', 'snapshot digest mismatch'],
    ]],
  ['tests/native-reentry-reducer.test.mjs', 'a cancellation at the live cut fences stale workers and produces no completion', topic, [
    ['tx.payload?.predecessor !== requests[from].predecessor', 'false', 'late-cancel settlement'],
    ["status: 'cancelled'", "status: 'runnable'", 'cancellation did not fence worker'],
    ['through === maxTransitions', 'through <= maxTransitions', 'unfinished prefix emitted a receipt'],
  ]],
  ['tests/native-reentry-reducer.test.mjs', 'a completed prefix has one settled receipt across retries, lost replies and a reopened device', topic, [
    ['stateRef: state.stateRef', 'stateRef: state.predecessor', 'receipt names wrong successor'],
  ]],
  ['tests/native-receipt.test.mjs', 'only the exact completed prefix on the original log may release a receipt', receipt, [
    ['receipt.id !== input.arguments?.effectId', 'false', 'receipt id'],
    ['receipt.topic !== topic', 'false', 'receipt topic'],
    ['output.sequence > maxTransitions', 'false', 'terminated horizon'],
    ["output.status !== 'runnable'", 'false', 'cancelled receipt'],
    ...['logId', 'definition', 'predecessor', 'sequence', 'stateRef'].map(field => {
      const expected = ['logId', 'definition'].includes(field) ? field : 'output.' + field
      return ['receipt.payload.' + field + ' !== ' + expected, 'false', 'mismatched ' + field]
    }),
  ]],
  ['tests/env-proc-driver.test.mjs', 'a reopened watch cursor retains a missed change and a lost reply enqueues it once', scheduler, [
    ['if (cursor?.digest === digest) continue', 'if (false) continue', 'a persisted watch cursor must prevent a duplicate wake'],
  ]],
  ['tests/interactive-apps.test.mjs', 'pi coding agent runs OpenAI virtual HTTP tool loop over /mnt VFS, resizes, and forks', procTopic, [
    ['sequence !== (previous?.sequence ?? -1)', 'false', 'a cursor can consume each observation only once'],
    ["record.claimToken === claimToken && record.status === 'claimed'", "record.status === 'claimed'", 'only the winning claim can complete'],
    ["['type', 'action', 'op', 'kind'].some(key => data?.[key] === 'http_response')", 'false', 'a raw message cannot bypass the receipt boundary'],
    ["if (inherited) claims =", 'if (false) claims =', 'forks cannot dispatch inherited effects'],
  ]],
  ['tests/http.test.mjs', "an approved request resumes the owner's process with a receipt every replica replays", 'packages/wasm-os/src/http.mjs', [
    ['proc.owner === owner && ', '', "the gateway releases only its owner's processes"],
  ]],
  ['tests/http.test.mjs', 'a large body goes through content, a redirect is refused and an interrupted write is never sent twice', 'packages/wasm-os/src/http.mjs', [
    ["row?.phase === 'dispatching' && method !== 'GET'", 'false', 'an uncertain write must not be sent again'],
  ]],
  ['tests/proc-schedule.test.mjs', 'only runnable work is scheduled at an exact clock boundary', scheduler, [
    ['if (p.httpRequest) continue', '', 'runnable set'],
    ['p.nextDeadlineMs <= nowMs) due.push', 'p.nextDeadlineMs < nowMs) due.push', 'runnable set'],
    ['p.step === 0', 'true', 'runnable set'],
  ]],
  ['tests/os-hardening.test.mjs', 'caller env cannot spoof USER, UID, HOME, policy.env or CHRONOLOG_PACKAGES', osTopic, [
    ['!RESERVED_ENV.has(k)', 'true', 'caller must not inject CHRONOLOG_PACKAGES'],
    ['...sanitizeCallerEnv(command.env),\n        ...state.policy?.env,\n        ...(sudo', '...state.policy?.env,\n        ...sanitizeCallerEnv(command.env),\n        ...(sudo', 'reserved and policy env must not be spoofed'],
  ]],
  [hardening, 'runOnOs submits a mutating command at once, and a read-only one that wrote reuses its simulation: one Wasm execution each', osBrowser, [
    ['app.simulate({ updates, operationId: id, authorTimeMs: startedAtMs })', 'app.simulate({ updates })', 'one shell execution for simulate plus submit'],
  ]],
  [...optimisticOsRun, osBrowser, [
    ['  if (authorTimeMs === null) submitAtMs = submitAuthorTime(app, domain, startedAtMs)\n    const simState = sim.states?.[topic]',
      '  if (authorTimeMs === null) submitAtMs = app.session.nextAuthorTime(domain) + 1\n    const simState = sim.states?.[topic]',
      'the submit reuses the simulated run'],
    ['likelyReadOnlyShellCommand(cmd, argv)))', 'true))', 'a writing command is never simulated first'],
  ]],
  [...submitFirstRun, osTopic, [
    ['    ...(applies.length > 0 ? { applies } : {}),\n', '', 'the drive write applies right after the run'],
  ]],
  [...submitFirstRun, osBrowser, [
    ['\\S/u.test(text)) return false', '\\S/u.test(text)) void 0', 'echo hi > /mnt/out.txt'],
  ]],
  [...submitFirstRun, osBrowser, [
    ['if (own(simState.driveOutput) && ', 'if (', 'a run that wrote nothing is never logged, whatever an earlier one staged'],
  ]],
  [...submitFirstRun, osTopic, [
    ['input.applyDrive !== false && driveCommands.length > 0', 'driveCommands.length > 0', 'applyDrive: false leaves the drive'],
  ]],
  ['tests/vm-topic-access.test.mjs', 'vm topic: a run signs only itself: what it wrote applies as derived applies, and a run that changes nothing else only appends its result',
    'packages/vm/src/machine-host/vm-topic.mjs', [
      ['topics.filter(t => t !== self && !signed.has(t))', 'topics.filter(t => t !== self)', 'a part the caller signs takes its topic\'s place'],
      ['const changes = sessions !== state.sessions ||', 'const changes = true ||', 'a run that makes no user, keeps no session and stages nothing only appends'],
    ]],
  [hardening, 'selective user reads preserve an unchanged derivation and invalidate a lookup when that user joins', osTopic, [
    ['delete env.CHRONOLOG_ACCOUNTS', 'env.CHRONOLOG_ACCOUNTS = JSON.stringify(state.accounts)', 'unrelated account addition must preserve the derivation key'],
    ['...(!pureMode ? { accounts } : {})', '...{}', 'shell must resolve the account by both UID and name'],
  ]],
  [hardening, 'native OS VFS policy checks direct and staged home/system writes', osBrowser, [
    ["return { accountsTopic, homePrefix, adminPaths,", 'return { accountsTopic, adminPaths,', 'native policy must prevent cross-home writes'],
    ["adminPaths = ['/system']", 'adminPaths = []', 'native policy must protect the system path from staged writes'],
    ['...(maxFileBytes !== undefined ? { maxFileBytes } : {})', '...{}', 'native policy must enforce the configured file size limit'],
  ]],
  [hardening, 'one process tree per topic isolates roots, forks and later readers', procTopic, [
    ["target !== 'proc-tree/' + pid", 'false', 'a different root must not occupy this binding'],
  ]],
  ['tests/os-upgrade.test.mjs', 'foreground exec routes to the root binding and rejects a different signed destination', 'packages/wasm-os/src/os-topic.mjs', [
    ["route + input.pid", "tx.updates[tx.updateIndex + 1].topic", 'exec must not redirect a spawn'],
  ]],
  [hardening, 'signed proc actions enforce writer and owner rules and ignore forged VFS bus entries', procTopic, [
    ["if (action === 'deliver' && permissions.deliver === 'writers') return denied('deliver')", '', 'direct guest delivery must not use a writer-only permission'],
    ['&& signalNames.has(input.signal)', '', 'invalid staged signals must not default to SIGTERM'],
  ]],
  [hardening, 'applyFrom accepts live signed output but refuses a replay of an earlier staged proc command', stagedTopic, [
    ['staged?.opId !== tx.opId || ', '', 'an earlier fact cannot replay an already consumed staged proc command'],
  ]],
  [hardening, 'anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', services, [
    ["if (args.topic !== ctx.config.accountsTopic) return fail(kind, 'source_denied')", '', 'mail applyFrom may only read its configured signed OS source'],
  ]],
  [sudoTest, 'a page may bind its configured drive with the OS exactly once, without silently replacing a drive policy', osBrowser, [
    ['drivePolicy !== undefined || drives.length > 1', 'drives.length > 1', 'Missing expected rejection'],
    ['drives[0].domain !== domain || ', '', 'Missing expected rejection'],
    ["if (app.session.authority?.latest().registers.bindings.has(drive)) throw new Error('OS_VFS_ALREADY_BOUND')", '', 'Missing expected rejection'],
  ]],
  [sudoTest, 'a fresh OS and its pending account services share one binding batch and preserve the service policy after reopen', osBrowser, [
    ['(accountsDomain !== domain && !(pendingAccounts && accountsDomain === undefined))', 'false', 'Missing expected rejection'],
  ]],
  [sudoTest, 'a sudo request passes by one vote per account before its deadline, and fails by as many no votes', services, [
    ["if (Object.hasOwn(request.ballots, voter.principal)) return fail('sudo', 'already_voted')", '', 'the requester already voted'],
    ["if (!(tx.authorTimestampMs < request.deadlineMs)) return fail('sudo', 'expired')", '', 'no vote at or after the deadline'],
    ["if (request.status !== 'voting') return fail('sudo', 'voting_closed')", '', 'a settled vote stays settled'],
    ["yes >= request.quorum ? 'approved'", "yes > request.quorum ? 'approved'", 'yes votes reaching the quorum approve the request'],
    ["no >= request.quorum ? 'denied'", "false ? 'denied'", 'no votes reaching the quorum deny it'],
    ['const request = tally(opened, requestedBy, true, timeMs)', 'const request = opened', 'quorum is clamped and the requester votes yes'],
  ]],
  [sudoTest, 'an anonymous guest neither asks for root nor votes unless the binding lets anyone, and a members-only vote counts members', services, [
    ["  if (!mayVote(requestedBy, ctx)) return fail('sudo', 'voter_not_allowed')\n", '', 'an anonymous guest cannot ask for root by default'],
    ["  if (!mayVote(voter, ctx)) return fail('sudo', 'voter_not_allowed')\n", '', 'an anonymous ballot does not count by default'],
    ["const policy = ctx.config?.voters ?? 'signed-in'", "const policy = ctx.config?.voters ?? 'anyone'", 'an anonymous guest cannot ask for root by default'],
    ["{ members: ['member'], 'signed-in'", "{ members: ['member', 'signed-in'], 'signed-in'", 'a members-only vote refuses a signed-in guest'],
  ]],
  [sudoTest, 'a log bound before the voter rule gets it from upgradeOsServices, keeping its requests; a writer cannot, and a current binding is left alone', osBrowser, [
    ['if (bound.module === module && bound.exportName', 'if (bound.exportName', 'an old sudo program is bound again'],
    ['canonicalJson(bound.config ?? null) === canonicalJson(config)) continue', 'true) continue', 'a changed rule alone binds again'],
    ['    if (bound.module === module && ', '    if (false && bound.module === module && ', 'a current binding is bound again by nobody'],
  ]],
  [sudoTest, 'only the requester executes an approved request, once, with the voted argv, at the end of its root run', services, [
    ["row.user !== 'root'", 'false', 'the run must have been granted root'],
    ['tx.updateIndex !== updates.length - 1 || ', '', 'execute is the last update of the fact'],
  ]],
  [sudoTest, 'only the requester executes an approved request, once, with the voted argv, at the end of its root run', accounts, [
    ["if (request.status !== 'approved') return 'sudo_not_approved'", '', 'no execution before approval'],
    ["if (request.executed) return 'sudo_already_executed'", '', 'one execution per request'],
    ["if (request.requestedBy?.principal !== principal) return 'sudo_not_requester'", '', 'only the requester executes'],
    ['!sameArgv(command.argv, request.argv) || ', '', 'the run must be the voted argv'],
    ['|| nowMs >= request.deadlineMs + SUDO_EXECUTE_MS) return', ') return', 'an approval is usable for a bounded time'],
  ]],
  [sudoTest, 'a passed vote lets its requester run the voted command as root once, which installs a package', osTopic, [
    ['if (denied !== null) return { ok: false, code: `os:${denied}` }', '', 'no root run before approval'],
    ['if (sudo !== null && Object.hasOwn(staged, self)) {', 'if (false) {', 'the voted root run commits'],
  ]],
  ['tests/wasm-os-package.test.mjs', 'artifact verification rejects builder env and credential-shaped bytes without printing them', packageCheck, [
    ['buildEnv.test(text) || credential.test(text)', 'false', 'credential-bearing artifact must be rejected without disclosing the marker'],
  ]],
  ['tests/os-hardening.test.mjs', 'anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', accounts, [
    ["const restricted = isAnonymousGuest(tx) && ctx.config?.anonymousNames !== 'allow'", 'const restricted = false', 'anonymous participant must not claim custom username by default'],
    ["const allowCustom = !anon || ctx.config?.anonymousNames === 'allow'", 'const allowCustom = true', 'anonymous guest must receive friendly word-list anon name'],
  ]],
  ['tests/vm-topic-access.test.mjs', 'vm topic: a missing ctx.can is denied, never taken as an administrator', accounts, [
    ["return typeof ctx?.can === 'function' && ctx.can('administrator', tx.author) === true", "return typeof ctx?.can !== 'function' || ctx.can('administrator', tx.author) === true", 'a missing ctx.can is denied'],
  ]],
  ['tests/execd.test.mjs', 'execd refuses an exec without an account and writes no account id into /etc/passwd', 'packages/linux-image/src/chronolog-execd.py', [
    ['raise ValueError("EXEC_NO_ACCOUNT")', 'return {"cwd": "/", "env": os.environ.copy()}, None', 'an exec without an account is refused'],
    ['{SHARED_GID}::/home/{user}', '{SHARED_GID}:,chronolog={acct.get("principal")}:/home/{user}', 'no account id in /etc/passwd'],
  ]],
  ['tests/vm-drive-owners.test.mjs', 'drive users: the share answers one user at a time, and a run depends only on those it looked up', 'packages/vm/src/machine-host/server.mjs', [
    ['${SHARED_GID}::/home/${u.user}', '${SHARED_GID}:,chronolog=${u.principal}:/home/${u.user}', "no user can read another user's account id"],
  ]],
  ['tests/desktop-excalidraw.test.mjs', 'a timed-out restore cannot replace a later edit',
    'scripts/desktop-apps/excalidraw-gesture.mjs', [
      ['waiters.delete(waiter)\n          reject', 'reject', 'release must save the edit after a restore times out'],
    ]],
  ['tests/desktop-excalidraw.test.mjs', 'overlapping restores during one gesture each resume once, and one timing out leaves the others',
    'scripts/desktop-apps/excalidraw-gesture.mjs', [
      ['for (const waiter of resume) waiter.resume()', 'resume.at(-1).resume()', 'every overlapping restore resumes once'],
    ]],
  ['tests/desktop-chess.test.mjs', 'of two moves made on one position exactly one joins the game; the other is kept for a fork',
    'scripts/desktop-apps/chess-game.mjs', [
      ['movesIn(actions) ? position !== view(state).position : position !== null', 'false',
        'a move made from another position is refused'],
    ]],
  ['tests/desktop-chess.test.mjs', 'an engine move replays only when the same search finds the same move',
    'scripts/desktop-apps/chess-game.mjs', [
      ['if (found !== uci) {', 'if (false) {', 'an engine move the search does not reproduce is refused'],
    ]],
  ['tests/desktop-chess.test.mjs', "an engine move carries the search's depth, score and line, and replays only when the search reports them again",
    'scripts/desktop-apps/chess-game.mjs', [
      ["if (!got || got.depth !== action.depth || got.score !== action.score || got.pv.join(' ') !== action.pv.join(' '))", 'if (false)', 'another score'],
      ['return got && got.depth === move.engine.depth && got.score === move.engine.score &&', 'return true ||',
        'a re-run with another analysis is not reproduced'],
      ["    if (!played) throw Error('The engine analysis plays an illegal line.')\n", '', 'a line that is not legal from the position is refused'],
    ]],
  ['tests/desktop-chess.test.mjs', "the move list names who made each move from the signed history, and a badge reads only this browser's evidence",
    'scripts/desktop-apps/chess-game.mjs', [
      ['  if (move.engine?.build !== engineBuild) return { mine: false', '  if (false) return { mine: false',
        'another build cannot be checked here, whatever this browser recorded'],
      ["status === 'differs' ? { overturned: 1 } : { claimed: 1 } }", "status === 'differs' ? { overturned: 1 } : null }",
        'a move signed elsewhere and not re-run here is taken on trust'],
    ]],
  ['tests/desktop-chess.test.mjs', "a hand move names the side to move; replaying it for the other side is refused",
    'scripts/desktop-apps/chess-game.mjs', [
      ["      if (action.as && view(state).turn !== action.as) throw Error('This move was made for the other side.')", '',
        'a move claimed for the side not to move is refused'],
    ]],
  ['tests/desktop-chess.test.mjs', "a browser's check of an engine move is kept for the search it ran, and for no other",
    'scripts/desktop-apps/chess-game.mjs', [
      ['  return JSON.stringify([id, move.uci, build, nodes, hash, depth ?? null, score ?? null, pv ?? null])',
        '  return JSON.stringify([id, move.uci, build, nodes, hash])', 'a check of one analysis vouches for another'],
    ]],
  ['tests/desktop-chess.test.mjs', 'a reproduced engine move claims its analysis only when one was signed and compared',
    'scripts/desktop-apps/chess-game.mjs', [
      ["  return move.engine?.depth === undefined ? 'the same search found the same move' :", "  return false ? 'the same search found the same move' :",
        'a move signed without analysis is not said to have reproduced one'],
    ]],
  // axe-core's serious findings on Chess and the Notebook (DESKTOP_A11Y): color-contrast, aria-input-field-name,
  // scrollable-region-focusable and target-size
  ['tests/desktop-chess.test.mjs', "the Chess window's text keeps 4.5:1 on its surfaces in the light and dark themes",
    'scripts/desktop-apps/chess.mjs', [
      ['color:var(--on-accent);font-weight:600}', 'color:#fff;font-weight:600}', 'the Engine move button text keeps 4.5:1 on its accent'],
      ['.sf.ok,.proof.ok b{color:var(--ok)}', '.sf.ok,.proof.ok b{color:#1d7a46}', 'an engine move\'s "ok" badge keeps 4.5:1 on its tint'],
    ]],
  ['tests/notebook-a11y.test.mjs', "the editor's text and code colours keep 4.5:1 on both editor backgrounds in the light and dark schemes",
    'scripts/desktop-apps/notebook-theme.mjs', [
      ["keyword: ['#7a4fb3', '#c4b5fd'],", "keyword: ['#7a4fb3', '#4b2f8a'],", 'a code colour keeps 4.5:1: --syn-keyword on --panel, dark'],
    ]],
  ['tests/notebook-a11y.test.mjs', "the editors paint code with those variables, never with CodeMirror's light-only default style",
    'scripts/desktop-apps/notebook-view.mjs', [
      ['syntaxHighlighting(codeColours),', 'syntaxHighlighting(defaultHighlightStyle, { fallback: true }),', "the editors highlight with the Notebook's colours"],
    ]],
  ['tests/notebook-a11y.test.mjs', "each editor is a named text box a keyboard can reach, and an overflowing output can be scrolled from the keyboard",
    'scripts/desktop-apps/notebook-view.mjs', [
      ["EditorView.contentAttributes.of({ 'aria-label': label, tabindex: '0' })", "EditorView.contentAttributes.of({ 'aria-label': label })", 'the editor is named and focusable'],
      ['view.editorView.dispatch({ effects: view.naming.reconfigure(editorNaming(label)) })', 'void label', 'a cell that moves is renamed with its number'],
    ]],
  ['tests/notebook-a11y.test.mjs', "each editor is a named text box a keyboard can reach, and an overflowing output can be scrolled from the keyboard",
    'scripts/desktop-apps/notebook-status.mjs', [
      ["cell.cell_type === 'code' ? ' code'", "cell.cell_type === 'code' ? ' text'", "a code cell's editor is named by its number and kind"],
      ['  if (scrolls) {', '  if (false) {', 'an overflowing box takes focus and a name'],
    ]],
  ['tests/notebook-a11y.test.mjs', "each cell action is at least 24px square, also on a touch screen",
    'scripts/desktop-apps/notebook.mjs', [
      ['min-height:24px;min-width:24px;border-color:transparent', 'min-height:22px;min-width:24px;border-color:transparent', 'a cell action is at least 24px square'],
    ]],
  ['tests/emport.test.mjs', 'rejected checkpoints, events and traps leave a recoverable instance', emport, [
    ["if (meta?.build !== build) fail('the checkpoint belongs to a different build')", '', 'a checkpoint from another build is refused'],
    ['if (broken && !recovering) fail(', 'if (false) fail(', 'a failed frame stops the instance'],
    ["return trap(qualified, category ?? 'unknown')", 'return pass()', 'an unclassified import traps when called'],
  ]],
  ['tests/emport.test.mjs', 'a captured module replays its tape and resumes from a checkpoint in a fresh instance', emport, [
    ['emscripten_get_now: () => now(),', 'emscripten_get_now: () => performance.now(),', 'clock comes from the frame number'],
    ['random_get: (pointer, length) => { randomFill(u8(), pointer, length); return 0 },',
      'random_get: (pointer, length) => { crypto.getRandomValues(u8().subarray(pointer, pointer + length)); return 0 },',
      'the input tape reproduces the state'],
  ]],
  // axe-core's `list` finding on every puzzle (DESKTOP_A11Y): the upstream menu's `<li role="separator">`, made a hidden,
  // class-named gap where the pages are packed. The compiled pages are untouched.
  ['tests/puzzle-menu.test.mjs', 'the menu is a list of list items: the upstream gap is a list item with a role, the packed one is hidden from assistive technology',
    'scripts/desktop-apps/puzzle-menu.mjs', [
      ['markup: \'<li class="separator" aria-hidden="true"></li>\',', 'markup: \'<li class="separator"></li>\',', 'the gap is hidden from assistive technology'],
      ['markup: \'<li class="separator" aria-hidden="true"></li>\',', 'markup: \'<li class="separator" role="separator" aria-hidden="true"></li>\',', 'the gap has no role of its own'],
    ]],
  ['tests/puzzle-menu.test.mjs', 'the gap is found by its class wherever it was found by its role: the menu CSS, the number keys and the dark theme',
    'scripts/desktop-apps/puzzle-menu.mjs', [
      ['shortcuts: \':scope > li:not(.separator)\',', 'shortcuts: \':scope > li\',', 'the number keys pick the same items'],
      ['style: \'#gamemenu li.separator {\',', 'style: \'#gamemenu li.gap {\',', 'the gap keeps its width and loses its border'],
    ]],
  ['tests/puzzle-menu.test.mjs', 'the gap is found by its class wherever it was found by its role: the menu CSS, the number keys and the dark theme',
    'scripts/desktop-apps/puzzle-theme.mjs', [
      ['li:not(.separator) {', 'li:not([role="separator"]) {', 'the dark theme leaves the gap unpainted'],
    ]],
  ['tests/puzzle-menu.test.mjs', "a page or script that is not upstream's is refused, not packed unfixed",
    'scripts/desktop-apps/puzzle-menu.mjs', [
      ['if (first < 0 || text.indexOf(marker, first + marker.length) >= 0) {', 'if (text.indexOf(marker, first + marker.length) >= 0) {', 'a page without the gap is refused'],
      ['if (first < 0 || text.indexOf(marker, first + marker.length) >= 0) {', 'if (first < 0) {', 'a page with two gaps is refused'],
      ['if (first < 0 || bytes.indexOf(find, first + find.length) >= 0) {', 'if (bytes.indexOf(find, first + find.length) >= 0) {', 'a script without the number-key selector is refused'],
      ['if (first < 0 || bytes.indexOf(find, first + find.length) >= 0) {', 'if (first < 0) {', 'a script with two number-key selectors is refused'],
    ]],
  ['tests/puzzle-menu.test.mjs', 'every one of the forty puzzles is packed with a valid menu list and the same number keys',
    'scripts/desktop-apps/puzzle-pack.mjs', [
      ['const menu = fixPuzzleMenu(html, script, slug)', 'const menu = { html, script }', 'every puzzle page is packed with only list items in its menu'],
      ['${menu.script.toString(\'base64\')}', '${script.toString(\'base64\')}', 'number keys pick the same items'],
    ]],
  ['tests/puzzle-menu.test.mjs', 'the Fifteen demo is packed the same way', 'scripts/desktop-apps/embed.mjs', [
    ["const menu = fixPuzzleMenu(await readFile(join(directory, 'play/fifteen.html'), 'utf8'), demo, 'fifteen')",
      "const menu = { html: await readFile(join(directory, 'play/fifteen.html'), 'utf8'), script: demo }", "the demo's menu has only list items"],
    ["menu.script.toString('base64')", "demo.toString('base64')", "the demo's number keys pick the same items"],
  ]],
  ['tests/emport.test.mjs', 'a restored window shows its point and runs frames again only after local input', 'scripts/desktop-apps/emport/page.mjs', [
    ['      paused = true\n', '', 'a restored point is shown, not run'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'a cell over budget or ending the process commits nothing; the kernel keeps its checkpoint', notebook, [
    ["  if (!waitingForInput(proc))\n    throw refusal('budget'", "  if (false)\n    throw refusal('budget'", 'a cell that does not finish is refused and commits nothing'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'cells run in one kernel in order; a stale run is refused and run anyway requeues it at the head', notebook, [
    ["  if (sameKernelState(named, head)) return { decision: 'run', basis: head }", "  if (true) return { decision: 'run', basis: head }",
      'a run naming an older kernel state is refused'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'a forked notebook forks its kernel: two notebooks, two diverging kernels', notebook, [
    ['  if (named.window !== window) {', '  if (false) {', 'a forked notebook forks its kernel'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'a pending cell waits for delivery without polling and releases its listener on completion or abort', notebook, [
    ['          off()', '          if (!signal?.aborted) off()', 'abort releases the pending subscription'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'the process tree transport previews first and signs only an accepted run', notebook, [
    ['        check(preview.states?.[topic]?.procs ?? {})\n', '', 'nothing is signed after a refused preview'],
    ['\n      if (signal?.aborted) throw interrupted()\n', '\n', 'an interrupted run is not signed'],
  ]],
  ['tests/notebook-polish.test.mjs', 'a large plot moves to the drive by its sha256 and comes back only as it was', notebookOutputs, [
    ['  if (bytes.length !== ref.bytes || await sha256Hex(bytes) !== ref.sha256) {', '  if (bytes.length !== ref.bytes) {',
      'a stored output that does not match its reference is refused'],
    [" && !ref.path.split('/').includes('..')", '', 'a path stays on the drive'],
  ]],
  ['tests/notebook-polish.test.mjs', 'as of a time names the last state between cells, never a cell waiting mid-way', notebook, [
    ["    const between = last?.type === 'ready' || last?.type === 'execute_reply' || last?.type === 'refused'", '    const between = true',
      'a step that waits for a receipt is mid-cell'],
    ["    if (!CHECKPOINT.test(entry.checkpointRoot ?? '')) continue\n", '', 'a step without a checkpoint cannot be forked'],
  ]],
  ['tests/notebook-polish.test.mjs', 'ending a kernel signs a SIGKILL only when the tree shows it ended, and an ended kernel is left alone', notebook, [
    ["    return [procUpdate(topic, 'signal', { pid, signal: 'SIGKILL' })]", "    return [procUpdate(topic, 'signal', { pid, signal: 'SIGTERM' })]",
      'ending a kernel is a SIGKILL'],
    ["      if (procs[pid]?.status !== 'killed') throw refusal('end', 'The kernel process did not end.')\n", '',
      'a signal that does not end it is not signed'],
  ]],
  ['tests/notebook-polish.test.mjs', 'the save picture is the last cell that ran with its output, or its plot', notebookPreview, [
    ['item.execution_count > last.execution_count ? item : last', 'item', 'the highest execution count, not the last cell in the page'],
  ]],
  // A cell's run record is top-level in the ipynb lens document (cell.run) and names its run (pid, request);
  // who ran it is read from the run's record (kernel-runs.mjs), never from the document
  ['tests/notebook-polish.test.mjs', 'a published page shows the cells and their outputs and runs nothing', 'scripts/desktop-apps/notebook-publish.mjs', [
    ["    const signer = Object.hasOwn(signers, cell.id) && typeof signers[cell.id] === 'string' ? signers[cell.id] : null\n",
      "    const signer = run?.by ?? null\n", "the signer the Desktop read from the run's record names who ran it"],
  ]],
  ['tests/desktop-notebook.test.mjs', 'nextCellAfterFreshRun advances cursor past freshly run cells without pulling a further-down cursor backward', 'scripts/desktop-apps/notebook-status.mjs', [
    ['    const nextOp = cell.run?.request ?? null', '    const nextOp = cell.run?.operationId ?? null', 'a run with a new request is fresh whatever its count'],
  ]],
  // The kernel run ledger: each run's fact, signer and reply digest, recorded by the process tree
  ['tests/notebook-run-ledger.test.mjs', 'the process tree records each cell run: its fact, signer, source and reply digest, from the signed facts alone', procTopic, [
    ['  if (noted !== target) procs = { ...procs, [pid]: noted }\n', '', "the run's own fact and signer, and the digest of the reply it printed"],
  ]],
  ['tests/notebook-run-ledger.test.mjs', 'the process tree records each cell run: its fact, signer, source and reply digest, from the signed facts alone', 'packages/wasm-os/src/kernel-runs.mjs', [
    ['fact: tx.factId ?? tx.opId,', 'fact: tx.opId,', "the run's own fact and signer, and the digest of the reply it printed"],
    ["      if (request.op !== 'execute' || !runId(request.id) || !cellId(request.cell) || typeof request.source !== 'string') continue\n",
      "      if (request.op !== 'execute' || !runId(request.id) || typeof request.source !== 'string') continue\n", 'a request with an invalid cell is no run'],
  ]],
  ['tests/notebook-run-ledger.test.mjs', "a cell's outputs compare with its run's digest: an honest run matches, stored plots included; a forged output does not", 'packages/wasm-os/src/kernel-runs.mjs', [
    ["  if (data['text/plain'] === 'Image') delete data['text/plain']\n", '', "an honest cell's outputs match its run"],
  ]],
  ['tests/notebook-run-ledger.test.mjs', 'the ledger keeps the newest runs only, and a reply printed before the request is not taken', 'packages/wasm-os/src/kernel-runs.mjs', [
    ["typeof proc.stdoutDelta === 'string' && proc.deltaOp === tx.opId", "typeof proc.stdoutDelta === 'string'", "a reply another write printed is not this run's"],
    ['kernelRuns: runs.slice(-KERNEL_RUNS_KEPT)', 'kernelRuns: runs', 'a process keeps at most KERNEL_RUNS_KEPT runs'],
  ]],
  ['tests/notebook-polish.test.mjs', 'a cell link opens at its cell, and a cell asks the Desktop for its link', 'scripts/desktop-apps/bridge.mjs', [
    ["(await adapter.reveal(cell)) === true", 'true', 'the Desktop hears whether the cell exists'],
  ]],
  ['tests/notebook-polish.test.mjs', 'a cell whose processes wait on pipes is committed and answered by the step that finishes it', notebook, [
    ['previewed = kernelPending(proc) ? HTTP_PENDING', 'previewed = waitingForHttp(proc) ? HTTP_PENDING', 'a cell that waits on its processes is not refused'],
  ]],
  ['tests/env-proc-driver.test.mjs', 'a step whose pipe wakes run out of chained quanta leaves the rest yielded, and the driver steps them next', 'packages/wasm-os/src/proc-tree.mjs', [
    ["(item.reason === 'yielded' || item.reason === 'ready'))) needsFollowUp = true", "false)) needsFollowUp = true", 'the yielded reader is stepped without another change'],
  ]],
  ['tests/zk-verifier.test.mjs', 'a page loads the process-proof verifier only when a derivation first asks, once, and only the pinned bytes', 'packages/wasm-os/src/zk-verifier.mjs', [
    ["!== sha256) throw new Error('ZK_VERIFIER_MISMATCH')", "=== '') throw new Error('ZK_VERIFIER_MISMATCH')", 'other bytes are refused'],
  ]],
  ['tests/zk-verifier.test.mjs', 'the Node session options give a loader, not the verifier read at open', 'packages/wasm-os/src/zk.mjs', [
    ['{ processProofs: { loadVerifier: loadZkVerifier,', '{ processProofs: { verifierWasm: zkVerifierWasm(), loadVerifier: loadZkVerifier,', 'no bytes at open'],
  ]],
  ['tests/notebook-polish.test.mjs', "the CPython driver reports pip's requests at once, draws open figures and names missing libraries", kernelDriver, [
    ['            pip.reporter = None\n', '            pass\n', 'the reporter belongs to one cell'],
  ]],
  ['tests/pip-source-builds.test.mjs', 'nearest refusals: without any one piece, pip installs wheels only and says which piece is missing', 'packages/wasm-os/src/chronolog_pip.py', [
    ['        if source_builds() is None:\n', '        if True:\n', 'pip builds sdists only when the OS has every piece a build needs'],
  ]],
  ['tests/pip-wheel-links.test.mjs', 'a wheel from the wheelhouse is linked from the image: pip writes only its own records and the executable file', 'packages/wasm-os/src/chronolog_pip.py', [
    ['            self.written = True\n            return\n', '            self.written = True\n', 'pip left the linked files as the link put them'],
    ['    if (os.path.dirname(path) != WHEELHOUSE or', '    if (True or', "one link of the wheel's files"],
  ]],
  ['tests/pip-wheel-links.test.mjs', "pip imports what the link needs before it installs: inside pip's import guard the wheel is still linked", 'packages/wasm-os/src/chronolog_pip.py', [
    ['        module._EAGER_IMPORTS.update(EAGER_IMPORTS)\n', '', 'pip must preload the wheel link imports'],
  ]],
  ['tests/exception-jobs.test.mjs', "a terminal program built with wasm-eh-v1 gets a job that requires its own command, and a name is its first package's", 'scripts/build-job-programs.mjs', [
    ["...(command.exceptions === 'wasm-eh-v1' ? { requires: [command.name] } : {}) })", '})',
      'an exception-handling terminal program is a job only where its command is mounted'],
    ['      if (seen.has(command.name)) continue\n', '', "a name is its first package's"],
  ]],
  ['tests/build-compile-budget.test.mjs', 'a job program build refuses a command over the compile budget and names it', 'scripts/build-job-programs.mjs', [
    ['  if (cost !== null) {\n    throw new Error(`${code}', '  if (false) {\n    throw new Error(`${code}', 'the build refuses a function over the compile budget'],
  ]],
  ['tests/build-compile-budget.test.mjs', 'the Python image refuses an interpreter, a slot module or a wheel module whose build is over the budget', 'scripts/build-python-image.mjs', [
    ["  for (const { source, build } of builds) assertCompileBudget(build,", "  for (const { source, build } of builds) if (source.includes('!')) assertCompileBudget(build,", 'the interpreter as a run compiles it'],
    ["      for (const path of Object.keys(modules).sort()) sources.push(", "      for (const path of []) sources.push(", 'every side module inside a wheel'],
    ["    for (const path of Object.keys(slot.files).sort()) if (path.endsWith('.so')) sources.push(", "    for (const path of Object.keys(slot.files).sort()) if (false) sources.push(", "the slot's side modules too"],
    ['    return { source, lowering, sourceSha256, maxMemoryBytes, build: made.get(id) }', '    return { source, lowering, sourceSha256, maxMemoryBytes, build: bytes }', 'the interpreter as a run compiles it'],
  ]],
  ['tests/friendly-errors.test.mjs', 'the innermost known code explains a nested failure, and the whole text stays in details', 'packages/wasm-os/src/friendly-errors.mjs', [
    ["  for (const key of ['rejectionCode', 'rejection', 'code', 'reason', 'error']) {", "  for (const key of ['rejectionCode', 'code', 'reason', 'error']) {", "a module refusal's recorded rejection"],
  ]],
  ['tests/pip-wheel-links.test.mjs', 'pip keeps the bytecode a wheel ships and compiles none', 'packages/wasm-os/src/chronolog_pip.py', [
    ["    'PIP_COMPILE': '0',\n", "    'PIP_NO_COMPILE': '1',\n", 'pip compiles nothing'],
  ]],
  ['tests/python-wheelhouse.test.mjs', 'each installed source file of a wheel gets hash-based bytecode in the wheel and its RECORD; the same inputs give the same bytes', autoport + 'python/wheelhouse.py', [
    ['        if rel is None or not rel.endswith(".py") or is_test(rel):\n', '        if rel is None or not rel.endswith(".py"):\n', 'sources outside tests'],
    ['        if pyc in members:\n            continue\n', '', 'a shipped .pyc is kept'],
    ['struct.pack("<I", UNCHECKED_HASH)', 'struct.pack("<I", 0)', 'hash-based, unchecked'],
    ['    rows += [[pyc, record_hash(data), str(len(data))] for pyc, data in added]\n', '', 'RECORD lists'],
  ]],
  ['tests/python-wheelhouse.test.mjs', 'nearest refusals: a source that does not compile, and a builder that is not CPython 3.13', autoport + 'python/wheelhouse.py', [
    ['    if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 13):\n', '    if False:\n', 'WHEELHOUSE_COMPILER'],
  ]],
  ['tests/libffi-wasi.test.mjs', 'built from the sources with the pinned wasi-sdk, the program passes every check and has the committed bytes', autoport + 'python/libffi/ffi.c', [
    ['  if (thunk_for(signature) == NULL) return FFI_BAD_TYPEDEF;\n', '', 'the sources pass every check'],
    ['out->kind = VA_DOUBLE; out->size = 8; out->align = 8; return 1;', 'out->kind = VA_BYTES; out->size = 4; out->align = 4; return 1;', 'the sources pass every check'],
    ['      memcpy(copy, avalue[i], t->size);\n      params[n++].i32 = (int32_t)(intptr_t)copy;', '      (void)copy; params[n++].i32 = (int32_t)(intptr_t)avalue[i];', 'the sources pass every check'],
    ['    if (found == NULL || found->size != t->size) return NULL;', '    if (found == NULL) return NULL;', 'the sources pass every check'],
  ]],
  ['tests/python-os-image.test.mjs', 'the wheelhouse is also mounted unpacked, for pip to link: each wheel whole but its RECORD, or not at all', 'packages/wasm-os/src/preinstalled.mjs', [
    ["      if (/^[^/]+\\.dist-info\\/RECORD$/u.test(member.name)) continue\n", '', 'each wheel whole but its RECORD'],
    [".some(m => m.name.split('/')[0].endsWith('.data'))", '.some(() => false)', 'each wheel whole but its RECORD'],
  ]],
  ['tests/cc-hints.test.mjs', 'nearest refusals: a success with a warning, and an error with no known cause, get no hint', autoport + 'clang/driver.c', [
    ['    if (rc != 0) hints(diagnostics);\n', '    hints(diagnostics);\n', 'cc hints only after a failed build'],
  ]],
  ['tests/build-claims.test.mjs', 'nearest refusals: any changed input, a header included, the image or the arguments make another build; no read set, no build', 'packages/wasm-os/src/build-claims.mjs', [
    ["    return ref === null && read.size === 0 ? ['file', null] : undefined\n", "    return ref === null ? ['file', null] : undefined\n", '"contentRef":null,"size":3'],
  ]],
  ['tests/build-claims.test.mjs', 'a read set as the OS keeps it: the working directory and the folders above it, an empty file, a symlink, absolute /mnt paths', 'packages/wasm-os/src/build-claims.mjs', [
    ["['symlink', read.target]", "['symlink', null]", 'a symlink by its target'],
    ["    if (above(cwd, path) && input?.[0] === 'dir') continue\n", "    if (false) continue\n", 'the folders above the working directory are where it is'],
    ["  if (path === cwd || path === dir) return '.'\n", "", 'the folders above the working directory are where it is'],
  ]],
  ['tests/clang-image-fetch.test.mjs', 'nearest refusals: a wrong archive sha256, one file that differs, an extra or a missing file, a link; the output is left as it was', 'scripts/fetch-clang-image.mjs', [
    ["  if (sha256(archive) !== expected) fail('CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH')\n", '', 'refused as CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH'],
    ['    if (sha256(entry.data) !== index.files[path]) fail(`CLANG_IMAGE_FILE_DRIFT:${path}`)\n', '', 'refused as CLANG_IMAGE_FILE_DRIFT'],
    ['    if (!Object.hasOwn(index.files, path) || files.has(path)) fail(`CLANG_IMAGE_EXTRA_FILE:${path}`)\n', '', 'refused as CLANG_IMAGE_EXTRA_FILE'],
    ['  for (const path of Object.keys(index.files)) if (!files.has(path)) fail(`CLANG_IMAGE_FILE_MISSING:${path}`)\n', '', 'refused as CLANG_IMAGE_FILE_MISSING'],
  ]],
  ['tests/posix-cloexec.test.mjs', 'pipe2(O_CLOEXEC) marks both ends and posix_spawn keeps them out of the child; pipe2(0) and F_SETFD 0 let them in', 'packages/wasi-posix/src/process.c', [
    ['  __chronolog_cloexec_set(fds[1], (flags & O_CLOEXEC) != 0);\n', '  __chronolog_cloexec_set(fds[1], 0);\n', 'pipe2(O_CLOEXEC) marks both ends close-on-exec'],
  ]],
  ['tests/posix-cloexec.test.mjs', 'nearest refusals: pipe2 refuses a flag it does not know, and a dup2 between two closes keeps both', 'packages/wasi-posix/src/process.c', [
    ['  if (flags & ~(O_NONBLOCK | O_CLOEXEC)) return fail(EINVAL);\n', '  if (flags & ~(O_NONBLOCK | O_CLOEXEC | O_APPEND)) return fail(EINVAL);\n', 'pipe2 refuses a flag it does not know'],
  ]],
  ['tests/posix-cloexec.test.mjs', 'a close action for a descriptor the child lacks is dropped: closed by an earlier action, marked close-on-exec, or never open', 'packages/wasi-posix/src/spawn.c', [
    ['      if (!child_open(state, a->fd)) continue;\n', '      if (0) continue;\n', 'each descriptor is closed once'],
    [' || state[fd] == FD_CLOSED || is_preopen(fd)) continue;\n', ' || is_preopen(fd)) continue;\n', 'each descriptor is closed once: a close for one the child lacks'],
  ]],
  ['tests/foreground-jobs.test.mjs', 'one guarded conversation saves and exits atomically, mismatched prompts and writes roll back', procTopic, [
    ['steps.length > 16', 'false', 'a conversation must not exceed sixteen deliveries'],
    ['inputAfter !== (before.lastInput ?? null)', 'false', 'check the predecessor before delivering any input'],
    ['fields[i] !== s', 'false', 'unexpected transition must be refused 0'],
    ['fields.at(-1) !== expect.tail', 'false', 'unexpected transition must be refused 2'],
    ['return sha256(JSON.stringify(entries))', "return 'unconditional'", 'concurrent destination changes abort the entire save'],
  ]],
  ['tests/foreground-jobs.test.mjs', 'sqlite3 keeps its state between inputs, forks at its prompt, and Ctrl-C discards a typed line', osTopic, [
    ['    packages: pkgRefs,\n', '    packages: {},\n', 'exec mounts the packages installed in the OS'],
  ]],
  ['tests/foreground-jobs.test.mjs', 'exec refuses a program with no job build, a fact that does not apply the spawn, a bad terminal and a forbidden write', osTopic, [
    ["  if (job === null) return { ok: false, code: 'os:not_a_terminal_program' }", "  if (false) return { ok: false, code: 'os:not_a_terminal_program' }",
      'a program without a job build is refused'],
    ["      u.input?.arguments?.topic === self)) return { ok: false, code: 'os:exec_unapplied' }", "      u.input?.arguments?.topic === self) && false) return { ok: false, code: 'os:exec_unapplied' }",
      'an exec whose spawn is not applied in its fact is refused'],
  ]],
  ['tests/python-image.test.mjs', 'a wheel importing a function with another type than the global wheel exports is refused, as is a wasm-ld stub',
    'packages/nix-autoport/python/wheel.mjs', [
      ['if (provider !== undefined && provider.type !== type) found.push', 'if (false) found.push',
        'an import of another type than the global wheel exports is refused'],
      ['if (signatures.mismatches.length) throw', 'if (false) throw', 'a module with a wasm-ld signature stub is refused'],
    ]],
  ['tests/python-os-image.test.mjs', 'an interpreter image fills the slot as it is, with the Chronolog modules added and raise exported', 'scripts/build-python-image.mjs', [
    ["  if (!WebAssembly.Module.exports(new WebAssembly.Module(out)).some(e => e.name === 'raise' && e.kind === 'function')) {", '  if (false) {',
      'an interpreter Ctrl-C cannot reach is refused'],
  ]],
  ['tests/python-os-image.test.mjs', 'every Chronolog module the slot adds is bytes, and a slot with a file that is not bytes is refused', 'scripts/build-python-image.mjs', [
    ['  assertSlotBytes(files)\n', '', 'a slot file that is not bytes is refused'],
  ]],
  ['tests/python-os-image.test.mjs', 'every Chronolog module the slot adds is bytes, and a slot with a file that is not bytes is refused', 'packages/wasm-os/src/cpython.mjs', [
    ["const bridge = readFileSync(new URL('./chronolog.py', import.meta.url))", "const bridge = String(readFileSync(new URL('./chronolog.py', import.meta.url)))", 'python3.13/chronolog.py'],
  ]],
  ['tests/python-os-image.test.mjs', 'the index names each one-shot build next to its source\'s digest, and the interpreter package pins it lazily', 'packages/wasm-os/src/preinstalled.mjs', [
    ['      ...(builds && { builds }),\n', '', 'the interpreter package pins its builds'],
    ["    if (await cas.get(program.root, 'public') === null) {", '    {', 'a store that holds the build does not read it again'],
    ["      if ((await putBlobDag(cas, bytes, 'public')).hash !== program.root) throw new Error(`PYTHON_IMAGE_BUILD_MISMATCH:${key}`)", "      await putBlobDag(cas, bytes, 'public')",
      'a build file that is not the named build is refused'],
    ['  if (builds.maxMemoryBytes !== maxMemoryBytes) return null\n', '', 'builds for another memory are not pinned'],
  ]],
  ['tests/python-os-image.test.mjs', 'the index names each one-shot build next to its source\'s digest, and the interpreter package pins it lazily', 'scripts/build-python-image.mjs', [
    ["    slot.linking === 'dynamic' ? 'main' : slot.exceptions === 'wasm-eh-v1' ? 'static' : 'none']]", "    'static']]", 'the build is lowered as a run lowers it'],
  ]],
  ['tests/python-os-image.test.mjs', 'the package ships the Python image whole: packing needs every file python.json lists, the builds\' included, with its sha256', 'scripts/check-wasm-os-package.mjs', [
    ['  const parts = [index.python, ...(index.libraries ?? []), index.wheelhouse, index.builds]', '  const parts = [index.python, ...(index.libraries ?? []), index.wheelhouse]', 'the builds are packed too'],
  ]],
  ['tests/python-os-image.test.mjs', 'a wheel is read whatever its size beyond what is inflated: the ceiling counts the selected entries, and a header that disagrees is refused', 'packages/wasm-os/src/env.mjs', [
    ['    if (!select(name)) continue\n', '', 'the ceiling counts the selected entries'],
    ["    if (originalSize > budget) throw new Error(`ZIP_TOO_LARGE:${name}`)\n", '', 'more than the ceiling is refused as ZIP_TOO_LARGE'],
  ]],
  ['tests/python-os-image.test.mjs', 'a dynamic interpreter is mounted in every OS; a static one with exception handling only where wasm-eh-v1 is', 'packages/wasm-os/src/preinstalled.mjs', [
    ["  if (index.python.exceptions === 'wasm-eh-v1' && index.python.linking !== 'dynamic' && exceptions !== 'wasm-eh-v1') return map",
      "  if (index.python.exceptions === 'wasm-eh-v1' && exceptions !== 'wasm-eh-v1') return map", 'a dynamic interpreter runs in the base OS'],
    ["  if (index.python.exceptions === 'wasm-eh-v1' && index.python.linking !== 'dynamic' && exceptions !== 'wasm-eh-v1') return map",
      '  if (false) return map', 'a static interpreter with exception handling is left out of the base OS'],
  ]],
  ['tests/python-os-image.test.mjs', 'an interpreter image fills the slot as it is, with the Chronolog modules added and raise exported', 'scripts/build-python-image.mjs', [
    ["  if (built?.kind !== 'cpython-source-build' || ", '  if (false && ', 'an image with no source build is refused'],
    ["!built.cpython.version.startsWith(manifest.python + '.')", 'false', 'a source build of another CPython is refused'],
    ["    version: built.cpython.version,", '    version: manifest.python,', 'the version is the CPython release built'],
  ]],
  ['tests/python-device.test.mjs', 'the chronolog module opens the device once per call, writes one request and reads the whole answer', 'packages/wasm-os/src/chronolog.py', [
    ["        raise ChronologError(reply['error'])", "        return reply['error']",
      'an answer {"error": code} raises ChronologError(code)'],
    ['            view = view[os.write(fd, view):]', '            os.write(fd, view); break',
      'each call is one whole request and a newline on its own open device, written across short writes'],
    ['reads again.\n                continue', 'reads again.\n                break',
      'a read before the receipt (AGAIN) is read again'],
    ["    if not newline or not isinstance(value, dict) or len(content) != value.get('length'):", '    if False:',
      'a refused request and a short body raise ChronologError'],
  ]],
  ['tests/foreground-jobs.test.mjs', 'exec refuses a program with no job build, a fact that does not apply the spawn, a bad terminal and a forbidden write', 'packages/wasm-os/src/os-topic.mjs', [
    ['    ...(writes.length > 0 ? { capabilities:', '    ...(false ? { capabilities:',
      'the writes become the process topicWrites, with the drive'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'a cell that waits for its owner\'s HTTP receipt is committed, and the delivery\'s step answers it', 'packages/wasm-os/src/notebook-kernel.mjs', [
    ['    if (kernelPending(after)) {', '    if (false) {', 'the cell waits at its HTTP request, after it was committed'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'the process tree transport applies the files a cell writes in the cell\'s own fact', 'packages/wasm-os/src/notebook-kernel.mjs', [
    ['        if (tree?.driveOutput?.commands?.length) {', '        if (false) {', 'the drive the process tree names applies the staged files'],
  ]],
  [...lazyTest, trustChunk, [
    [trustBranch, '} else if (false) {', 'a background replica instantiates no guest program'],
  ]],
  [...lazyTest, notebook, [
    ['    cells[frame.cell] = run\n', '    cells[frame.cell] ??= run\n', 'the notebook shows each cell\'s latest run'],
  ]],
  ['tests/manifest-limits.test.mjs', 'the image gives a command its index\'s limits, else 64 MiB and, when it cannot start others, a fuel budget', 'packages/wasm-os/src/preinstalled.mjs', [
    ['  return spawns ? { maxMemoryBytes: COMMAND_MEMORY_BYTES } : { maxMemoryBytes: COMMAND_MEMORY_BYTES, maxFuel: LEAF_COMMAND_FUEL }',
      '  return { maxMemoryBytes: COMMAND_MEMORY_BYTES, maxFuel: LEAF_COMMAND_FUEL }', 'a program that starts others has no fuel budget'],
    ['        limits: command.limits !== undefined ? toolLimits(command.limits) : limits,', '        limits,', 'an index entry sets its own limits'],
  ]],
  ['tests/manifest-limits.test.mjs', 'a package\'s limits are what the kernel admits: memory in whole pages up to 4 GiB, positive fuel, nothing else', 'packages/wasm-os/src/wasi-package.mjs', [
    [' && maxMemoryBytes % PAGE === 0)', ')', '{"maxMemoryBytes":66536}'],
  ]],
  ['tests/provenance.test.mjs', 'a file written by a command resolves to that command, its author and time, on every replica', osTopic, [
    ["      if (typeof q.opId === 'string') return state.results.find(r => r.opId === q.opId) ?? null", "      if (typeof q.opId === 'string') return state.results.find(r => r.operationId === q.opId) ?? null",
      'the fact id finds the same run'],
    ["      return state.results.filter(r => Array.isArray(r.wrote) && r.wrote.includes(q.path)).reverse()", "      return state.results.filter(r => Array.isArray(r.wrote)).reverse()",
      "a file's history lists only the runs that wrote it"],
    ["  for (const p of paths) reads[p === '/' ? '/mnt' : `/mnt${p}`] = found(entries[p])", "  for (const p of paths) if (entries[p] !== null) reads[p === '/' ? '/mnt' : `/mnt${p}`] = found(entries[p])",
      'a path the run looked for and did not find is in its reads as null'],
    ['        factId: tx.factId,\n        principal,\n        user,\n', '        factId: tx.opId,\n        principal,\n        user,\n',
      'a run names the fact that ran it'],
  ]],
  ['tests/cpython.test.mjs', "the image's Python puts the libraries its environment names on its path, last, and a command package's lib is never named", 'packages/wasm-os/src/env.mjs', [
    ["if (tool?.libRoot && !(tool.bin && Object.keys(tool.bin).length)) dirs.push", 'if (tool?.libRoot) dirs.push', 'Expected values to be strictly equal'],
  ]],
  ['tests/cpython.test.mjs', "an environment locks the image's Python, and its command reads CSV and commits JSON to the signed drive", 'packages/wasm-os/src/env.mjs', [
    ["if (spec !== 'image:python3' || !['python3', 'python', 'py'].includes(mountName))", "if (spec !== 'image:python3')", 'Missing expected rejection'],
  ]],
  ['tests/provenance.test.mjs', 'a file written by a command resolves to that command, its author and time, on every replica', 'packages/wasm-os/src/provenance.mjs', [
    ["    factId: typeof row.factId === 'string' ? row.factId : null,", "    factId: typeof row.opId === 'string' ? row.opId : null,",
      'Expected values to be strictly deep-equal'],
  ]],
  ['tests/os-upgrade.test.mjs', 'template reuse requires the original protected boot and launch profile', procTopic, [
    ['return liveProc(proc) && templateDigest(proc) === entry.digest', 'return liveProc(proc)', 'dirty template must cold boot'],
    ['drive: drive ?? null, limits:', 'drive: null, limits:', 'changed drive must cold boot'],
    ["prollyGet(drive.treeRoot, '/shared/.venv') !== null", 'false', 'custom user sites must never seed a template'],
  ]],
  ['tests/os-upgrade.test.mjs', 'an OS bound with an old image is upgraded in place: old processes keep running, new spawns get the new jobs', 'packages/wasm-os/src/os.mjs', [
    ['derive: { ...tree.config?.derive, descriptors: [...granted, ...missing] } } })', 'derive: { ...tree.config?.derive, descriptors: missing } } })',
      'the process tree keeps the old job build'],
    ['  if (bound.config?.image !== image) {', '  if (true) {',
      'an OS already on the image is not bound again'],
  ]],
  ['tests/os-upgrade.test.mjs', 'a tree keeps seeding warm templates: an ended one leaves the list and the least recently used is forgotten', procTopic, [
    ['  const kept = [...entries.slice(Math.max(0, entries.length - (MAX_TEMPLATES - 1))), { pid, profile, digest }]',
      '  if (entries.length >= MAX_TEMPLATES) return result\n  const kept = [...entries, { pid, profile, digest }]', 'drive 8 still seeds a template'],
    ['  const entries = (state?.jobTemplates ?? []).filter(entry => usableTemplate(state, entry))', '  const entries = state?.jobTemplates ?? []',
      'an ended template frees its place'],
  ]],
  ['tests/os-upgrade.test.mjs', 'upgradeOs grants new job descriptors on prefix-bound proc-tree family bindings', 'packages/wasm-os/src/os.mjs', [
    ['const procTarget = procs === PROCESS_TREE_PREFIX ? procs.slice(0, -1) : procs', 'const procTarget = procs === PROCESS_TREE_PREFIX ? null : procs',
      'proc-tree gains new descriptor after upgradeOs'],
  ]],
  ['tests/os-upgrade.test.mjs', 'upgradeOs grants job builds only to the process-tree reducer bound at the tree address', 'packages/wasm-os/src/os.mjs', [
    ['  if (tree && await isProcTreeBinding(app, tree)) {', '  if (tree) {', 'an unrelated program gains no job build'],
  ]],
  // The OS image root: descriptors name the image, a root is exactly its fields, and a device
  // without the image reads the root node alone and binds it (Tendriller's SHARED_OS_IMAGE.md)
  ['tests/os-image-root.test.mjs', 'an image root names the packages\' image, the shell, the OS descriptor and the job builds, which name the image; the packed files give the same root', osBrowser, [
    ['    ...(image !== null ? { image } : {}),\n    ...(exceptions !== undefined ? { exceptions } : {}),', '    ...(exceptions !== undefined ? { exceptions } : {}),',
      'the descriptor names the image'],
    ['  if (sortedJson(root) !== TEXT_DECODER.decode(node.bytes) || rootLinks(root).join() !== [...node.links].join()) throw', '  if (false) throw',
      'Missing expected rejection'],
  ]],
  ['tests/os-image-root.test.mjs', 'an image root names the packages\' image, the shell, the OS descriptor and the job builds, which name the image; the packed files give the same root', 'packages/wasm-os/src/jobs.mjs', [
    ['image !== null\n        ? { maxFuel: fuelOf(file), image } : { maxFuel: fuelOf(file), packages }', '{ maxFuel: fuelOf(file), packages }',
      'names the image'],
  ]],
  ['tests/os-image-root.test.mjs', 'a device without the image creates an OS from the root alone, uploading none of it; a second page uploads none either; a run fetches only its command', osBrowser, [
    ['fetchContent([hash], undefined, { links: false })', 'fetchContent([hash], undefined, { links: true })',
      'of the image the device read only the root node'],
    ['    config: { ...config, osImage: image, ...(imageDigest', '    config: { ...config, ...(imageDigest',
      'the binding names the image root'],
  ]],
  ['tests/machine-timeline.test.mjs', 'a restore never overwrites what changed since unless asked, and a change in between refuses it whole', timeline, [
    ["    const guard = current ? { expectedVersion: current.version, onConflict: 'reject' } : { expectedVersion: 0, onConflict: 'reject' }\n",
      '    const guard = {}\n', 'a write made between the plan and the restore stands'],
    ["  if (plan.conflicts.length && onConflict === 'refuse') {", '  if (false) {', 'a path changed since then is not overwritten unless asked'],
  ]],
  // A restore from the past sends pages by reference (DX20 writeFile { pageRoot }), never to a drive that cannot take them
  ['tests/machine-timeline.test.mjs', 'a restore from the past sends each file\'s pages, not its bytes, when the drive can take them', timeline, [
    ["      if (pages && typeof entry.pageRoot === 'string') {", '      if (false) {', 'a file whose stat names its pages sends them; one without sends its bytes'],
  ]],
  ['tests/machine-timeline.test.mjs', 'a restore sends bytes to a drive without copies by reference, and again with bytes when pages of another size are refused', timeline, [
    ["    return outcome?.outcome === 'rejected' && outcome.reason === 'vfs:invalid_ref'", '    return true', 'an older drive never gets pageRoot alone (it would write an empty file)'],
    ["      if (done?.outcome !== 'rejected' || done.rejectionCode !== 'vfs:page_size_mismatch') return done", '      return done', 'the bytes are sent when the pages are refused'],
    ['  byReference = Boolean(past?.at),', '  byReference = true,', 'a fork\'s pages may be on this device only'],
  ]],
  ['tests/machine-timeline.test.mjs', 'a deleted folder comes back from an earlier machine byte for byte, once, and only that folder', timeline, [
    ['.filter(path => beneath(path, root)).sort()', '.sort()', 'only the chosen folder is restored'],
  ]],
  ['tests/machine-timeline.test.mjs', 'the machine lists each accepted change as a moment with a plain label, oldest first', timeline, [
    ["parts.some(p => p.outcome && p.outcome !== 'accepted')) continue", 'false) continue', 'a refused command is no moment'],
  ]],
  // A run's failure records a stable code, never an engine's words (UX8a).
  ['tests/stable-codes.test.mjs', 'an engine-worded runner failure records one fixed code, the same on every engine', osTopic, [
    ['code: `os:${runnerCode(out.rejected)}`', 'code: `os:${out.rejected}`', 'engine text reached the recorded code'],
    ['const RUNNER_CODE_RE = /^wasi:[a-z][a-z0-9_]{0,63}$/u', 'const RUNNER_CODE_RE = /^wasi:/u', 'engine text reached the recorded code'],
  ]],
  ['tests/friendly-errors.test.mjs', 'the innermost known code explains a nested failure, and the whole text stays in details', 'packages/wasm-os/src/friendly-errors.mjs', [
    ['codes.indexOf(code) > codes.indexOf(best.code)', 'codes.indexOf(code) < codes.indexOf(best.code)', 'the innermost code explains a nested failure'],
    ["  if (code.startsWith('os:wasi:')) return lookup(code.slice(3))\n", '', 'the os: topic prefix on a runner code'],
  ]],
  ['tests/friendly-errors.test.mjs', 'the time limit: SIGXCPU status 152 or the shell line, in DX19 words', 'packages/wasm-os/src/friendly-errors.mjs', [
    ['  if (cpu || status === CPU_LIMIT_STATUS) {', '  if (cpu) {', 'status 152 is the time limit'],
  ]],
  ['tests/friendly-errors.test.mjs', 'a missing Python module suggests pip only for a wheel the image has', 'packages/wasm-os/src/friendly-errors.mjs', [
    ['.find(name => name && have.has(name))', '.find(name => name)', 'pip is suggested only for a wheel the image has'],
  ]],
  ['tests/vm-boot-image.test.mjs', 'a booted image is reused only from this device\'s own index, for its key, with its pages present', 'packages/vm/src/machines.mjs', [
    ["  for (const root of roots) if (await cas.get(root, 'public').catch(() => null) === null) return null\n", '',
      'an image whose pages are gone must boot again'],
  ]],
  ['tests/vm-boot-image.test.mjs', 'an index entry that names another key\'s record, or an index others can write, is not used', 'packages/vm/src/machines.mjs', [
    ['  for (const field of BOOT_KEY_FIELDS) if (record[field] !== key[field]) return null\n', '', 'a record for another key is not reused'],
    ['(st.uid !== process.geteuid() || (st.mode & 0o077) !== 0)', '(st.uid !== process.geteuid())', 'an index others can write is not used'],
  ]],
  ['tests/jets-default.test.mjs', 'jets are the process default unless CHRONOLOG_JETS=0', 'packages/wasm-os/src/jets.mjs', [
    ["  if (process.env.CHRONOLOG_JETS === '0') return Promise.resolve(null)\n", '', 'CHRONOLOG_JETS=0 leaves sessions on the canonical engines'],
  ]],
  ['tests/bench-os.test.mjs', 'budgets made from a run pass on it and fail on the nearest regression', 'scripts/bench-os.mjs', [
    ["  for (const name of Object.keys(results)) if (!Object.hasOwn(budgets.scenarios, name)) failures.push(`${name}: no budget`)\n", '',
      'a result without a budget fails the check'],
  ]],
  ['tests/sandbox-sdk.test.mjs', 'openSandbox provides zero-turn inspect, safe fs read/write/edit/search, and nearest rejections', 'packages/wasm-os/src/sandbox.mjs', [
    ["if (seg === '..') throw", 'if (false) throw', 'SANDBOX_INVALID_PATH'],
    ['if (before.indexOf(oldText, first + oldText.length) >= 0)', 'if (false)', 'SANDBOX_EDIT_AMBIGUOUS'],
    ["...(expectedVersion !== undefined ? { expectedVersion, onConflict: 'reject' } : {}),", '', 'stale expectedVersion must be refused'],
  ]],
  ['tests/sandbox-sdk.test.mjs', 'ENV_PRESETS.coding, progress hooks, and abbreviated npm packument negotiation', 'packages/wasm-os/src/imports.mjs', [
    ["Accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9'", "Accept: 'application/json'", 'requests abbreviated npm packument'],
  ]],
  ['tests/sandbox-sdk.test.mjs', 'createSandbox integrates with the default OS and sandbox.kernel supports multi-peer continuation', 'packages/wasm-os/src/os.mjs', [
    ["if (!manifest) {\n      throw Object.assign(new Error(`Unknown sandbox preset: ${String(preset)}`), { code: 'SANDBOX_UNKNOWN_PRESET' })",
      "if (false) {\n      throw Object.assign(new Error(`Unknown sandbox preset: ${String(preset)}`), { code: 'SANDBOX_UNKNOWN_PRESET' })",
      'SANDBOX_UNKNOWN_PRESET'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'a multi-quantum cell yields checkpointed steps that another peer cooperatively continues to completion', notebook, [
    ["    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')\n    const line = encodeKernelRequest",
      "    if (false) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')\n    const line = encodeKernelRequest",
      'maxQuanta must be a positive integer'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'kernelLiveStatus detects yielded cooperative kernels and cross-owner HTTP waits without execution', procCoprocessor, [
    ['const waitingForOtherOwner = Boolean(isHttp && typeof deviceKey === \'string\' && deviceKey && ownerKey && ownerKey !== deviceKey)',
      'const waitingForOtherOwner = false',
      'peer-b sees that peer-a owns the pending HTTP fetch'],
  ]],
  ['tests/sandbox-sdk.test.mjs', 'sandbox.fs.applyPatch, sandbox.fs.symbols, and sandbox.propose support atomic patching and reviewable proposals', 'packages/wasm-os/src/sandbox.mjs', [
    ["if (origLines[cursor] !== hl.text) {\n          throw sandboxError('SANDBOX_PATCH_FAILED', `Patch deletion mismatch",
      "if (false) {\n          throw sandboxError('SANDBOX_PATCH_FAILED', `Patch deletion mismatch",
      'SANDBOX_PATCH_FAILED'],
  ]],
  ['tests/proc-interactions.test.mjs', 'relay ignores leases for a replaced process', procCoprocessor, [
    ['(remoteLease.incarnation != null && remoteLease.incarnation !== proc.incarnation)', 'false', 'a previous incarnation cannot defer step zero'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'coprocessor reserves the read and stops before stepping a late checkpoint', procCoprocessor, [
    ["    const proc = await getProc(pid)\n    if (stopped) return { action: 'stopped' }\n", "    const proc = await getProc(pid)\n    if (false) return { action: 'stopped' }\n", 'stop during get prevents a late step'],
    ["if (stopped || stepping) return { action: 'busy' }", "if (stopped) return { action: 'busy' }", 'a second tick must not repeat the checkpoint read'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'createKernelCoprocessor avoids duplicate work via baton leases, takes over on lease expiry, and supports relay mode & attach', procCoprocessor, [
    ['if (remoteLease) {',
      'if (false) {',
      'Peer B defers while Peer A holds a live step lease'],
  ]],
  ['tests/proc-interactions.test.mjs', 'generalized POSIX TTY discipline and VFS flush apply uniformly across all REPLs and raw TUIs', procInteractions, [
    ['return { barrier: submit || interrupt, flushVfs: submit }',
      'return { barrier: submit || interrupt, flushVfs: false }',
      'Enter submit must enable automatic VFS flush for all POSIX programs'],
  ]],
  ['tests/notebook-kernel.test.mjs', 'warm kernel ready-checkpoint template forks in O(1) and rejects mismatched or dirty templates', notebook, [
    ["const tplPermissions = normalizeTemplatePermissions({ ...permissions, deliver: 'admins', signal: 'admins' })",
      'const tplPermissions = permissions', 'explicit template must stay protected'],
    ["if (fromTemplate) updates.push(procUpdate(topic, 'setPermissions', {",
      "if (false) updates.push(procUpdate(topic, 'setPermissions', {", 'child permissions must be restored atomically'],
    ["if (typeof descriptorRef === 'string' && typeof proc.descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false",
      'if (false) return false',
      'mismatched descriptorRef must not fork'],
    ["return !frames.some(frame => frame.type === 'execute_reply' || frame.type === 'refused')",
      'return true',
      'dirty template with prior cell outputs must be rejected'],
  ]],
  ['tests/image-cache.test.mjs', 'local CAS image pack round-trips multi-node DAGs and rejects tampering, bad framing, and shared dirs', 'packages/wasm-os/src/image-cache.mjs', [
    ['if (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0)) return null',
      'if (false) return null',
      'group/world-readable cache directory must be refused'],
  ]],
  ['tests/image-cache.test.mjs', 'saving a pack reads each node of the image once, with its links, and no second walk', 'packages/wasm-os/src/image-cache.mjs', [
    ['const own = await cas.exportOwnBodies(roots)', 'const own = (await cas.exportOwnBodies(roots), await cas.exportOwnBodies(roots))',
      'every node of the image is read once'],
  ]],
  ['tests/image-cache.test.mjs', 'the cache keeps the most recently used packs within its budget; a hit or a repeat save marks a pack as used', 'packages/wasm-os/src/image-cache.mjs', [
    ['packs.sort((a, b) => b.used - a.used)', 'packs.sort((a, b) => a.used - b.used)', 'the least recently used packs go first'],
    ['    if (pack.path === keep) continue\n    // Strictly', '    // Strictly', 'the pack just written is never evicted'],
    ["    markUsed(file)\n    return meta.root", '    return meta.root', 'a hit marks its pack as used'],
  ]],
  ['tests/tool-builds.test.mjs', 'a pack save takes the store\'s own bodies, reads nothing else, and the load still verifies each', 'packages/wasm-os/src/image-cache.mjs', [
    ["const nodes = own.map(({ hash, body }) => ({ hash, bytes: body }))", "const nodes = await Promise.all(own.map(async ({ hash }) => ({ hash, bytes: await cas.getRaw(hash, 'public') })))",
      'the save reads the store only through its own-bodies export'],
  ]],
  ['tests/tool-builds.test.mjs', 'an image cache pack is kept when the root pins a build the store does not hold', 'packages/wasm-os/src/image-cache.mjs', [
    ["if (HEX64.test(h) && await cas.get(h, 'public') !== null) builds.push(h)", 'if (HEX64.test(h)) builds.push(h)',
      'a pinned build the store lacks keeps the pack'],
  ]],
  ['tests/tool-builds.test.mjs', 'nearest refusals: a build file that is not the indexed build, a missing or extra file, and an index for other bytes pins nothing', 'packages/wasm-os/src/os.mjs', [
    ['.hash !== build) throw new Error(`TOOL_BUILD_MISMATCH:${key}`)', '.hash !== build) void 0',
      'a build file that is not the indexed build is refused'],
  ]],
  ['tests/image-cache.test.mjs', 'runOnOs submits a writing command at once and its write signs the run alone; a read-only one stays a simulation', osBrowser, [
    ["if (!['auto', 'always', 'never'].includes(ephemeral)) throw new Error(`OS_EPHEMERAL_INVALID:${String(ephemeral)}`)",
      'if (false) throw new Error()',
      'OS_EPHEMERAL_INVALID'],
  ]],
  ['tests/proc-templates.test.mjs', 'Tier 1 Process Template Pool boots once, write-protects templates, forks atomically with resize, and enforces cleanliness & pool caps', 'packages/wasm-os/src/proc-templates.mjs', [
    ["permissions: { compute: 'writers', deliver: 'owner', signal: 'owner', fork: 'owner', ...permissions },",
      'permissions,', 'default fork must restore cold process permissions'],
    ['spec = { ...spec, tty }', 'void tty', 'raw input must not reuse a cooked template'],
    ['packages: Object.keys(packages).sort().map(key => [key, packages[key]]),', '', 'package changes must invalidate templates'],
    ['...(Number.isSafeInteger(maxFuel) && { maxFuel, quantumFuel: quantumFuel ?? maxFuel }),', '', 'fuel changes must invalidate templates'],
    ['if (proc.lastInput !== undefined && proc.lastInput !== null) return false',
      'if (false) return false',
      'template that received user input must be rejected'],
    ["if (base.deliver === 'writers' || base.deliver === 'anyone' || base.deliver === 'members') {",
      'if (false) {',
      'shared template must never grant deliver to writers'],
    ['if (live.length >= maxTemplates) {',
      'if (false) {',
      'pool cap must reject excess live templates'],
  ]],
  ['tests/proc-templates.test.mjs', 'Tier 2 Wizer snapshot catalog auto-reuses snapshots, verifies cold/warm parity, and rejects mismatched wasmHash', 'tests/wizer-snapshot-fixture.mjs', [
    ["if (expectedHash && manifest.wasmHash !== expectedHash) throw new Error('WIZER_WASM_HASH')",
      "if (false) throw new Error('WIZER_WASM_HASH')",
      'WIZER_WASM_HASH'],
  ]],
  ['tests/default-coding-tools.test.mjs', 'in-guest chronolog_pytest discovers tests, supports raises/parametrize/skip/fixtures, and fails on unmet raises', 'packages/wasm-os/src/chronolog_pytest.py', [
    ["if exc_type is None:\n            raise AssertionError(f'DID NOT RAISE {self.expected}')",
      "if False:\n            raise AssertionError()",
      'DID NOT RAISE'],
  ]],
  ['tests/default-coding-tools.test.mjs', 'guest OS shell runs native WASI chronolog-tools (zip, unzip, make, npm), dd, node --test, node:crypto, node:http loopback, and serveOsPreview', 'packages/wasm-os/src/os.mjs', [
    ["if (decoded.includes('\\0') || decoded.split('/').includes('..')) {",
      "if (false) {",
      'PREVIEW_TRAVERSAL_REJECTED'],
  ]],
  ['tests/agent-dx.test.mjs', 'checkpoints/rewind, parallel tryAll() hypothesis racing, stateful shell(), multi-agent leases, proposeBundle(), and dynamic serveOsPreview()', 'packages/wasm-os/src/sandbox.mjs', [
    ["if (conflicts.length > 0 && !force) {",
      "if (false) {",
      'SANDBOX_LEASE_CONFLICT'],
    ["async function rewind(label, { operationId } = {}) {\n    const cp = savedCheckpoints.get(label)\n    if (!cp) throw sandboxError('SANDBOX_CHECKPOINT_NOT_FOUND', `Unknown checkpoint: ${String(label)}`)",
      "async function rewind(label, { operationId } = {}) {\n    const cp = savedCheckpoints.get(label)\n    if (!cp) return { label, restored: [], deleted: [] }",
      'SANDBOX_CHECKPOINT_NOT_FOUND'],
  ]],
  // A run's badge waits for the Desktop without claiming a check, and is asked for again when the Desktop's trustEpoch moves
  ['tests/notebook-a11y.test.mjs', "a run's badge says it waits for the Desktop, never that a check is under way, and is asked for again when the Desktop's epoch moves",
    'scripts/desktop-apps/notebook-status.mjs', [
      ["Object.freeze({ state: 'waiting', label: 'Waiting for the Desktop…' })", "Object.freeze({ state: 'checking', label: 'Checking…' })", 'the placeholder says what is happening'],
      ["checking: '…', waiting: '…',", "checking: '…',", 'the wait is a quiet mark that keeps its words'],
      ['Number.isSafeInteger(next) && next > epoch ?', 'Number.isSafeInteger(next) && next >= epoch ?', 'the same epoch is no news'],
      ['Number.isSafeInteger(next) && next > epoch ?', 'Number.isSafeInteger(next) && next !== epoch ?', 'an epoch never goes back'],
      ['Number.isSafeInteger(next) && next > epoch ?', 'next > epoch ?', 'a status that carries no epoch moves nothing'],
    ]],
  ['tests/notebook-a11y.test.mjs', "a run's badge says it waits for the Desktop, never that a check is under way, and is asked for again when the Desktop's epoch moves",
    'scripts/desktop-apps/notebook-view.mjs', [
      ["paintTrust(badge, TRUST_WAITING)\n    askTrust(cell, key)", "paintTrust(badge, { state: 'checking', label: 'Checking…' })\n    askTrust(cell, key)", 'the view claims no check of its own'],
      ['if (epoch.moved && connection) for', 'if (false) for', 'a moved epoch asks again for the badges held'],
      ['answer => { if (latest()) recordTrust(cell, answer) },', 'answer => { recordTrust(cell, answer) },', "an older ask's answer is dropped"],
    ]],
  // The ledger that replaces a hand-kept mutation count (scripts/mutation-ledger.mjs)
  ['tests/mutation-ledger.test.mjs', 'a list that lost a mutation or a site fails its inventory; one that gained entries passes and says so', 'scripts/mutation-ledger.mjs', [
    ['.filter(([key, count]) => (have[key] ?? 0) < count)', '.filter(([key, count]) => (have[key] ?? 0) === 0 && count > 0)', 'a mutation dropped from a site is refused'],
  ]],
  ['tests/mutation-ledger.test.mjs', 'every declared mutation owes one detected verdict: a skipped, repeated, reordered or undetected one, or an empty run, fails', 'scripts/mutation-ledger.mjs', [
    ['    if (at(owed, i) !== at(verdicts, i)) {', '    if (false) {', 'a mutation that never ran has no verdict'],
    ['  const other = verdicts.filter(v => v.outcome !== \'detected\')\n  if (other.length)', '  const other = []\n  if (other.length)', 'a survived mutation has no detected verdict'],
  ]],
  ['tests/mutation-ledger.test.mjs', 'runLedger gives each declared mutation its verdict, in order, and fails a check that skips, survives or answers nothing', 'scripts/mutation-ledger.mjs', [
    ["      if (outcome !== 'detected') throw new Error('Mutation '", "      if (false) throw new Error('Mutation '", 'a check that gives no detected verdict'],
    ['mutations.length === 0 ||', '', 'a site with no mutation runs only its baseline'],
  ]],
]

export const inputs = ['scripts/desktop-apps/excalidraw-gesture.mjs', 'scripts/desktop-apps/excalidraw.mjs',
    'scripts/desktop-apps/excalidraw-seed.mjs', notebookPreview, 'experiments/linux-reentry', 'packages/wasm-os/src', 'scripts/build-job-programs.mjs', 'scripts/build-python-image.mjs',
    'packages/wasm-apps/artifacts', 'packages/wasm-os/artifacts', 'packages/wasm-os/package.json',
    'packages/wasm-os-tools', 'packages/wasm-os-apps', packageCheck, 'scripts/check-npm-release.mjs',
    'scripts/validate-wasi-abi.mjs', conflictMarkers, 'tests/chaos/harness.mjs', 'tests/native-snapshot-fixture.mjs', 'tests/wizer-snapshot-fixture.mjs',
    'tests/helpers.mjs', 'tests/job-helpers.mjs', 'tests/fixtures/cxx-exceptions/main.wasm', 'tests/fixtures/ffi-test', 'tests/canvas-fixture.mjs', peerSession, 'scripts/desktop-apps/profile.mjs', 'scripts/desktop-apps/notebook-publish.mjs', 'scripts/desktop-apps/notebook-status.mjs', 'scripts/desktop-apps/notebook-theme.mjs', 'scripts/desktop-apps/notebook.mjs', 'scripts/desktop-apps/notebook-view.mjs', 'scripts/desktop-apps/notebook/package.json', 'scripts/desktop-apps/chess.mjs', 'tests/contrast.mjs', 'scripts/desktop-apps/bridge.mjs', 'scripts/desktop-apps/layout.mjs', 'scripts/desktop-apps/emport', 'scripts/desktop-apps/chess-game.mjs', 'examples/portable/mandelbrot.json', 'packages/nix-autoport', 'packages/wasi-posix', 'scripts/fetch-clang-image.mjs', 'scripts/tar.mjs', 'scripts/fetch-os-image.mjs', 'scripts/build-tool-builds.mjs', 'tests/nix-autoport-fixtures', 'tests/wasm-eh-fixture.mjs', 'packages/vm/src', 'packages/linux-image/src', 'packages/riscv-core/ts', 'scripts/bench-os.mjs', 'scripts/verify-wasi-builds.mjs',
  // The puzzle packers, their menu fix and the theme they serialize, which tests/puzzle-menu.test.mjs runs
  'scripts/desktop-apps/puzzle-menu.mjs', 'scripts/desktop-apps/puzzle-pack.mjs', 'scripts/desktop-apps/embed.mjs', 'scripts/desktop-apps/puzzle-theme.mjs',
  // What tests import for their temporary directories, and the ledger the mutation runner is itself tested through
  'tests/temp-dir.mjs', 'scripts/owned-temp-dir.mjs', 'scripts/mutation-ledger.mjs']
// The committed counts the list above must still satisfy (scripts/mutation-ledger.mjs):
// node scripts/test-mutations.mjs --update-inventory records the list's current counts
export const inventory = 'scripts/test-mutations.inventory.json'

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  // Resolve the pinned SDK before the libffi test runs inside a copy without the flake.
  if (!process.argv.includes(UPDATE_FLAG)) {
    process.env.WASI_SDK ??= execFileSync('nix', ['eval', '--raw', '.#autoport.python.sdk.outPath'], {
      cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8',
    }).trim()
  }
  await verifyMutations({ inputs, sites, inventory })
}
