# Desktop applications verification · draft

This log records verification runs as they happened, with the commits they ran on. Several features those runs exercised were later removed from the Desktop: the evidence panel and shared observations, the live preview Join buttons and their direct WebRTC path, execution providers and native Rust builds, machine history, and the RustPython interpreter (Python is now the image's CPython). Shared windows now carry live drafts over signal groups on the page's peer mesh. For current behavior, read [Desktop apps](DESKTOP_APPS.md), [generic interactions](GENERIC_INTERACTIONS.md) and [shared interactions](SHARED_INTERACTIONS.md).

## Desktop peer integration · local draft · December 12, 2026

### Behavior and invariants

The browser tests in Tendriller run against packed artifacts on loopback. Signed participants in separate Chromium contexts open one page with distinct keys. A live stroke must reach the other browser while its pointer is held. Opting out of previews must leave durable updates intact. Reopening must preserve the transcript, files and game turns without duplicate execution. The guest policy for a newly launched shared process follows admission to the process topic. A promoted private process with writer-only controls must continue to reject guest input.

These changes affect the desktop, input scheduling, spawn options and fetch policy. They leave the OS reducer, model state space, reads, writes, outputs, fuel and receipt format for identical submissions unchanged. An ephemeral preview never authorizes a transition. A delayed receipt is checked by its existing operation ID. The peer harness and regression tests live in Tendriller, with no new OS test files or shipping pin updates.

### Verification evidence

Run from Tendriller on Node 24 with the pinned session and Chromium.

```sh
npm run build:artifacts
npm run check:boundaries
npm run check:bootstrap
node --test --test-concurrency=1 scripts/test/{desktop-domain,gui-runtime,provisional-process,canvas-view,boot-fetch,page-build-preload}.test.mjs
```

All three build and boundary checks passed. The six regression files passed 86 tests with no skips. The desktop peer runner records TAP logs and a result table under `test-results/desktop-peers-*`. See Tendriller’s `docs/DESKTOP_PEERS.md` for the individual scenarios.

Nine scenarios passed across separate local runs during the fixes. Each runner invocation used its own evidence directory. The direct case failed before the handoff fix when a second drawing was rejected at settlement. Removing the preview’s saved base from the terminal revision in a Node loader mutation triggered the assertion about signing against the pre-preview checkpoint.

```sh
npm run test:desktop-peers -- shell pi
npm run test:desktop-peers -- calc
npm run test:desktop-peers -- piskel
npm run test:desktop-peers -- life
npm run test:desktop-peers -- layout startup nethack
npm run test:desktop-peers -- startup
npm run test:desktop-peers -- direct
```

The direct test observed native WebRTC sends before pointer release, checked two saved strokes and compared their pixels after reload. It also checked the terminal calculation and the Data Explorer row count. The other runs checked a single file append after shell handoff, Calc CSV contents from the second replica, Piskel conflict recovery, Life after reconnect, NetHack turn history and private puzzle recovery when configuration was unavailable. Pi used the demo responder.

### Remaining verification

No public deployment, cross-network connectivity test, remote CI run or alternative upstream build is claimed here. The earlier full OS portable run exhausted memory. This desktop work changes no Rust code.

## Desktop startup · publication 63 · December 12, 2026

### Behavior and invariants

Private apps can run while the machine opens. A returning visitor sees a bounded index of window types. The first verified view replaces it. Shared launches wait for that view. No OS reducer, fuel charge, read or write set, output or receipt changed. Fetch order and cache hits must leave the same authenticated state. Public checkpoint bundles prioritize executable dependencies within a 2 MiB payload allowance. A large machine still needs external content.

### Verification evidence

Run from Tendriller with Node 24 and Chromium. Each command ran three times. The local fixture serves the compressed publication with 40 Mbps throughput and 30 ms latency. It excludes the host and shared log. The live test uses the actual network. Each run opens a fresh context and a second tab, opens a prepared private Fifteen board and checks that reshuffling advances history from 1/1 to 2/2.

```sh
node scripts/bench/desktop-startup.mjs ../agent/pages/chronolog-os-demo/dist
node scripts/bench/desktop-startup.mjs https://chronolog-os-demo-f4fg.tendriller.site/
```

| Milestone in milliseconds | Budget | Fixture runs | Live runs |
| --- | ---: | --- | --- |
| Desktop frame | <500 | 196, 193, 217 | 4425, 651, 692 |
| Private controls | <2000 | 190, 176, 207 | 4419, 645, 684 |
| Private controls on return | <300 | 166, 128, 122 | 136, 222, 262 |
| Prepared Fifteen, slower of the two launches | <100 | 10, 13, 14 | 13, 8, 10 |
| First verified room | measured separately | unavailable | 107957, 11676, 3428 |
| Verified room on return | measured separately | unavailable | 5149, 1028, 1110 |

All three live budget checks exited 1. Frame timing uses the second animation frame after the page module starts. Controls may register earlier. The launch timer starts on click. Cold preparation completed 989–6824 ms after navigation on the live page. A separate Chromium trace with service workers blocked counted 24 distinct module URLs and 26 repeat requests through room readiness, down from 77 and 101 on publication 62. These counts include multiple execution contexts and do not measure bytes transferred.

Two fresh live contexts with service workers blocked restored the shell by 4.8 s. The second showed the existing directory listing including `vendor`. In a private terminal on the first, Python returned 43 for `6 * 7 + 1` in 3.5 s, then printed `value 42` from a multiline script in 0.5 s and exited. Both browsers logged a focus permission warning during startup.

| Variant | Evidence |
| --- | --- |
| Package integrity and portable tests | Agent `sha256sum --check SHA256SUMS` passed. Earlier OS Node 24 `npm ci --ignore-scripts` passed. `npm test` reached the portable run after inventory and models, then ran out of memory. |
| Models, mutations and architecture variants | OS changes here are documentation only. No OS transitions, guards, charges, cancellation, Rust, CPU, SQL or drive semantics changed. |
| Handoff and unavailable room | Tendriller `npm run build:artifacts` and `DESKTOP_STARTUP=1 DESKTOP_E2E_PORT=8806 node --test scripts/test/browser/desktop-wm-e2e.test.mjs` passed. The same private frame survived handoff, the queued launch ran once and a permanent configuration failure left private editing available. |
| Cache, packaging and GUI | Tendriller `node --test --test-concurrency=1 scripts/test/{desktop-domain,gui-runtime,boot-fetch,page-build-preload}.test.mjs` passed 59/59. |
| Chronolog revisions | Isolated f5c6b618 comparison with the session patches passed `pnpm typecheck` and `pnpm exec vitest run packages/peer-session/src/{log-checkpoint,content-fetch,wasi-proc-v3-e2e}.test.ts packages/verify/src/page-log-declared-content.property.test.ts --maxWorkers=1` (34/34). The live build uses a compatibility export with checkpoint patches based on 1f8d9175. The ordinary agent pin alone does not reproduce that export. |

### Remaining verification

The public host still runs the earlier protocol. Edge cache and offline runtime changes await a coordinated host release. Cold desktop and shared readiness still need work. Full OS portable qualification remains open. Separate wider browser checks encountered a pending canvas receipt and a private publication assertion expecting a CAS reference instead of a tree reference.

## Private execution and first use · December 12, 2026

A fresh Chromium guest opened the [Desktop demo](https://chronolog-os-demo-f4fg.tendriller.site/), selected the private Python shell, and evaluated `6 * 7 + 1`. Both versions returned 43. A second script printed `value 42` and exited to the shell. These observations are separate runs on a variable connection.

| Measurement | Publication 59 | Publication 60 |
| --- | ---: | ---: |
| Content requests before the expression | 25 | 25 |
| Content requests from first expression through exit | 127 | 8 |
| Compressed content bytes in that interval | 3,451,644 | 3,448,792 |
| First result | 8.6 s | 4.5 s |
| Second script | 0.5 s | 0.5 s |
| Time to prompt including page load | 7.4 s | 32.9 s |

The request count measures the change most directly. The second run spent about 15 seconds waiting for the initial publication assets. Neither timing is a service guarantee. NetHack and Vector documents were fetched in the first run and absent in the second. Run `node scripts/bench/desktop.mjs https://chronolog-os-demo-f4fg.tendriller.site/` in Tendriller for a fresh guest probe with two isolated expressions.

Chronolog batches sibling nodes already identified by a public index. A scratchpad fills only its own overlay. The regression compares cold and warm outcomes on 28 leaves, checks the sum of 378, checks that the parent remains cold, and simulates a failed batch. It requires two batches of 24 and four nodes for a successful scan. An unavailable neighbour must not prevent a required read. No OS transitions, fuel rules, receipt formats or shipping pins changed.

In the upstream comparison checkout, `pnpm typecheck` and the following 33 tests passed. The compatible publication checkout passed type checking, targeted lint and the 29 peer-session tests. The draft's full portable suite limitation below still applies.

```sh
pnpm exec vitest run packages/peer-session/src/{log-checkpoint,content-fetch,wasi-proc-v3-e2e}.test.ts packages/verify/src/page-log-declared-content.property.test.ts --maxWorkers=1
```

### Slow connections and shared saves

In a second v60 guest probe the prompt took 74.6 seconds, the first answer took 14.9 seconds with eight reads, and the next answer took 81 ms with zero reads. One earlier attempt timed out waiting for an unrelated TUI launcher to enable. The benchmark now waits directly for the private Python launcher. Two independent fresh contexts opened the shared shell at 32.7 and 120.5 seconds, respectively. The second showed the existing listing while the first ran the private Python script. A separate request for the compressed page module took 15.0 seconds for 1,476,065 bytes, including 5.0 seconds of TLS setup. Cold start on this connection remains slow.

The packed split-domain dungeon test timed out on turn two and then turn three with pending receipts. A recoverable GUI save now reports a slow receipt after eight seconds and keeps waiting for the same operation for up to 45 seconds. The recovery copy survives rejection or timeout. In Tendriller, `node --test scripts/test/gui-runtime.test.mjs` passed 18 tests including a delayed receipt, single submission, rejected receipt and interruption. The packed dungeon command below then passed. Two players exchanged turns and a narrow reload left the NetHack tab unmounted with no document request until selection. It restored turn three. The packed run used the default worker RPC timeout. The final unit run also checked an explicit RPC timeout one second beyond the UI deadline.

Publication 61 includes the receipt change. The final guest benchmark measured 29.25 seconds to the prompt, 11.85 seconds and eight content reads for 43, then 85 ms and zero reads for 42. The corresponding v59 launcher probe measured 22.41 seconds, 24.42 seconds with 127 reads, and 82 ms with zero reads. Only configuration JSON loaded at startup on v61. The compatible browser export includes the patched peer session. A rebuild with the unmodified workspace pin alone would lose the read batching changes.

## Shared shells and idle-turn saves · December 12, 2026

### Behavior and invariants

A shared shell retains a bounded projection of each accepted OS result. The stream belongs to one window incarnation. Receiving a transcript must never execute a command. An operation that started in a stale directory must leave the drive and transcript unchanged. When the drive and window manager belong to different log domains, a GUI save waits for the file chunks to settle before advancing the window pointer. A failed pointer update may leave unreferenced chunks. Restoring a point checks the build, length and digest.

### Verification evidence

Run these commands in Tendriller on Node 24 after building its packed engine and tools.

```sh
TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test --test-concurrency=1 scripts/test/{os-bridge-and-view,desktop-domain,page-build-preload,frontend-helpers}.test.mjs
node --test --test-name-pattern='two browsers share a dungeon' scripts/test/browser/gui-runtime.test.mjs
DESKTOP_SHELL=1 DESKTOP_E2E_PORT=8974 node --test scripts/test/browser/desktop-wm-e2e.test.mjs
DESKTOP_DUNGEON=1 DESKTOP_TEST_SESSION="$candidate" DESKTOP_E2E_PORT=8974 node --test scripts/test/browser/desktop-wm-e2e.test.mjs
```

The first command passed 90 tests. The browser fixture used the real NetHack document and a test save store. In the packed shell test, two users saw the same Python result, working directory and append. Reopening retained one copy of the append.

For the dungeon test, set `candidate` to an absolute path to the peer-session archive produced with `node tools/package-peer-session.mjs --allow-dirty` in a comparison checkout of Chronolog at `a070a4d6` with the pending-receipt timer fix. The clean base timed out waiting for turn one. A diagnostic run found a locally accepted 13,027-byte save with no pending transmission and no final receipt. With the candidate, two signed-in browsers advanced the same dungeon through three turns and reloaded at turn three. In Chronolog, `pnpm exec vitest run packages/peer-session/src/log-application.test.ts --maxWorkers=1` passed 44 tests, including a quiet stream with a delayed watermark.

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | Node 24, isolated copy, `npm ci --ignore-scripts` and `npm test`. Inventory, nine pins and package checks passed. Both portable runs hit the test group memory limit, first at 3.5 GB and then at 6 GB. The mutation stage did not run. |
| Bounded models and negative controls | All seven OS model checks passed. This change schedules a receipt check and projects existing OS results. It adds no OS transition, fuel charge, read or write rule. |
| Source mutations | No OS implementation guards changed. The new Chronolog test for a 500 ms watermark lag aborted before the timer fix and passed afterward. |
| Reentry, stale workers and retries | The packed shell retained exactly one append. The split-save regression refuses an ambiguous transport retry. No worker reentry rules changed. |
| SQL, drive updates, chaos and restart | The drive replay, stale save and cold reopen cases passed in Tendriller. The six focused Chronolog suites covering checkpoints, content, chaos, bridge and assumptions passed 55 tests with one worker. A separate `npm run test:chaos` passed five OS tests including seeds 7 and 31. |
| Rust, native engines, WASI and Linux | No native implementation changes. No new native equivalence claim. |
| Python and independent builds | The packaged RustPython interpreter evaluated an expression in a private browser and the packed shared shell. The isolated `node --test --test-name-pattern='python3 -i interactive' tests/interactive-apps.test.mjs` passed. The prompt runs a fresh interpreter per submission. Persistent Python continuation work remains outside this result. |
| Vendored and upstream Chronolog | The OS pin remains `1f8d9175`. Publications 58 and 59 use the compatible checkpoint changes on that base. The newer notary comparison ran separately. |

### Remaining verification

Two fresh browsers on publication 58 received both `ls` and `ls -l`. One had an HTTP/2 ping failure and took 104 seconds to reach the shell. On publication 59 two clean browser contexts reached the shell in 27.1 and 27.9 seconds. The shared transcript contained both listings from the previous publication. Private Python returned 43 in 15.1 seconds and a second, multiline submission printed `value 42` in 0.5 seconds. These are individual samples. The page and worker each load one module. The public room’s dungeon was left untouched. A separate local test of the published runtime restored three split-domain saves including a multi-chunk save. No full upstream verification or release pin update is claimed.

## Desktop terminal layout

The browser projects Pi’s saved transcript onto the available rows. A spectator can resize the pane without changing the saved frame. Editor cursors retain their grid positions. This change lives in the Tendriller terminal widget. OS transitions, state, stdout, reads, writes, fuel and receipts are unchanged for the same guest inputs.

In Tendriller on Node 24, `node --test --test-name-pattern='a shared transcript' scripts/test/browser/gui-runtime.test.mjs` reproduced a cursor on row 17 of 32 and then eight pixels of overflow at both edges. The corrected test passed across tall, short and narrow panes, a light theme, a fixed-grid editor and a shell split cancelled during resize. The test checks both the xterm buffer and the visible screen bounds.

After `npm run build:artifacts`, `DESKTOP_PI=1 DESKTOP_E2E_PORT=8974 node --test scripts/test/browser/desktop-wm-e2e.test.mjs` passed. The owner opened the pairing guide and launched Pi. Chromium checked the bottom row and screen bounds. The demo responder wrote a file and a second session saw its name in the shared transcript. No external model or paired chat client was exercised.

The 36 frontend, effect and provisional-process tests passed. All nine cases in `scripts/test/browser/gui-runtime.test.mjs` passed across runs. An earlier NetHack observation mismatch passed on retry. The combined rerun was interrupted, and three cases needed the build’s missing local kit symlink restored before rerunning.

## Ordered retries in Desktop

The author can choose to submit one new input after a definitive stale refusal. A retry runs on a different state, so its output, reads, writes and fuel can differ from the original prediction. Replicas must agree on the accepted operation at its actual parent. A retry does not establish that the operations commute. The Desktop client selects an existing transition. No OS reducer, receipt, effect dispatch, bounded model, Rust code or OS test inventory changed for this preference.

On Node 24 in Tendriller, `node --test --test-concurrency=2 scripts/test/{desktop-domain,gui-runtime,provisional-process,frontend-helpers,provider-runtime,simulation-runtime}.test.mjs` passed 89 tests. The retry cases cover private and demo defaults, conflicting edits, lost replies, a second race, changed execution authority and a missing ancestor.

`DESKTOP_PACKAGE=$PWD/../chronolog-os/examples/portable/mandelbrot.json DESKTOP_E2E_PORT=8995 node --test scripts/test/browser/desktop-wm-e2e.test.mjs` passed. Two Chromium sessions matched the known zoom digest after a concurrent reset in high trust. Switching to strict held the conflicting operation for a fork. The test also verified independent replay and reopening. The local fixture honors server-requested backoff during setup.

`node --test scripts/test/browser/gui-runtime.test.mjs` passed all eight cases on a full rerun, including same-cursor insertions and a stale Net click. Piskel and Qt had failed under memory pressure and also passed a targeted rerun.

The rendered demo preview and GitHub use the same teal icon and hero bytes. Production verification remains blocked by the free-tier Durable Objects write limit.

## Replayable processes and the Desktop evidence panel

### Behavior and invariants

A trial can observe two orders of an input pair from independent restores. The original trace must reproduce supplied SHA-256 observations. The live process, checkpoint, files, effect journal, signed output, read and write sets, fuel and receipt remain unchanged by the experiment. An optional, separate signed window manager update carries the bounded observation. It has no authority over the process. A failing restore, cancellation, external effect or exhausted budget cannot count as agreement. A matched application projection can omit hidden state. [Replaying a process on a disposable copy](GENERIC_INTERACTIONS.md#replaying-a-process-on-a-disposable-copy) describes the limits that still apply.

### Verification evidence

| Variant | Local evidence on Node 24.23.0 |
| --- | --- |
| Inventory, package integrity and portable tests | In isolated working copies, `npm ci --ignore-scripts && npm test` passed over OS `3ed2b51` with 191 portable tests and over `805c4a5` with 197. A concurrent dependency installation interrupted two tests in the original checkout. Their reruns and both isolated suites passed. |
| Models and negative controls | All seven bounded models and their negative controls passed. Experiments consume disposable projections. The guest transition system, public continuation fences and effect delivery states have no additional transitions. |
| Source mutations | The two full gates caught 84 and 90 mutations respectively. The eight replay additions check build identity, recorded digests, rest, effect absence, aggregate cost, cancellation, class range and result flags with designated assertions. |
| Reentry and recovery | The Kilo comparison reproduced a different result for reversed letters, refused a file save and left no child or file. The native journal recovered after reopening with exactly one dispatch. The virtual request test lost the completion response, retried the same ID and rejected altered receipt fields. Wake tests exercised stale incarnation and staged topic writes. |
| Atomic SQL, drive, VFS and restart | Both full gates passed the SQL and drive assertions and five chaos tests including seeds 7 and 31 and the lost reply restart. |
| Rust, ARM64, RISC-V, WASI and Linux | No Rust, CPU, guest ABI or boot code changed for replay. No separate Rust or machine workflow was run for this change. |
| Python, native engines and independent builds | No changes to these backends. No independent engine equivalence or reproducible toolchain claim. NetHack used the pinned upstream archives with checksum verification. |
| Vendored and upstream | The full gates verified nine packages at `55c44bb1`. The prototype, tests and Desktop changes share the same OS interaction source. The separate upstream pin change is tracked below. |

Tendriller over `ea635783` passed `npm run build:artifacts`, `npm run check:boundaries`, `npm run typecheck`, `npm run programs:check`, `npm run contract:check`, `npm run check:bootstrap`, 18 tests in `node --test scripts/test/session-pin.test.mjs` and 125 in `TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test --test-concurrency=2 scripts/test/{desktop-domain,os-bridge-and-view,provisional-process,gui-runtime,provider-runtime,simulation-runtime,frontend-helpers,effect-runtime,native-rust}.test.mjs`.

The packed Chromium run `DESKTOP_COOP=1 DESKTOP_E2E_PORT=8993 node --test scripts/test/browser/desktop-wm-e2e.test.mjs` initially timed out closing a canvas during receipt finality and then a terminal during automatic resize. The implementation now waits briefly on the original operation and takes draft controls out of the terminal layout. Both subsequent runs passed live canvas, terminal and view updates, distinct game seats, paused comparisons, replay and disconnect. Fingerprints were `9d3c5bfe71a7c45d` at tick 189 and `2d130bb2d0ceae9a` at tick 190 in separate matches. The latter run also required the second browser to see the room observation.

A staged, offline install of the packed dependencies with `npm ci --ignore-scripts --offline --no-audit` and `buildWorkspacePage` with the prepared demo context built the chronolog-os-demo bundle. The NetHack asset matched the source package byte for byte. No hosted reducer upgrade or publication was performed.

After the concurrent upstream change to `1f8d9175`, an isolated OS checkout over `c43f92a` passed `npm ci --ignore-scripts`, `npm run chronolog:check` and all 26 tests in `node scripts/test-strict.mjs tests/interaction.test.mjs tests/desktop-apps.test.mjs tests/interactive-apps.test.mjs`. Tendriller over `f6e8a50f` passed the 18 session pin checks and all 66 tests in `node --test --test-concurrency=2 scripts/test/{desktop-domain,provisional-process,gui-runtime,effect-runtime,provider-runtime,simulation-runtime}.test.mjs`. The two installed interaction sources compared byte for byte. The full OS and co-op runs above used the previous pin.

All six tests in `node --test scripts/test/browser/gui-runtime.test.mjs` passed. The expanded fixture verified initial saves in fresh frames for 40 distinct bundled puzzle titles and checked both input orders in Net, Qt Robot Arm and NetHack. It also checked that NetHack refused an unsupported prompt and retained the recorded commands through native saves. The other cases exercised Piskel and a previously unknown text application. No exhaustive coverage of every puzzle gesture is implied.

### Remaining verification for replayable processes

The example runs cover selected interaction sequences. The service wake test uses a simulated scheduler fixture. Production load, independent machine workflows and public deployment remain unverified.

---

## Behavior and invariants

Tested with the uncommitted changes over Chronolog OS `12b888a` and the working Desktop template in Tendriller over `5fe0f005`. The page ships app assets. Browsers run the apps and publish checkpoints against an expected head. The scanout reader takes bytes from a device snapshot and copies the completed pixels. Presenting, dropping or revisiting a frame cannot change the source snapshot, RAM, logical output, read or write sets, receipts or fuel. Shared saves survive across browsers. Private histories stay on this device. Restoring a puzzle should preserve its executable state and drawing surfaces. Project saves and input replay follow the boundaries documented in [Desktop apps](DESKTOP_APPS.md).

## Verification evidence

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | Node 24.23.0, `npm ci --ignore-scripts` succeeded. `npm test` verified the inventory, package integrity and 157 portable tests in the isolated copy described below with no skips. `node scripts/test-strict.mjs tests/env-proc-driver.test.mjs tests/desktop-apps.test.mjs tests/scanout.test.mjs` passed all 18 focused tests. |
| Bounded models, changed bounds and negative controls | All six models and their negative controls passed under `npm test`. State spaces are unchanged because watch retry is a host scheduling decision and the GUI and player transitions belong to the separate Desktop reducer. The OS guest and protocol transitions are unchanged. |
| Source mutations and their expected assertion failures | All 42 portable mutations were detected by their designated assertions under `npm test`. No production execution guard, charge, cancellation or receipt changed. In a separate disposable Qt build removing pose comparison caused the assertion for a mismatched collision status to fail. Four disposable source mutations removed the origin, opt-in, observation and composition checks in turn. Each was caught by its designated assertion under `node --test tests/desktop-apps.test.mjs`. |
| Reentry, stale workers, cancellation and receipt retries | Existing portable tests and models ran under `npm test`. Watch delivery retries a definitive refusal on the next scan. An ambiguous reply does not authorize resubmission. Driver tests and source mutations cover this distinction. |
| Atomic SQL and drive updates, VFS chaos seeds and restart outcomes | Five chaos tests passed with no skips, including seeds 7 and 31 at 45 steps and the lost-reply restart. Atomic SQL and VFS checks ran in portable. |
| Rust, ARM64 differential, RISC-V native, WASI and Linux | No Rust, device implementation, guest source or boot default changed here. Both ISA snapshot fixtures passed. A local RISC-V boot derivation with graphics enabled registered fb0 but did not flush a visible frame. No live ARM64 graphics check. |
| Python, native WASI engines and independent WASI builds | No changes to these engines or WASI build recipes. Independent WASI and engine workflows were not run. The new applications use separate browser build recipes. |
| Vendored and upstream Chronolog revisions | The nine packages at `cad419afaf3557c6f8984e1f80e5dc69a8305dc6` passed the pin check. No upstream change or shipping pin refresh. |

### Common runtimes and native providers

Local Node 24.23.0 evidence for the implementation over OS `12b888a` and Tendriller `5fe0f005`. The repositories also contain concurrent work. Validation used a separate OS working copy with the declared tool inventory. It excludes the two untracked wcc artifacts and any working-tree edits after the copy was taken. No pin changes or Rust engine source changes in this work.

- `npm ci --ignore-scripts && npm test` passed inventory, package integrity, six bounded models, 150 portable tests, five chaos tests and 39 mutation checks. The first run exceeded the existing 150 ms fast-path enqueue bound at 207.1 ms in `tests/wasm-os.test.mjs:415`. A repeat passed, and the final run with corrected native discovery measured 33.3 ms. No bound changed. Browser scheduling submits existing continuation fences. Jet lookup changes host selection only. Neither adds a transition to the OS models.
- `npm run build --prefix packages/wasi-jet` and `node scripts/test-strict.mjs --group jet` passed all five Linux checks. A failed discovery assertion reproduced registration by file hash in place of the multi-chunk descriptor root. Changing that one line back in a disposable copy failed the designated registration assertion again. `node scripts/benchmark-wasi-jet.mjs --persistent-cache --output /tmp/five-bench.json` compared output, reads, usage, warm calls and a second process. Median portable/native ms for seven iterations were 1.63/1.52 for shell, 15.41/18.55 for jq and 52.57/45.30 for Tree-sitter. No macOS run.
- With `CHRONOLOG_WASI_JET` set to the absolute path of `packages/wasi-jet/index.mjs`, `CHRONOLOG_WASI_PROGRAMS=893aba049c3e0f164e0b00f076eec97f77f752188da60d34c9672f2c8fb92b9c` `CHRONOLOG_JET_AUDIT_RATE=1` and the wcc tool directory, `node --test --test-name-pattern='wasm-builder compiles' scripts/test/os-bridge-and-view.test.mjs` ran two audited OS compiler commands with zero discrepancies. Pinning the raw file hash instead yielded zero audits. No claim that every nested tool ran natively.
- Disposable Tendriller mutations removed HTTP suspension, incarnation equality, checkpoint equality, native request matching and output digest comparison individually. The selected tests failed on the HTTP owner, incarnation, checkpoint, stale-build and forged-artifact rejection assertions respectively. The signed native fixture waits for an independent reader to observe the installed package before reopening.
- Tendriller `npm run build:artifacts` and `npm run check:boundaries` passed. `node --test scripts/test/browser/private-publication.test.mjs` passed native private publication, confidential branch switching, offline and reload. The fixture had used the old content-reference prefix for a private tree and queried the log relative to an asset URL. It now checks the private tree prefix and queries the page URL. Tendriller Contrib `npm run build && npm run check` passed all 131 tests.
- `node --test scripts/test/native-rust.test.mjs` passed four tests with Linux bubblewrap, prlimit and the Rust 1.94.1 Wasm target. A real request went through the signed log, compiler, publication, execution grant, metered first frame and independent replay. The native compiler produces publisher evidence. Only the subsequent WASI action has a metered receipt.
- With the same tool directory, `TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test --test-concurrency=1 scripts/test/{os-bridge-and-view,desktop-domain,node-service-signals,native-rust,gui-runtime,effect-runtime,provider-runtime,simulation-runtime,sandbox-build,private-content,log-page-restore}.test.mjs` passed 79 tests with no skips. A parallel run observed 25 polls against 24 expected in node-service-signals.test.mjs at line 50.
- In Tendriller, `DESKTOP_PACKAGE=../chronolog-os/examples/portable/mandelbrot.json node scripts/test/browser/desktop-wm-e2e.test.mjs` passed independent installation, cold launch, delegated replay with usage, release, fork and reopen. The cold frame digest was `ff45f0b4afd73075a04503d2f0c02a377bb3356cb2eebdaeb938f8e706ec3e96`. Running the browser script with `DESKTOP_COOP=1` passed shared Canvas, TUI and View previews and a two-browser Freedoom match through tick 187 with fingerprint `092518c4c159e428`, replay and disconnect.
- After removing the development server and its editor fixture, `node scripts/test-strict.mjs tests/desktop-apps.test.mjs` passed eight tests and `checkProjectEdits()` passed in the OS checkout. The packed browser runs above preceded this cleanup. After cleanup, Tendriller rebuilt with `npm run build:artifacts` and passed all four tests in `node --test scripts/test/gui-runtime.test.mjs`. A fresh isolated OS run of `npm ci --ignore-scripts && npm test` passed 157 portable tests, five chaos tests and 42 mutation checks.

### Fast private defaults

The OS changes in this follow-up are documentation only. In Tendriller under Node 24, the compiler test above passed with the audit rate unset (three hits including registration, zero audits) and at 1 (three hits, two audits). Both had zero reported divergences. An unaudited run alone cannot establish equivalence.

- `npm run build:artifacts`, `npm run check:boundaries` and `node --test scripts/test/browser/private-publication.test.mjs` passed. Plain `tendril page publish notes` produced an encrypted native release. Chromium checked the public shell, confidential branch, offline save and reload.
- `node --test tools/cli/test/templates.test.mjs scripts/test/provider-runtime.test.mjs scripts/test/tutorial-workspace.test.mjs scripts/test/browser/session-template.test.mjs` passed 36 tests. With privacy metadata unavailable the initial fixture reached compilation and failed on a missing entry point. The corrected path rejects with `publication_privacy_unknown` before building. The checkpoint fixture checks 63 and 64 outstanding entries.
- `node --test --test-name-pattern='pageDerive:|paranoid mode:|starts from the owner device' scripts/test/log-page.test.mjs` passed all three selected tests. A public reader recovered all 300 notes with fewer than 100 facts locally, then matched full replay. No load-time benchmark was run.
- Tendriller Contrib `npm run build && npm run check` passed 131 tests.

### Desktop room and coding assistants

Draft, Node 24.23.0. This addition changes documentation in Chronolog OS. The implementation and new tests live in Tendriller. They use the existing mail and VFS interfaces. No OS state transitions, read or write semantics, charge, fuel or receipt rules changed. The OS model bounds and test inventory are unchanged.

- In an isolated Git copy of the working tree, `npm ci --ignore-scripts` passed. `npm test` passed inventory, pins and Wasm app checks, then stopped at the consumer smoke test in `scripts/check-wasm-os-package.mjs`. Of the ten starter tools in that check, only `readStarterPackageBytes('wcc')` returned no bytes. Later OS checks remain unverified for this snapshot.
- In Tendriller, `npm run build:artifacts` and `npm run check:boundaries` passed. `node --test --test-concurrency=2 scripts/test/{connect-agent,room-chat}.test.mjs tools/cli/test/{args,mcp-stdio,room-mcp}.test.mjs runtime/test/{chat-modal-session,group-chat}.test.mjs` passed 42 tests, including browser pairing with the packed CLI. Three focused Playwright checks in `utility-layout.spec.ts` passed for the Agents & MCP dialog and role controls.
- `npm run test:server -- server/test/cloud-agent.public.test.ts server/test/billing.public.test.ts` passed 16 tests with simulated inference. No provider credits were spent. Live inference, production migration and rollout remain unverified.
- With `TENDRIL_SANDBOX_WASM_DIR` pointing to the OS tools artifacts, `DESKTOP_CHAT=1 node scripts/test/browser/desktop-wm-e2e.test.mjs` passed in 121 seconds. Two signed-in Chromium contexts exchanged messages, replies, a reaction and a reviewed file. A prior check reported an unexpected successful second save because the browser wait accepted a pending promise. The regression now polls the resolved file contents. The second participant observed `print(42)`, then `print(43)`, and a stale save was refused. Both copies retained the edit. The test also opened the Codex setup instructions and confirmed that reload did not repeat the simulated inference.

The threads and pings follow-up passed the same focused command with 46 tests, all three layout checks, `npm run build:artifacts`, `npm run check:boundaries` and `node_modules/.bin/tsc -p runtime/tsconfig.json`. The initial loading regression received an empty batch before history arrived. The provider now waits for its first snapshot. The final two-browser run passed in 166 seconds. It checked jumping to a ping, isolating replies, two automatically addressed follow-ups, returning to ordinary conversation with no additional inference, and zero revived pings on reload. The local MCP test covered a cancelled listener and delivery to a waiting listener. No OS transitions changed.

### Workers AI trial rollout

On 2026-12-12, Wrangler applied D1 migration 0030 to staging and production. The isolated local release snapshot built with Node 24 and `npm run build:artifacts`. The server and runtime type checks and 27 tests in the cloud agent, billing and agents public suites passed. A live Cloudflare API call to Qwen2.5 Coder 32B returned a valid JSON proposal for hello.py. The request used a synthetic prompt with no room content.

Both environments retained runtime `8043cb1c9ebdde28ea216e40eb7ad41c05ff9aaad96f374478411e3ea9afd0fb` and passed `node scripts/check-deployment.mjs <origin> --assistant`. Staging Worker version `728951c2-8fda-4835-bb3c-c44d3748426b` has no enabled rooms. Production Worker version `9585503b-4248-4c45-bbc0-59dba836ecb2` enables the trial on `f4fgaba2nzk2`. The local CLI ran `page publish chronolog-os-demo` and returned served tree `cas:sha256-d2b1baee944112ab84388be3fc3bd99ddeac41bb6c401453bb814a809b0fa1ab`. The live page module matched the local build by SHA-256. A fresh Chromium session opened the room and the anonymous cloud probe correctly returned participant_required. Signed-in production chat inference remains unverified. These were direct deployments from local source, with no tagged GitHub release.

### README and interactive process guide

The documentation and the static Desktop example leave OS inputs, outputs, read and write sets, fuel, receipts and transition bounds unchanged. No new test files or changed guards. The two example paths switch locally using radio inputs, without submitting room operations.

- In an isolated checkout of `4fafe25` with README edits, Node 24.23.0 `npm ci --ignore-scripts && npm test` passed inventory, package integrity, all six models and their negative controls, 179 portable cases, five chaos cases and 53 designated mutation checks. The change touches no Rust, CPU, guest, native, Python or pin implementations. Those separate workflows were outside this documentation check.
- `nix --extra-experimental-features 'nix-command flakes' build .#wasi.cmark --no-write-lock-file` and `node scripts/validate-wasi-abi.mjs --verify "$(readlink -f result)"` passed. The cmark 0.31.2 derivation digest starts with `8caa502b713e365a` and the Wasm output SHA-256 starts with `9206db4bd92b0897`. This checks the package locally. It does not establish independent reproducibility.
- Chromium exercised both illustrative paths at 1280 and 360 pixels with light and dark styling. The content fit at both widths. The production publication reported one uploaded file and served tree `cas:sha256-0379e5bdebc8dce5bbe89ec16ca1c1f4adceef89de6160b139d7f1b771e8fd85`. The real three-move replay link matched all three board observations (11, 12 and 12 bytes of action JSON). An initial attempt to select the first move directly encountered a collapsed history panel. Opening History, selecting Slide 9 left and pressing Fork here opened the second journal in the live demo.

### Automatic learning in Desktop 2

**Behavior and invariants.** The executing client schedules a disposable comparison after a new committed pair. It admits a separate, signed advisory fact only for a novel observation. Sampling never changes the original window bytes, reads, writes, result, fuel or receipt. Read-only participants and other clients do no background replay. Known pairs skip automatic experiments. Closing the lane drops queued work and prevents publication of a late result. Existing signed window data keeps its v4 representation.

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | Node 24.23.0, `npm ci --ignore-scripts` and `npm test` passed. 189 portable tests passed with no skips. |
| Models and negative controls | All seven bounded models passed. The new queue is host-side work over immutable checkpoints and changes no kernel transition or model bound. |
| Mutations | All 76 detected. Four new designated assertions cover queue pressure, known results, late completion and cancelled pending work. |
| Reentry and recovery | The headless Node provider executed three actions and a fresh reader recovered its learned pair. The packed two-browser run detected a pair before manual comparison, exchanged files, crossed two intervening inputs and recovered a held fork after reload. |
| SQL, drive and restart | Five chaos tests passed with seeds 7 and 31. The CLI regression reproduced dropped binding policy, replacement of runtime-owned topics, and publication after reducer refusal. The corrected sync keeps declared policy, excludes reserved slots and stops on refusal. |
| Rust, CPU, Linux, Python, independent builds and engines | The changed scheduler and adapters are JavaScript. No change to machine code, interpreter, ABI or compiler. No separate architecture, Linux, Python or independent-engine qualification. |
| Upstream and downstream | OS `67d3623` retains nine pinned dependencies from `602338d3`. Tendriller advanced to `ea635783` with Chronolog `55c44bb1`. Its clean `npm ci --ignore-scripts` installed the intentional OS 0.7.0 archive and the source directory compared equal. |

Tendriller passed `npm run build:artifacts`, `npm run check:boundaries`, `npm run typecheck`, `npm run programs:check`, `npm run contract:check`, `npm run check:bootstrap`, 18 session pin tests and the eight-file command below with 115 tests. Both Chromium GUI tests passed. `node --test tools/cli/test/{templates,upgrade-advisories,session-log}.test.mjs` passed 30 tests and `npm run build:tools` passed. The Mandelbrot packed test on port 8995 passed in 143 seconds and again in 104 seconds on the final Desktop 2 package with device-hint scoping.

**Demo delivery.** The local demo workspace installed the updated kit and tools. `tendril page sync-template chronolog-os-demo --dry-run` detected 1.0.0 to 2.0.0. The owner endpoint returned `SUPERVISOR_PAGE_UNAVAILABLE` for reducer inspection. The previous published worker already included the evidence command, query and multi-edit checks. No live reducer rebind or instance sync was performed. `tendril page build chronolog-os-demo` and `tendril page publish chronolog-os-demo` succeeded for tree `cas:sha256-a2a37b6edb185fc12f1155b3c459929f819bb7e098e807a1a01aef1c1dcb5e57`. Both public JS assets matched the local bytes. A fresh Chromium guest saw the updated explanation, four windows and eleven processes with no page errors. The live smoke test made no shared edits.

### Shared learning and multi-edit reconciliation

The OS checkout at `67d3623` pins Chronolog `602338d3`. Tendriller at `96c326e7` uses the working tree archives for `df2ea805` and the refreshed OS package. This section supersedes earlier single-edit and worker-local behavior.

**Behavior and invariants.** From an immutable image, each adjacent swap reproduces the recorded checkpoint and the same combined digest at the next predecessor. The interpreter admits no effects. Its probe charges accumulate across swaps. The accepted step still uses the normal grant, input, receipt, writes and metered charge. Reports can influence probe order only. A second race holds an input and a lost response permits no automatic retry.

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | Node 24, `npm ci --ignore-scripts` and `npm test` passed. The existing interaction suite covers the new behavior. All 188 portable tests passed with no skips. |
| Models and negative controls | All seven bounded models passed. No change to OS kernel state, clocks, effect release or receipt transitions. Desktop's new advisory index is tested in the downstream signed reducer. |
| Mutations | All 72 detected. The eight additions remove the history budget, recorded and intermediate digest checks, descriptor and build binding, path length and control validation, or preservation of contrary outcomes. Each failed at its designated assertion. |
| Reentry and recovery | The real-log test reopens learned outcomes and checks exact state bytes. A signed stale increment crosses two existing increments. A conflicting proposal stays private. Opposite orders on two forks contribute a difference without a report. A held input survives a browser reload. |
| Drive, atomic SQL and chaos | All five chaos tests passed including seeds 7 and 31. Probe steps have no staged writes. Drive and SQL transaction semantics are unchanged. |
| Rust, CPU, Linux, Python, independent builds and engines | No Rust code, ABI, compiler or machine implementation changed. No separate architecture, Linux, Python or independent-engine qualification for these client changes. |
| Vendored and upstream | Nine OS pins passed integrity checks. No change to upstream Chronolog. Tendriller used `npm pack --ignore-scripts` for the intentional local OS refresh. The installed OS sources matched the source directory. |

**Downstream verification.** The first packed browser run showed an open panel stuck at zero after a peer learned a pair. The regression now opens the panel before the other browser compares orders. A scoped revision refreshes it on the new observation. A test receipt lacked the real descriptor and was corrected. A browser build during kit edits lacked the new device helper and required rebuilding artifacts.

The final Tendriller run passed `npm run build:artifacts`, `npm run check:boundaries`, `npm run typecheck`, `npm run programs:check`, `npm run contract:check`, `npm run check:bootstrap`, `node --test scripts/test/session-pin.test.mjs` (18), the following targeted suite (114) and `node --test scripts/test/browser/gui-runtime.test.mjs` (2).

```sh
TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test --test-concurrency=2 scripts/test/{desktop-domain,os-bridge-and-view,provisional-process,gui-runtime,provider-runtime,frontend-helpers,effect-runtime,native-rust}.test.mjs
DESKTOP_PACKAGE=../chronolog-os/examples/portable/mandelbrot.json DESKTOP_E2E_PORT=8996 node --test scripts/test/browser/desktop-wm-e2e.test.mjs
```

The final packed two-browser run passed in 133 seconds. It checked live evidence, a digest-named download, an imported pair visible only in the local count, two intervening edits, conflict recovery, uninstall and reopening. The import used a synthesized matching file in one room. No public deployment or real transfer between two hosted rooms was tested.

### Generic collaboration across application classes

This is earlier evidence for [the six mechanisms](GENERIC_INTERACTIONS.md). The OS worktree is based on `67d3623` with the unchanged upstream pin `602338d3`. Tendriller advanced to `96c326e7` with Chronolog `710c5e55` during verification. The worker must run each experiment against the original digest and pinned program. It can release no commands or writes. Only one new signed input may be accepted at the expected predecessor. Its actual output must reproduce the predicted digest. Probe cost is local. The committed receipt includes the actual execution's charge.

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | Node 24, `npm ci --ignore-scripts` and `npm test` passed. The full second gate included the new packer fixture and 187 portable tests with no skips. |
| Models and negative controls | All seven bounded models passed. The OS additions make observations, plans and disposable copies. They add no kernel state, admission authority or effect transition. |
| Mutation controls | All 64 mutations were detected by the designated assertion. New cases substitute projection equality for complete equality, allow effects or unfinished steps, lose cancellation after the final observation and exceed aggregate fuel. |
| Concurrent execution, interruption and recovery | The real-log desktop test uses a newly compiled single-word Wasm fixture. It admits two increments, refuses to merge a double with an increment, rejects a false predicted digest and checks the original three points and exact bytes from a cold session. Existing provider audit coverage compares the usage counters. |
| Drive, SQL and chaos | Five chaos tests passed with seeds 7 and 31. The SQL tests compare diverged branches with a fresh session, detect changes in rows and VFS entries and check ambiguity and schema conflicts. |
| Rust, CPU, Linux and alternative engines | No Rust code, CPU emulation, compiler, checkpoint encoding or WASI interpreter changed. The Node suite tested native Rust publication. No separate ARM64, RISC-V, Linux, Python or independent-engine qualification was run for these client changes. |
| Downstream archives | A clean Tendriller `npm ci --ignore-scripts` installed the repacked OS artifact and both Chromium control tests passed from that install. A prior test double assumed all content requests carried POST bodies. The updated production log service handler covers immutable GET requests too. |

In Tendriller, `npm run build:artifacts`, `npm run check:boundaries`, `npm run typecheck`, `npm run programs:check`, `npm run contract:check`, `npm run check:bootstrap`, the 18 session pin tests and the eight-file command below passed with 111 targeted tests. `node --test scripts/test/browser/gui-runtime.test.mjs` passed both Chromium cases using a controlled transport. The unknown application rejected a combined state on restore. Its private proposal survived reload. Piskel reopened and saved the merged pixels.

The two packed browser commands in [the guide](GENERIC_INTERACTIONS.md#run-the-two-browser-examples) passed independently. The Mandelbrot test completed in 204 seconds. It checked the delegated action, both input orders, an automatic rebase, a held input across reload, a fork containing that input, uninstall and reopening. The calculator completed in 185 seconds. An earlier package without stable control addresses kept the edit in recovery and showed 11 where 17 was expected. After rebuilding, the same two independent edits produced 17 on both peers and after reload. One peer then rewound to 11 and forked while the other remained at 17.

### Operation planning, reconciliation and settlement

Draft for the OS changes developed over `88ed4f7` with Chronolog `602338d3`. Concurrent pin commits moved the OS to `67d3623` and Tendriller from `0846a418` to `3d35355c`. The updated OS archive re-exports operations from the pinned peer session. A downstream identity test checks all six functions. See [the eight workstreams](SHARED_INTERACTIONS.md#the-operation-program). A replay must preserve the accepted or refused outcome, exact process and memory roots, observable output, ordered inputs, read versions, staged writes, metered work and the identity of any released effect. A GUI observation has only the scope declared by its adapter.

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | Node 24 in an isolated worktree, `npm ci --ignore-scripts` then `npm test`. The first run with the new pin passed inventory, package integrity and models. Two timing assertions failed at 545.0 ms in `unlocks.test.mjs` and 178.2 ms in `wasm-os.test.mjs`. The unchanged retry passed all 181 portable tests, including the same two timings. The two-command enqueue measured 19.4 ms on retry. |
| Models | `npm run test:models` as part of the gate passed all seven bounded models. ServiceRendezvous adds 80 states, three invariants and three negative controls. Planning and environment lock reconciliation do not add a kernel transition. |
| Mutations | New controls cover settlement, accepted conflicts, watch suppression, stale cursor sequence, claim ownership, inherited claims and response delivery through ordinary messages. The second full run received SIGTERM after site 57. A separate complete `npm run test:mutations` detected all 59 mutations at their designated assertions. The gate passed by stage across runs. |
| Stale workers, cancellation, retries | The watch regression first missed the restart wake. A signed Pi request now checks competing claims, a fork and stale delivery. The retained response and cursor agree across trusting and executing cold sessions. |
| SQL, VFS and recovery | All five chaos tests passed, including three-writer VFS schedules with seeds 7 and 31. The environment test checks atomic rollback on invalid SQL and idempotent application. The Kilo test compares the final file and full process projection after an actual save. |
| Rust, CPU, WASI and Linux | No Rust implementation, target or CPU transition changed in this work. The portable suite exercises the shipped Wasm modules. Separate native and Linux qualification remains outside this run. |
| Python and alternative engines | No Python or native engine code changed in this work. No new cross-engine or independent toolchain qualification claimed. |
| Upstream | `pnpm typecheck`, targeted ESLint, `pnpm docs:check`, `pnpm verify:changes --base origin/main` and `pnpm test:mutations --group operations` passed. Both mutations were detected. Vitest passed the log application, operation plan, observation and independent oracle files. Seeds 12581 and 19067 check graph invalidation and three-way merge. The full clean-commit `pnpm verify:all` matrix has not been qualified. |

The parked-subscriber regression first produced no final update after the consumer resumed. The log application now uses the native and attached operation observer. Downstream tests also reproduced an accepted stale package after a staged chunk changed. The final install hashes both the source and staged bytes in the same fact as the launcher update. A cold session reused the checked compiler result and a separate repair rewrote only the single damaged output.

In an isolated Tendriller worktree, `npm run bump:chronolog -- --from-local <clean-602338d3-checkout> --prune` verified the archive pin and clean provenance for the session, authority and pack packages. `npm ci --ignore-scripts`, `npm run build:artifacts`, `npm run check:boundaries`, `npm run programs:check`, `npm run contract:check`, `npm run check:bootstrap`, `npm run typecheck` and all 18 session pin tests passed.

```sh
TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test --test-concurrency=2 scripts/test/{desktop-domain,os-bridge-and-view,provisional-process,gui-runtime,provider-runtime,frontend-helpers,effect-runtime,native-rust}.test.mjs
```

All 104 tests passed without skips, including two-browser topic routing, native Rust compilation and cancellation, shared claims and recovery, and a real guest save from Kilo. The packed Desktop test uses separate Chromium profiles. With `DESKTOP_STUDIO=1 DESKTOP_E2E_PORT=8994 node --test scripts/test/browser/desktop-wm-e2e.test.mjs`, both profiles saw shared edits and private history remained isolated. Chromium successor probes checked three steps each for Qt Robot Arm and Fifteen including refusal without a change in the observed digest.

The two-profile Piskel scenario passed on both the previous peer session and `602338d3`. Run `DESKTOP_GUI_RECONCILE=1 DESKTOP_E2E_PORT=8994 node --test scripts/test/browser/desktop-wm-e2e.test.mjs`. It checks actual image pixels after concurrent edits, conditional undo, a refused overlapping edit, private recovery after reload and an explicit merge after repairing the conflict. The test only covers a single frame and layer at fixed dimensions.

The packed default scenario passed in 190 seconds with `DESKTOP_E2E_PORT=8992 node --test scripts/test/browser/desktop-wm-e2e.test.mjs`. An earlier run timed out waiting for a guest fork after the drawing settled. The browser reported `proc:fork_denied`. The original log fixture used the base reducer and incorrectly accepted the same guest fork. Both the scratchpad and Kilo fixtures now bind the deployed OS process program. The browser checks the guest refusal, admits the same browser as a writer, splits the canvas, edits independently, reloads and splits again at a historical step. It also exercises the private shell, two-browser TUI, SQLite and live publishing inside the local fixture.

### Desktop branding

The README and two final artwork files were published in `12b888a`. The Tendriller Desktop builds both images into its own page assets. No OS transitions, reads, writes, fuel or receipts changed. The Node 24 verification below preceded this documentation-only OS commit.

- Compared both published assets with the packed page output using `cmp`. Both files were byte identical. A Chromium layout check loaded the built document at 1440, 960 and 390 CSS pixels in light and dark themes. At 320 pixels the test blocked the splash image, verified a visible launch button and found no horizontal overflow.
- Tendriller `npm run check:boundaries` and `node --test --test-name-pattern='desktop GUI' scripts/test/desktop-domain.test.mjs` passed. The first packed studio run on port 8946 ended with signal 15 before assertions completed. The rerun with `DESKTOP_E2E_PORT=8948 DESKTOP_STUDIO=1 node scripts/test/browser/desktop-wm-e2e.test.mjs` and the artifact directory below passed image decoding, icon mapping and the two-browser studio checks with no skips.

### Browser studios and catalog audit

- `node scripts/desktop-apps/vector-editor.mjs ../tendriller` built a CodeMirror document with 20 bundled dependency notices. The dark theme revision has SHA-256 `dc3efa4ca8018a8f03a824168c9923b3dae14bf0b494c7627dba70dc1ccff9c7`. A standalone Chromium check at 390 × 720 typed and saved text, rejected an invalid document restore and saw zero network requests after the test shell. The packed run used the prior syntax colors.
- In Tendriller the three-file command below now passes 49 tests. `node --test --test-name-pattern='desktop GUI|JSON project' scripts/test/desktop-domain.test.mjs` also passed against the final document. All 46 catalog entries decoded and matched their digests. The document policies exclude network sources. The OpenSCAD policy names a reserved .invalid base for resolving virtual paths. Removing the frame document requirement in a disposable copy failed the designated rejection assertion. A compact edit reproduced exact project bytes and failed against a changed predecessor.
- With the same artifact directory as below, `DESKTOP_STUDIO=1 node scripts/test/browser/desktop-wm-e2e.test.mjs` passed two-browser launch, second writer scene change, local rewind, return to latest, typed edit visible at point 3 in the other browser and isolated private launch. The GUI command model and browser-only preview do not alter any VM transition, charge or receipt. Asset checks do not constitute interactive coverage of every puzzle or optional model backend.

### Installed applications and execution providers

The [portable application example](PORTABLE_APPS.md) uses the existing Chronolog WASI descriptor and derivation machinery. New scheduling, admission, receipt and consumption rules live in the sibling Tendriller kit and Desktop. The OS kernel transitions, model bounds and fuel schedule are unchanged. Identical descriptor and stdin must give identical bytes and usage without commands or writes. Both topic updates must commit or both roll back. A signed claim accepted by policy and a fresh execution must produce identical points and page bytes.

- Node 24.23.0 ran `npm ci --ignore-scripts`. In the live checkout `npm test` rejected two additional untracked tool files, `wcc.wasm` and `wcc.lib.zip`. Repeated both commands in an isolated copy with exactly the declared tool inventory. All 150 portable tests, five chaos tests, six models and 39 mutation checks passed there. Rebuilding the Mandelbrot example reproduced all 734 bytes. Compiling `scripts/desktop-apps/step-adapter.wat` with `wat2wasm` reproduced the embedded adapter in `step-link.mjs`.
- From Tendriller with the working tool directory including wcc, `TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test scripts/test/{os-bridge-and-view,desktop-domain,node-service-signals}.test.mjs` passed 52 tests without skips. The Node provider fixture executed two actions and released its claim. Cold execution and a claims-only reader trusting the participant recovered identical points and bytes `[2,0,0,0]`. An unrelated signer left the fold waiting for attestation. A failed consumer rolled back both topics. The C and WAT starters produced identical images in standalone and metered execution. The Node agent environment-variable startup path remains untested end to end.
- `node --test --test-name-pattern='execution driver' scripts/test/desktop-domain.test.mjs` reproduced a late publication after readiness loss (`[42]` instead of `[]`) and passed after the fix. In disposable copies of the test with individual mutations, removing the derived-only guard, intent, author, epoch, client and command checks failed the designated assertions in `package heads` with `wm:derived_only`, four instances of `wm:stale_provider` and `wm:invalid_request`. Removing readiness cancellation reproduced the late publication. Removing usage comparison failed the expected rejection for a one-operation fuel discrepancy.
- The earlier browser fixtures below used a temporary packed page with working kit helpers copied into the test installation. The current fixture consumes rebuilt packages without the helper overlay. From Tendriller, set `export TENDRIL_SANDBOX_WASM_DIR="$PWD/../chronolog-os/packages/wasm-os-tools/artifacts"`.
- `DESKTOP_PACKAGE=../chronolog-os/examples/portable/mandelbrot.json node scripts/test/browser/desktop-wm-e2e.test.mjs` passed installation, independent launch, delegation, explicit verification, release, uninstall, fork and reopen. Delegated zoom recorded the expected submitter and a positive operation count. Independent verification matched both bytes and usage. Reset reproduced the initial SHA-256 `ff45f0b4afd73075a04503d2f0c02a377bb3356cb2eebdaeb938f8e706ec3e96`. Earlier runs exposed a missing package build on save, a missing helper in the temporary installation and a focus update replacing a button during a click. All three were corrected.
- `DESKTOP_COOP=1 node scripts/test/browser/desktop-wm-e2e.test.mjs` passed shared canvas, TUI and view previews, seat admission, replay at tick 187 and disconnect recovery.
- Tendriller `npm run check:boundaries` passed. Tendriller Contrib `npm run build && npm run check` passed 131 tests. Full release checks and a public rollout remain outstanding. No shipping pins changed.

### Shared browser fixtures

Node 24 in the Tendriller checkout ran `TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test scripts/test/os-bridge-and-view.test.mjs scripts/test/desktop-domain.test.mjs`. All 38 passed. This includes a real relay, two Chromium peers and an unrelated listener, stale and mismatched messages, expiring inputs, interrupted clocks, pause during an in-flight frame and a contested checkpoint. Disposable removal of the shared save guard broke the expected wm:gui_stale assertion. Removing theme validation returned an unknown theme where the check required light.

Local packed Chromium fixtures used two independently signed-in contexts. They alternated Fifteen moves and reopened a fork, replicated an exact Piskel pixel, exchanged NetHack turns 2 and 3, and observed shared initial saves for Guess, Qt and OpenSCAD. The machine history and appearance checks covered shared canvas history and a mobile viewport. These were focused temporary harnesses. Their results do not imply a hosted release.

`node scripts/desktop-apps/doom-engine-verify.mjs` matched 350 ticks with different rendering schedules across independent views. The final state fingerprint was `3c5f5f24e038c4c3`. In the first packed multiplayer run the public writer could edit the page but the relay rejected it with SIGNAL_UNAUTHORIZED. After explicit membership, both contexts agreed on tick 57 and `e41da49655b9c1fd`, verified replay in a fresh worker, rejoined and stopped on disconnection. The fixture uses a local service as the page publisher. Neither visitor runs an app server.

The maintained check ran from Tendriller with `TENDRIL_SANDBOX_WASM_DIR="$PWD/../chronolog-os/packages/wasm-os-tools/artifacts" DESKTOP_E2E_PORT=8946 DESKTOP_COOP=1 node scripts/test/browser/desktop-wm-e2e.test.mjs`. The first longer run timed out waiting for replay at tick 187. The test had treated the availability of the tick 175 autosave as confirmation of the subsequent pause save. The corrected test waits for both browsers to observe the specific saved digest. On rerun, P2 initially reported saved digest `ab25a2ab6aba0332` while the live state had advanced to `b50b4b6924136386`. Both replicas then observed the pause save and replay returned `b50b4b6924136386` at tick 187. Membership denial, explicit admission, separate controls, replay, rejoin and disconnect passed in 141 seconds including packaging. The test overlays the current template and helpers on the local packed fixture. No shipping dependency was repinned.

### Live preview routing

Ran `TENDRILLER_TOPIC_AFFINITY_BROWSER=1 node --test scripts/test/{os-bridge-and-view,desktop-domain,node-service-signals}.test.mjs` in Tendriller on Node 24. All 43 passed. The socket-level bystander check observed two unwanted public setup frames before the change, then zero across catch-up and push while the destination received both. The five-minute virtual clock observed 16 discovery rounds before the limit and three after. A two-topic browser session delivered only subscribed messages, refused an undeclared topic, and sent zero preview packets before opt-in and after leaving. The 1,736-byte synthetic recording compressed to 131 bytes, restored exactly and rejected an incorrect digest. These sizes exclude log overhead. `node_modules/.bin/tsc -p server/tsconfig.json --noEmit` and `npm run check:boundaries` passed. The adjacent Tendriller Contrib checkout ran `npm run build` and `npm run check` with 131 passing tests after refreshing the cookbook catalog.

The expanded `DESKTOP_COOP=1` fixture above passed in 115 seconds with no skips. After fixing the harness to select the shape counter and open the More OS Apps drawer, it saw a remote canvas change before the first shape committed, then exactly one committed shape. Both browsers joined the terminal and Data Explorer live groups. The other browser saw the calculation result 42 and the newly added seventh row. These two checks demonstrate the direct link and shared results. Only the canvas check specifically observed a pre-commit display change. The same browsers subsequently played, verified tick 187 with digest `b50b4b6924136386`, rejoined and stopped on disconnect. The packed host uses a local service fixture. The wire-level delivery measurement used the Node service. Hosted Worker WebSocket behavior remains unqualified.

### Earlier development checks

#### Interaction replay

The packed Desktop fixture ran `checkActionHistory(page, screenshot)` on Chromium with a 1440 × 940 viewport. It played 9, 13 and 11 through the real Wasm engine, observed three independent matches, stopped a playback, sought to the first move and opened its link in a new browser context. The new page reached move one and the original forked successfully. The three compact commands occupied 11, 12 and 12 bytes. In a separate injected mismatch, the verifier played tile 5 for tile 9. The UI showed Checkpoint only, withheld the link, and still restored the live move. `checkBuiltin` passed again in the isolated window harness, including a deliberately damaged older payload.

The final `checkPuzzleCollection(browser)` also checked a fresh observation and the New Game command on every title. Fifteen and Pattern replayed real inputs after a fresh restore. `checkProjectEdits()` checked an emoji insertion, conflicting digest, unknown field, missing base, and path selection across siblings.

Qt replayed a 23-byte theme action, navigated to the previous point, then returned to dark mode. The controlled adapter test reconstructed all joint limits and a 97-degree joint setting in a resized frame. The 77-byte example checkpoint included angular values, theme and status. Hidden WebGL initially failed to initialize with CSS visibility hidden. Inert frames at zero opacity passed. Chromium with software rendering reported framebuffer and readback performance warnings. This gives no hardware performance guarantee.

### Earlier launcher and checkpoint checks

On Node 24, `node scripts/desktop-apps.mjs build puzzles` produced 84 byte-identical files across two builds. `node scripts/desktop-apps.mjs embed` produced the bundled demo. Playwright `checkPuzzleCollection(browser)` restored all 40 puzzles offline in fresh documents and compared the full heap, globals and canvas pixels. Checkpoints were 22,969 to 64,923 bytes in this run. A separate fixed-clock Fifteen run matched the next move after restore and rejected an active drag, invalid bytes and the wrong executable. Before fixing the clock, three pixels differed after animation. Exact successor pixels under arbitrary timing remain unverified.

Node 24 builds of `art`, `qt`, `cad` and `nethack` ran with the real MessagePort bridge. Piskel reopened a two-frame sprite at 8 FPS with the green brush and selected width intact. OpenSCAD regenerated the same GLB from a 360-byte checkpoint. NetHack refused a direction prompt, reopened a native turn-2 save and advanced the fork alone to turn 3. Qt initially replayed 97 degrees as 98 in a resized fork. Capturing the local Qt coordinates fixed the mismatch. A hidden 800-pixel candidate restored the pose from the 1000-pixel view and reopened the edited 97-degree fork with matching bytes. The browser store rejected stale saves, stale deletion, mismatched build and digest failures. It retained 48 entries across reopen after eviction.

The first packed `checkBuiltin(page)` timed out after clicking the hero during startup. The launcher now stays disabled until the handler is ready. The rerun loaded the compressed asset from the packed publication without an app host. The original and fork made different legal moves. After a reload, the fork reopened with identical canvas pixels. Deliberately damaging an earlier saved payload produced a visible error and left the live board unchanged. At widths of 320, 375, 449, 450, 550 and 900 CSS pixels the toolbar fit without horizontal overflow.

In the packed Desktop, Fifteen accepted a move, ignored an illegal move, restored the initial position and returned to the latest move. NetHack saved and reopened a dungeon at turn 2. Piskel exported a PNG and supported cancelled and confirmed file replacement. OpenSCAD rendered two valid models and retained the previous model after an invalid edit. Qt rendered with WebGL 2 and reported an unsupported browser before downloading Wasm when WebGL 2 was disabled.

## Remaining verification

No public deployment, hosted browser qualification or full Tendriller release gate. The desktop fixture tests were focused local runs. All 40 puzzle titles have initial save, restore and action tracing coverage. Only Fifteen has full fixed-clock successor byte comparisons. The Qt example requires its pinned integration surface. Software WebGPU and Canvas2D matched the expected pixel from a serialized fixture in Chromium with SwiftShader. Median request-to-animation-frame intervals over 60 synthetic 1024×768 frames were 24.5 ms and 16.8 ms respectively. These intervals include scheduling and exclude physical display latency. Hardware GPU performance, live Linux scanout and guest 3D remain unverified.
