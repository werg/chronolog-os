# Lazy everywhere: what a replica runs and fetches that nobody asked for

Track DX23, 2026-12-14. It follows [the Desktop audit](lazy-replicas-audit.md) (DX21). That audit
covered the Desktop's processes and windows. This one covers every Tendriller template and the
shared kit, the Desktop's remaining gaps, and the Chronolog OS paths outside the Desktop.

## The rule

A replica pays (CPU, network, memory, storage) in proportion to what its user looks at or touches:

1. **Fold** the signed facts of everything. Signatures, authority and attestation checks are cheap.
2. **Materialize** a view's data only while the view is visible. Start from the latest checkpoint,
   not from history, and prefer observations and claims to recomputation.
3. **Execute** only when the local user acts on that state, or when policy asks for verification
   (an explicit Verify, the page's policy, or a sampled audit).
4. **Fetch** content-addressed payloads on demand, page by page, and never for things nobody sees.
   Prefetch only on a clear intent signal (hover, focus), bounded in size, and never under data
   saver.

Show who signed a step (signer, receipt, notary, zk proof where there is one) in place of running
it again.

Repositories: Chronolog OS `demo-flagship` (`~/chronolog-os-demo`), Tendriller `demo-flagship`
(`~/tendriller-demo`). Unless a path says otherwise, Tendriller template paths are under
`docs/tutorial/templates/` and kit paths under `docs/tutorial/shared/`. Line numbers are those of
the working trees on 2026-12-14.

Status:

- **fix now**: can be made lazy in these repositories.
- **upstream**: needs a Chronolog change. These are numbered U5 onward, after DX21's U1 to U4.
- **kept**: eager on purpose, with the reason and a size bound.
- **decide**: changes what people see, so the owner decides.
- **lazy**: already lazy (checked by reading the code).

## How it is checked

- **Counters.** `shared/helpers/lazy-counters.mjs` is now served by every page Worker
  (`servePageWorker`) as the read-only method `lazy.counters`. It moved there from the Desktop. It
  reports:
  - `instantiations`: Wasm guest programs started.
  - `fetches` and `bytes`: content fetched from the log service, counted by wrapping the page
    log's `fetch`.
  - `nodes`: CAS nodes received, from the log service or from peers.
  - `checkpointBytes`: checkpoint bundles received.
  - `executedSteps` and `trustedSteps`: always null until Chronolog counts them (DX24).

  Its `held` probe no longer calls `ensureLoaded`, so asking about a node no longer retains it or
  reads ahead.
- **Budget table.** `scripts/test/lazy-budgets.mjs` gives each template and Desktop app a budget
  for three stages: background, open and interact. A row is either measured, or `pending` with a
  reason.
- **Unit harness.** `scripts/test/lazy-conformance.test.mjs` runs each unit row in Node with two
  devices:
  - Ada runs a scripted session while Bob has the page open.
  - Bob must stay within the background budget and fold the same state as Ada.
  - Showing the view and acting on it must each stay within their own budgets.
  - A failure names the first counter over its budget, for example `background: fetches 5 > 0`.
  - A self-check shows the harness catches a visitor that fetches every referenced photo as soon
    as it folds.
  - Every template directory must have a row.

  Measured today (Node 24, about 7 s, RSS about 290 MB):

  | Template | Background | Open | Interact |
  |---|---|---|---|
  | Notes | 0 fetches, 0 instantiations | 0 | opening the 200 KiB photo: 5 fetches, 206,204 bytes |
  | Session | 0 | 0 | deciding: 0 fetches |
  | Project Hub | 0 | 0 | opening the 150 KiB gallery image: 4 fetches, 154,805 bytes |
- **Browser.** The Desktop's `DESKTOP_LAZY` scenario now reads the same table (row
  `desktop/notebook`). Its byte budgets will be set from the first measured run.
- **Static check.** `scripts/test/lazy-static.test.mjs` reads the templates for eager patterns:
  a warm-up at start, builtin prefetch under trust, an eager image, Wasm compiled outside the
  files that run on open, a second copy of the demand helpers. Each exception has a reason.
- **Mutations.** The same test turns each lazy guard eager, one at a time: a peer's window loading
  for everyone, a hidden view materializing or holding a lease, a step run because it was seen,
  an oversized prefetch, an uncapped private release. The assertion for that guard must fail.

The unit rows show that the fold of every measured template is lazy. The remaining eager work
below is in page code (what a view does when mounted or on every change) and in upstream
prefetch and derivation rules.

## Tendriller templates

### Commons

| Where | What happens | Who pays, size | Status |
|---|---|---|---|
| `commons/worker.mjs:6`, `commons/page.mjs:474-478` (`attest: 'deferred'`) | A visitor that folds a shell command before its claim arrives runs the command itself (U4) | every visitor online in that window; shell 1.26 MB plus the tool (py.wasm 8.2 MB), bounded by fuel | upstream (U4) |
| `procs` topic, continuation steps | A `wasm-continuation-v1` derivation with no learned answer runs locally even under trust (U10) | every visitor that folds a step; 5M fuel, 4 MiB memory | upstream (U10), to confirm with a test |
| `commons/page.mjs:147` | Each derive queries `source/commons` `{kind:'refs'}` only to set `hasSource`. The topic's program uses SQLite, so every visitor loads it | every visitor; `sqlite-cas.wasm` 1.33 MB | **done**: refs are queried once, on the first run that may write the source |
| `commons/worker.mjs:6` (prefetch hints on) | The bound SQLite program starts a background SQLite prefetch. The procs job descriptors are fetched too (small, `links: false`) | every visitor; 1.33 MB | **done**: `prefetch: false`, as the Desktop has |
| `commons/page.mjs:140-178`, `:492` | One live view re-derives everything on every change: the `os/commons` state, procs, homes, wall, `readdir /shared`, source refs, `.plan` and files. There is no `persistKey` and no `watchTopics` | every visitor, every change; results capped at 32 rows | **done** in part: the live view pauses in a background tab (`whileShown`, until U12) and paints the last view at once (`persistKey`). Sections are not split: they are all on one screen |
| `commons/page.mjs:768` | `setInterval(render, 30_000)` runs in background tabs | every visitor, cheap | **done**: only while shown, and once on return |
| `commons/page.mjs:3-4` | Static imports of `os-bridge` and `sandbox-build`, used only by Build, Preview and Publish | every visitor, about 46 KB of source | **done**: loaded on the first Build, Preview or Publish |
| `commons/page.mjs:449` `session.simulate` | Runs the command locally to see whether it writes | the person acting | kept |

### Notes

| Where | What happens | Status |
|---|---|---|
| `notes/page.mjs:207` | A note's photo loads when its sheet opens (`createMediaUrlCache`) | lazy |
| `notes/page.mjs:599` | `deriveNotes` reads one page of 200, with a saved-copy first paint | lazy |
| `notes/page.mjs:618` | Calls `mediaUrls?.close?.()`, but the cache's method is `destroy()`, so blob URLs are never revoked (up to 64) | **done** |
| `notes/worker.mjs` | Prefetch hints load SQLite, which the notes fold needs | kept; 1.33 MB |
| `notes/page.mjs:588-593` | Devices and forks panels mount behind the menu; forks refresh only while shown | kept |

### Project Hub

| Where | What happens | Who pays, size | Status |
|---|---|---|---|
| `project-hub/page.mjs:2036-2037`, `:222-245` | `refreshFeed()` runs at open and on every change. It reads `members()` and the whole `agentFeed` (all retained events, 256 per page), but renders it only on the chat route; elsewhere it feeds a badge | every viewer, every change; grows with chat history | upstream (U12): the agent pipe shares the hub topic, so a topic filter does not help, and the chat widget speaks new replies hands-free while hidden. Needs a tail query by cursor and a pausable view |
| `project-hub/page.mjs:443-457`, `:1519-1545` | `/widgets` renders every widget, and each image calls `session.content.get` at once. External images have no `loading="lazy"`. `blobCache` is never revoked | viewer on that route; unbounded | **done**: images load near the screen (`whenNearScreen`) through the bounded media URL cache |
| `shared/helpers/hub-tools.mjs:174-196` `mountAssetTree` | Downloads and hashes every file of a tool's tree before returning | actor opening a tool; unbounded | later: the Service Worker serves the tree from memory, so it would have to pull each file on its first request. Only the person opening the tool pays |
| `shared/helpers/hub-tools.mjs:247-249` | Tool code runs only on a replayed (verified) hub state | actor | kept (security) |
| plans (`page.mjs:1048-1060`), machines (`:1204`), `deriveHubView` (bounded snapshot) | Load per route | — | lazy |

### Session

| Where | What happens | Status |
|---|---|---|
| `session/page.mjs:196` → `shared/ui/chat-session.mjs:51` | Chat mounts at connect even with its tab hidden, and awaits `loadVoice()` (141 KB) | kept for now: the chat widget itself is in the voice module, and hands-free sessions speak replies while the chat is hidden. Revisit with U12 |
| `shared/ui/chat-session.mjs:454-475`, `:511-517`; `session/page.mjs:143-157` | `members()` and the whole `agentFeed` on every change, whether or not the chat is shown | upstream (U12), as for Project Hub |
| `session/page.mjs:64-81` | Every layout panel updates on every snapshot; a phone shows one tab | **done**: only displayed panels render; a hidden one renders when its tab is shown |

### Home

| Where | What happens | Status |
|---|---|---|
| `home/dashboard.mjs:2863` | `directory` and `homeAccess` queries on every change, whatever tab is shown | **done** in part: a background tab reads the directory once on return. Every tab shows counts from it, so it follows changes while shown |
| `home/dashboard.mjs:8` | Static import of `@tendriller/core/source` (55 KB) for the Templates tab | **done**: loaded with the Templates tab |
| `home/dashboard.mjs:2655-2690` | Opening Templates walks the whole tree and reads every `template.json` | kept (on intent); an index would be better |
| `home/dashboard.mjs:1074-1088`, `home/page.mjs:3-14` | Tabs and first-run load on demand | lazy |

## Shared kit and packaging

| Where | What happens | Status |
|---|---|---|
| `shared/helpers/page-worker.mjs:89` | QuickJS compiles when the Worker starts | kept: every fold needs it; 529 KB |
| `shared/helpers/page-worker.mjs:110` | `createBuiltinRuntime` gets no `saveData`, and upstream's default checks only `connection.saveData`, not 2G | **done** in Tendriller (`saveData: savesData`); upstream U11 still applies to other callers |
| `shared/helpers/page-worker.mjs` | Every page joins the WebRTC mesh (`peers: { endpoint }`) | kept: peer-to-peer is the default transport |
| `shared/helpers/private-app-loader.mjs:136` → core `session/private-publication.mjs:276` | `privatePub.open` reads the entry, `app.html`, the CSS and every file up to 512 KiB, with no total cap | **done**: the entry, HTML and CSS, then small files up to 2 MiB in all (`EAGER_TOTAL_BYTES`); the rest through `privatePub.readFile` |
| `shared/helpers/local-sandbox.mjs:64-74` `sandbox.warm` | Opens a scratchpad branch and fetches up to 8 refs; no data-saver check | **done**: its only caller (Pi) warms on hover or focus, and now not under data saver |
| `shared/index.mjs` (the `@tendriller/kit` root) | Re-exports `code-editor` (608 KB minified), `xterm-terminal` (365 KB), `page-worker`, `pkg-registry`, `wasm-builder` and `hub-tools`. Templates use subpaths, but on-sandbox builds and the SDK's `kit` entry load all of them | fix now: keep heavy helpers as subpaths only. DX8 has uncommitted edits in this file |
| `shared/helpers/local-llm-server.mjs:240-307` | The model downloads on the first prompt | lazy |

## Desktop: what DX21 left

Paths are under `templates/desktop/`.

| # | Where | What happens | Who pays, size | Status |
|---|---|---|---|---|
| D1 | `app-timeline.mjs:245` `check(branch, entry)` on restore, with peers' points arriving as `pending` (`domain.mjs:228-233`) | Restoring a shared GUI window runs `verifyAction` (`app-actions.mjs:160-221`): a hidden frame restores the parent and replays the step. For Chess that is a Stockfish search in every viewer's browser; puzzles and NetHack add a second frame | every viewer that shows the window; one to two app instances (Chess 2.7 MB, NetHack 4.6 MB) plus the computation | **done**: a restored point is `attested` unless the visitor acts or the policy picks it; Verify replays it |
| D2 | `app-timeline.mjs:506-507` returns `false` when the frame is offscreen or the tab hidden, so `shared-gui.mjs:283` calls `restore()` | Every new point in a background tab destroys and remounts the frame and fetches the head checkpoint (up to 4 MiB), then D1 | everyone with the window on stage | **done**: `advance` answers `later` and the window looks again when shown, without a remount |
| D3 | `page.mjs:1050-1058` | A window a peer opens goes on stage in every wide tab, which loads its app and checkpoint (Freedoom: a 14.8 MB WAD plus a 612 KB engine) | every visitor at desktop width | **done** (owner decision): it goes on stage as a summary (title, latest step, signer, seats) with Open. The app loads for its opener, a seated player, or a visitor who opens it (Open, its tab, a link) |
| D4 | `page.mjs:1154`, `package-view.mjs:30-36` → `portable-apps.mjs:34,77-89` | Hidden package windows mount, and to fill a card they read the package (up to 1 MiB, in 24 KiB chunks), hash it and `WebAssembly.compile` it | every visitor, per package window | **done**: the card loads when opened, or when the visitor acts |
| D5 | `package-view.mjs:296-309` `loadImage` → `step-program.mjs:64-79` | Reads and hashes the head image at mount and on every point while hidden; it has no `visibility()` | every visitor; up to 64 KiB per point | **done**: the head frame is read when the window is shown |
| D6 | `page.mjs:553`, `process-views.mjs` (TUI, canvas, view) | Hidden terminal, TUI, canvas and view windows render on every snapshot (DOM and CPU, no fetch) | every visitor | **done** in part: they mount on first show. Once mounted, a hidden one still takes updates, because its pending edits reconcile on them |
| D7 | `page.mjs:1883` `warmLocalApp('fifteen')` | Idle-time fetch of `fifteen.json` (178 KB) and a hidden frame boot for 60 s, gated by `canWarm` | every visitor | **done**: nothing warms at start; launchers warm on hover or focus |
| D8 | `index.html:1329` | The welcome art (`chronolog-os.webp`, 268 KB) loads with `fetchpriority="high"` inside a hidden dialog that returning visitors never see | every visitor | **done** |
| D9 | `dock.mjs:40` (from `page.mjs:2034`) | Fetches `_tendril/forks` to put a count on a button | every visitor; small | kept: the button is on screen at desktop widths, and the answer is one small JSON |
| D10 | `simulation-view.mjs`, `shared-gui.mjs:247-264`, `:393` | A fixed-runtime app can mount while hidden, and a `visibility(false)` sent before the simulation exists is dropped, so it boots hidden and never parks. Nothing parks it when the tab is hidden | spectators; Freedoom 14.8 MB plus the engine | **done**: a simulation mounted off stage starts parked, and a spectator parks in a background tab. Spectators running the engine while shown is kept by design |
| D11 | `simulation-view.mjs:516` | Rewind builds one replay per snapshot thumbnail (90 to 180) | the person acting | **done** |
| D12 | `app-timeline.mjs:129` | The author's own point is re-verified at once in one or two hidden frames; Chess repeats the search it just ran | the author | decide (verify policy) |
| D13 | `verify-policy.mjs` | Nothing sets `data-verify` and `setVerifyMode` has no caller. The other Verify paths (`package-view.mjs:113,212`, `simulation-view.mjs:554`, chess `verifyRecent`) ignore the policy | — | **done**: replaced by the kit's `demand.mjs`, which reads the policy and sends Verify to the session |
| D14 | `desktop-session.mjs:1-13` (DX8 is editing it) | Loads xterm, canvas, view, LLM, simulation, package and notebook code at boot, about 230 KB of source | every visitor | later: loaded after the page is interactive; splitting it needs the window mounts to become async, and DX8 is editing the file |
| D15 | `page.mjs:270` `wakeableHere({ shown })` | A writer that only shows someone else's process window runs its due continuations: here, visible means execute | writers who view | waits for DX24: an `act` lease runs a step at once, and a shown one only after the grace for a late claim. A page-side grace would duplicate it |
| D16 | `page.mjs:2064-2067` demo mode → `python report.py` | Arriving at an empty Desktop starts a CPython job | arrivals in demo mode | kept: the template opts in |
| D17 | `page.mjs:2082` `osUpdateAvailable` | Administrators fetch `os-image.json` | admins; tiny | kept |
| D18 | `page.mjs:298-312` `derive()` | Every change queries mail, journals (up to 16 × 64 rows), db, jobs, wm and procs | every visitor; bounded reads, no fetch | kept; could be gated per view later |

Already lazy: the theme wallpaper (CSS, about 40 KB), the Freedoom and Life manifests, app bundles
(loaded when shown), the source tarball (on its button), the Pi model (on the first prompt), drawer
and puzzle-picker warming on hover, the notebook kernel (on a cell run) and File Explorer (one file
on open).

## Chronolog OS outside the Desktop

No pages read `packages/wasm-os-apps`, `packages/wasm-os-tools`, `packages/core`, `packages/specialty`, `lib/` or `dist/` at runtime: they are artifacts or build tools. Sandbox directories, SQLite-CAS readers and format lenses live in Tendriller (`tools/cli/lib/sandbox-build.mjs`, `session/sandbox-build.mjs`, `shared/helpers/format-lens.mjs`); nothing eager turned up there beyond the build-time work. The only "tape" here is emport's input tape.

| Where | What happens | Who pays, size | Status |
|---|---|---|---|
| `packages/wasm-os/src/proc-tree.mjs:349,420,473` (`stepProc`, `runQuantum`, `createProcTreeDriver`) | Default `attest = 'deferred'`. A trusting replica that folds a step before the claim runs it (U4). Callers are Node drivers and the CLI; Desktop pages submit with `attest: true` | hosts driving processes | fix now: default to the session's attest. DX8 has uncommitted edits in this file, so it is not changed here |
| `proc-tree.mjs:387-413,430-437` `inspectSchedule` | The driver steps every due process, whoever owns it (up to 16 per tick) | the host running the driver | fix now: a `wakeable(proc)` option, as `wakeableHere` does in Tendriller (DX8's file) |
| `drive-read.mjs:16-21` `readDriveRange` | A range read of a file stored by reference fetches the whole blob. Callers include `registry.mjs:379` (a 258-byte ELF header), `http.mjs:340` (8 KiB), `preview.mjs:41` and `fork.mjs:94` | the person acting; up to 16 MiB per call | upstream (U14): the pinned kernel exports neither `statBlobDag` nor `openBlobDagSync`, and `content.get` fetches the whole closure |
| `fork.mjs:11-53,127-130` `diff()` | Walks both VFS trees in full (`readdir` and `stat` on every entry) whenever the roots differ | the person acting; unbounded | **done**: one `tree` query per side; the walk remains for a drive without it. Later: a Prolly diff that skips shared subtrees (upstream) |
| `converge.mjs:164-218` `copyDags` | Re-walks a package's whole closure even when the root is already local (deliberate, `:161`), on every apply and `resolveCoreLock` | the person acting or the CLI; thousands of nodes for the Python stdlib | kept: the re-walk is local (`getSyncView`), and a remembered closure would be wrong once a store evicts nodes |
| `jets.mjs:31-40,56-71` `programRoot` | At native session open, reads the shell and about 10 tools and runs `putBlobDag` into a throwaway store to learn their roots | native hosts, every open; about 14.5 MB (cached by mtime) | **done**: `computeBlobDagHash` (the file is still read and hashed, cached by mtime) |
| `zk.mjs:82-84` `zkDeriveOptions` | Reads the 1.55 MB verifier at session open whenever proofs are configured | replicas that check proofs | **done**: a part of Chronolog, loaded with the first check |
| `os-browser.mjs:433-451` (`ephemeral: 'auto'`), `notebook-kernel.mjs:321-334`, `http.mjs:320-325`, `vm/src/db.mjs:71-79` | `simulate`, then `submit` runs the step again | the person acting; twice the fuel | **done**: `submit({ from: trial })` |
| `packages/vm/src/machines.mjs:165` `bootMachine`, `:227` `runOnMachine` (`'deferred'`) | A trusting replica that folds a boot or run before the claim boots or runs Linux itself | every viewer; boot up to 200 G cycles, RAM up to 1 GiB | upstream (U4) |
| `packages/vm/src/machine-host/entry.mjs:77,103` | Machine records have no `hotPages`, so the machine content hint prefetches the snapshot and `ramRoot` with everything they link | viewers, when hinted (U7); RAM size (256 MiB default) | upstream (U8) |
| `scripts/desktop-apps/emport/page.mjs:40-64` | At window open the app starts and a 60 fps loop advances it with no input, even for a spectator, until the author's checkpoint arrives | viewers while shown; the app's size, 60 frames/s | **done**: after a restore the loop stops until local input (pointer moves do not count) |
| `scripts/desktop-apps/nethack-checkpoint.mjs:157-178` (generated) | `restore` waits for a fresh game's startup, then restarts from the save | viewers on restore; one NetHack startup | later: needs a restore-pending flag in the Desktop frame protocol and a NetHack rebuild |
| `os.mjs:99-150`, `preinstalled.mjs`, `clang-image.mjs:38-70`, `jobs.mjs:118-140` | Install reads and stores the whole image (about 143 MiB) | the creator, once per CAS | kept (install only) |
| `imports.mjs`, `env.mjs`, `python-libs.mjs` | Lock-time downloads and decompression (64 MiB budgets) | the lock author | kept (the result is a demand-paged tree) |
| `install-built.mjs:49-67`, `tests/wizer-snapshot-fixture.mjs` | Compile on install; restore every nonzero page | the person acting | kept (JS memory cannot fault pages in) |
| `os.mjs:235-247` `osImageDigest` | Hashes sources and the shell on each owner open | the owner; about 1.3 MB | kept |

Already lazy: `jobs.mjs` (dynamic kernel import), `notebook-kernel.mjs` (the kernel runs on a
cell run; `kernelOutputs` renders without it), `http.mjs:35-43` (only the owner's device fetches),
`os.mjs:286` (`upgradeOs` only when the digest changes), `zk.mjs:68-71` (memoised loaders), the
9P drive (`machine-host/drive.mjs`, every operation reads on demand), the machine host's file cache
(256 KiB per file, 4 MiB in all, ranged reads above that) and `vm/src/db.mjs:26-29` (SQLite on
first use).

## Upstream Chronolog changes (described, not made)

DX21's U1 to U4 still apply. New items:

- **U5. The builtin scan fetches whole import maps.** `log-builtin-hints.ts` `#scan` (vendored
  `chunk-FIYGRUI3.mjs`, about line 930, in Tendriller's pin) calls
  `fetchContent([b.module, ...Object.values(b.imports)])` and follows links. That fetches every
  standard module the map names, although `moduleBuiltins` walks only the modules reachable from
  `b.module`. Every viewer pays this at open while SQLite is not yet loaded.
  - Proposal: drop the up-front fetch, and fault each reachable module with `links: false`.
  - `tests/lazy-replicas.test.mjs` opens without `prefetch: false`, so part of DX21's "47 nodes,
    488,577 bytes" background figure may be this scan rather than the fold.
- **U6. Declared machine prefetch runs under trust.** In `#scan`, a binding with a
  `riscv-linux-v1` descriptor starts a low-priority prefetch of the emulator closure unless the
  policy is `claims-only`.
  - Proposal: under `trust`, prefetch only for a recent local run or an explicit request.
- **U7. `afterSync` counts `attest: true` as "this device runs machines".** `runsHere` is true for
  `attest: true` or `'deferred'`, so a trusting replica prefetches machine images for tail commands
  others wrote, whose claims it will take.
  - Proposal: under `trust`, only for commands this device authored, or that have no claim.
- **U8. Machine checkpoints name no working set.** `MachineInstance.checkpoint()`
  (`materializer/src/machine-bridge.d.ts:149`) returns only the snapshot and RAM roots.
  - Proposal: also return the pages the run touched, so the vm topic can record `hotPages`.
- **U9. Two smaller items.**
  - `simulate` could hand its claim to `submit`, so acting runs once.
  - `processProofs.verifierWasm` could accept a loader.
- **U10. Continuation derivations never use claims.** In `derivation-table.ts` `#resolve`
  (vendored `chunk-BKXQOHZC.mjs:4241-4255`), a `wasm-continuation-v1` derivation with no learned
  answer executes under every policy except `claims-only`, which refuses it.
  - Proposal: take a claimed continuation step with its checkpoint the way other derivations take
    claims, and run it only on demand.
  - Confirm first with a test that folds a peer's continuation step.
- **U11. Data saver ignores 2G.** `defaultSaveData` (`chunk-6EISH7D4.mjs:55-58`) reads only
  `connection.saveData`.
  - Proposal: also treat `effectiveType` `slow-2g` and `2g` as saving data.
- **U12. Live views cannot pause.** `createLiveView` has no `pause`/`resume`, so a hidden view
  re-derives on every change. `session.changes()` has no topic filter, so chat and feed loops wake
  on every write.
  - Proposal: `active` with `pause()`/`resume()` (re-derive once on resume), and a topic filter on
    changes.
- **U13. No counters for executed and trusted steps.** A lazy harness can count Wasm
  instantiations and fetches, but not derivations run here against claims taken.
  - Proposal: the session counts both (`executedSteps`, `trustedSteps`) and reports them with
    attestation state. DX24 owns this; the harness already has fields for them.
- **U14. No ranged read of a public blob.** `app.content.get(hash)` fetches the blob's whole
  closure, and the kernel entry exports `readBlobDag` but not `statBlobDag` or `openBlobDagSync`.
  - Proposal: `content.get(hash, { offset, length })` that faults in only the chunks the range
    touches, or export the two readers. DX24's audit already lists "fault nodes in as the reader
    reads" for `content.get`.

## What changed in this track so far

- `lazy-counters.mjs` moved from the Desktop to the shared kit, and every page Worker serves
  `lazy.counters`.
  - The counters use generic names.
  - Content fetched from the log service is counted at the page log's `fetch`.
  - The `held` probe reads only the local store.
- `scripts/test/lazy-budgets.mjs` and `scripts/test/lazy-conformance.test.mjs` hold Notes, Session
  and Project Hub to their budgets. Commons and Home are pending, with reasons.
- `scripts/test/page-log-fixture.mjs` takes a `wrapFetch` option.
- The Desktop's browser scenario reads its budgets from the same table.

- The kit has one demand helper, `shared/helpers/demand.mjs`, over Chronolog's demand model
  (`docs/LAZY_REPLICAS.md` in Chronolog, DX24):
  - A view's state maps to a lease: `visible` observes its target, `interacting` acts on it, and
    hiding or closing releases it.
  - Verify goes to `session.demand.verify(target)`, and the policy is Chronolog's
    (`'never' | 'always' | { sample: n }`).
  - Costs and attestation come from `session.costs()` and `session.attestation()`.
  - Until the pinned session has these, `demand-session.mjs` stands in. Swapping it is a
    one-file change.
  - The Desktop's `verify-policy.mjs` is gone; each Desktop window has a demand view.
- A shared app window a peer opens shows a summary until the visitor opens it (D3). Restored
  points are shown, not replayed (D1). Hidden windows wait instead of remounting (D2). Nothing
  warms at start (D7). The welcome art loads lazily (D8).
- Commons loads no SQLite or builtins for a reader. Project Hub images load near the screen.
  Notes revokes its photo URLs. A private release opens with at most 2 MiB of small files.
- Emscripten windows stop their frame loop after a restore until local input.
- `scripts/test/lazy-static.test.mjs` (Tendriller) reads the templates for eager patterns and
  mutates each guard, requiring its assertion to fail. `tests/emport.test.mjs` has a mutation for
  the paused restore.
