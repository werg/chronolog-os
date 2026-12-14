# Lazy replicas: what a Desktop visitor runs and fetches

Track DX21, 2026-12-14. Goal: a visitor pays only for what it looks at or touches. A closed window
folds signed facts. An open window fetches what it renders. Acting on a process loads its program
and state. Re-execution happens only on request (Verify, page policy or a sampled audit).

Repositories: Chronolog OS `demo-flagship` (`~/chronolog-os-demo`), Tendriller `demo-flagship`
(`~/tendriller-demo`, paths below are under `docs/tutorial/templates/desktop/` unless given in full),
Chronolog pin `node_modules/@chronolog/*` (upstream `~/chronolog-worktrees/demo-flagship`, read only).

## The mechanism we rely on

Tendriller pages derive with `derive: 'submitters'` (`worker.mjs:12`), which
`session/log-page.mjs:88` maps to `{ policy: { mode: 'trust', trustedSigners: '*', threshold: 1 }, attest: true }`.
The submitting device runs the derivation and attaches a signed claim. Every other device takes a
claim whose read set validates instead of running the step
(`packages/materializer/src/derivation-table.ts` `#fromClaims`, vendored at
`node_modules/@chronolog/peer-session/chunks/chunk-CFHHL7UP.mjs:5824`). `fetchClaimNodes` fetches only
the claim's read-set and output JSON nodes (`links: false`). Process steps are derivations
(upstream `std/programs/proc-tree.mjs` `runOneQuantum`, about line 299), so this covers the shell,
jobs and notebook kernels. Nothing new was needed in the OS: it already folds lazily when a peer
uses trust mode. `tests/lazy-replicas.test.mjs` now proves this (below).

## Findings, by path

Status: **fixed** (this track), **lazy** (already lazy, verified by reading), **upstream** (needs a
Chronolog change, described at the end), **kept** (eager on purpose, bounded).

### OS (`packages/wasm-os/src`)

| Path | What a background visitor did | Status |
|---|---|---|
| `os-topic.mjs` `runCommand` derive (about 373), `proc-tree-topic.mjs` step derive | Runs the step only without a valid claim. With `attest: true` the claim travels with the operation | lazy |
| `os-browser.mjs:400` `runOnOs` default `attest: 'deferred'` | A command submitted with a deferred claim reaches others before its claim. A trusting replica with no claim executes it (`derivation-table.ts` falls back to `execute`) | upstream (U4). The Desktop submits with `attest: true` (`session/os-bridge.mjs:396`) |
| `jobs.mjs` `execOnOs`, `notebook-kernel.mjs` | Job and kernel steps are proc-tree derivations: claimed, not run | lazy |
| `notebook-kernel.mjs` | No way to show a kernel's results without the kernel | fixed: `kernelOutputs(proc)` reads each cell's latest reply from the folded `stdout` |
| Checkpoint bundles (`peer-session/src/log-session-checkpoints.ts` `contentClosure`, about 76-135) | A cold visitor's checkpoint inlines content reachable from state, up to 2 MiB, including process checkpoints, memory pages and program nodes | upstream (U1) |
| `LogSession.#fold` missing content (`peer-session/src/log-session.ts:1607-1650`) | Resuming a process fetches the whole checkpoint closure (links followed), not the touched pages | upstream (U2) |
| `verifyForRelease` (`log-session-derivations.ts` about 195) on `queryFinal` and `exportCheckpoint` | Re-executes every claimed answer the query or export depends on | upstream (U3) |

### Desktop page (Tendriller)

| Path | What a background visitor did | Status |
|---|---|---|
| `page.mjs:265-272` shared scheduler | Every visible writer tab woke every due shared process (`sharedClock.update(snapshot.procs)`), so each one ran other people's background steps | fixed: `wakeableHere` (`shared/helpers/process-scheduler.mjs`) wakes processes this tab shows (and their children) or that this device or account started |
| `page.mjs` first snapshot (was about 2030-2036) | `sandbox.warm` for Pi on every visitor's first snapshot: opens a scratchpad branch and fetches the Pi descriptor | fixed: warms on pointer or keyboard focus on a Pi launcher (`page.mjs:2001-2010`) |
| `shared-gui.mjs` `sync` (about 243-262) | A hidden mounted GUI window advanced on each new point: replayed the step or, when offscreen, destroyed and remounted the app and loaded the head checkpoint. A hidden package window loaded the app on mount | fixed: `visibility(visible)` from `syncWindows` (`page.mjs:1388-1394`); a hidden window neither loads, replays nor restores, and catches up when shown (`shared-gui.mjs:246-247`) |
| `app-timeline.mjs` `advance` (about 477-532) | Replayed every new point in the live frame (`replayGuiCommand`): Chess re-ran each Stockfish search in every viewing browser ("Replay matched") | fixed: shows the author's signed checkpoint (`verdict: 'attested'`, journal "Signed · not replayed", signer named); replays only under `verify-policy.mjs` (`always`, or `sampled` 1 in 20 by point id) or on Verify in the journal |
| `app-actions.mjs:160` `verifyAction` | Probes in hidden frames for every replayed point | fixed by the above: runs on Verify, or for replayed points only |
| Chess app (`scripts/desktop-apps/chess-view.mjs` in this repo) | `restore` and `perform` scheduled re-running the last six engine searches in every browser | fixed: shows "Played in another browser and signed there"; the in-app Verify button re-runs the search |
| `simulation-view.mjs` | A spectator's engine worker kept running for a hidden window | fixed: a spectator parks while hidden and boots from the newest snapshot when shown (`simulation-view.mjs:600`). A seated player keeps running |
| `process-views.mjs` TUI, terminal | Renders from the folded `stdout` | lazy |
| `process-views.mjs:166` Pi `createLocalLlmServer` | Constructed at mount, downloads on the first prompt | lazy |
| `shared/helpers/provisional-proc.mjs:475` `runPreviewLoop` | Runs drafts of others only while the window is shown or joined | lazy |
| `notebook-host.mjs` | Runs the kernel only on a cell run (`simulate` then `submit`) | lazy |
| `local-apps.mjs:30`, `page.mjs:1883` `warmLocalApp('fifteen')` | Idle-time fetch of the 15-puzzle (at most 512 KiB, skipped on data saver or 2G) | kept: a private demo app, not someone else's work |
| `puzzle-picker.mjs:39-41` | Warms on hover or focus | lazy (intent) |
| `worker.mjs` `prefetch: false` | No machine-tool prefetch | lazy |

## Proof

`tests/lazy-replicas.test.mjs` (registered in the portable group). Peers A and B use the Desktop's
trust policy; C executes everything.

- A runs a shell command, starts a job and feeds it a line, and runs four cells on a notebook kernel.
- B opens the log with a counting host. B instantiates no guest program. B fetches none of the 301
  checkpoint nodes, 272 memory nodes or 23 program nodes. B still sees A's command (by `alice`), its
  result, the job, the file A wrote and the same state root.
- Opening the notebook (`kernelOutputs`) shows the four runs in order with each cell's latest
  outputs. It runs nothing and fetches nothing. A stale run is refused before anything is loaded.
- B runs a cell: only now B instantiates the kernel and fetches its program (2 of 23 program nodes)
  and memory. B continues A's execution count.
- A, B and the executing replica C agree on the state root, and B again after reopening from its
  own store.

Measured (Node 24, about 2.7 s, max RSS about 425 MB): the background fold fetched 47 nodes,
488,577 bytes, almost all reducer module sources. Acting fetched 266 of 272 memory nodes (U2).

Mutations (`scripts/test-mutations.mjs`):

- The pinned trust branch made `if (false)` is caught by "a background replica instantiates no
  guest program".
- `kernelOutputs` keeping the first run instead of the latest (`??=`) is caught by "the notebook
  shows each cell's latest run".

Both were detected in a run of only these sites. The Tendriller scheduler guard has no mutation
harness. Forcing `wakeableHere` to wake every process fails
`scripts/test/provider-runtime.test.mjs` "a device wakes only the shared processes it shows or
owns" (checked by hand).

Browser: `DESKTOP_LAZY=1` in `scripts/test/browser/desktop-wm-e2e.test.mjs`
(`desktop-lazy-scenario.mjs`). It reads `lazy.counters` from the page worker (`lazy-counters.mjs`:
guest instantiations, content received, which checkpoint roots are held) and logs
`DESKTOP_LAZY background|opened|acted` numbers.

## Upstream Chronolog changes (described, not made)

- **U1. Checkpoint bundles carry process content.** `contentClosure` inlines whatever state
  references, so a cold visitor receives process checkpoints, memory pages and program nodes up to
  the bundle limits. Proposal: a component declares lazy content paths (for proc-tree:
  `checkpointRoot`, `ramRoot`, `descriptorRef`, `packages`, `stepHistory`). The bundle carries those
  roots as references and never inlines below them. Cold reads stay checkpoint-first. Only the
  process content moves to on demand.
- **U2. Resuming a process fetches its whole image.** `#fold` handles `MissingDependencyError` with
  `fetchContent(hashes)`, which follows links. Proposal: the wasi-proc-v3 checkpoint and memory
  readers mark their misses `links: false`. `#fold` then fetches those with
  `fetchContent(fresh, undefined, { links: false })`, and batched page hydration loads only the
  pages a step touches. Also, the same module batches were fetched twice in one open (about 226 KB
  duplicated); an in-flight map in `fetchContent` would remove that.
- **U3. Release verification re-executes everything claimed.** `verifyForRelease` runs on every
  `queryFinal` and `exportCheckpoint`. Proposal: make it a policy (`always`, `sampled`, `never`, with
  receipts or zk proofs accepted as evidence). Keep the machinery, but don't run it eagerly.
- **U4. A trusting replica with no claim executes.** With `attest: 'deferred'` (the `runOnOs`
  default) or before a claim arrives, trust falls back to executing. Proposal: a per-derivation
  "awaiting attestation" state. The fold records the fact and the pending output, and resolves when
  a claim arrives. It executes only for a continuation, by request, or after a page-set timeout.
  This is not a finality wait: the visitor sees the operation at once.
