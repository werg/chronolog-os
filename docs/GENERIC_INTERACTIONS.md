# Collaboration without an app-specific adapter

Try two experiments with [Mandelbrot Explorer](../examples/portable/mandelbrot.json). Install it through **Room apps** and let a second writer open the same window. No function in the collaboration layer knows what a fractal is.

1. Choose **Zoom in**, then **Reset view**. Look under **Evidence** in the other browser before choosing **Compare orders**. Reset followed by zoom leaves a different picture. The displayed digests cover every state byte and every pixel. The window stays at its current checkpoint. For a writer, a new observation also appears under **Evidence** in the other browser.
2. Select **Apps → Concurrent edits → Strict**. With no delegated provider, zoom at the same time from two browsers. When both commands address the same predecessor and one is refused as stale, Desktop runs them both ways. If the results match, it submits the second zoom at the new head. If they differ, choose **Keep on fork** to use the original predecessor or discard the held input. The original shared window stays put.

This works for any installed package that meets the [portable step ABI](EXECUTION_PROVIDERS.md). Live shared input, historical checkpoints, branches and finite replay checks also work for self-contained documents whose state is represented by standard controls. These classes expose different evidence.

## Bring an ordinary HTML or Wasm document

Start with a trusted, single-file, offline document that derives its view from its controls. A [calculator fixture](../tests/fixtures/control-calculator.html) contains a tiny Wasm program, two ordinary number inputs and their sum. Its source contains no collaboration hooks. Run the wrapper from the OS repository.

```sh
desktop=../tendriller/docs/tutorial/templates/desktop
node scripts/desktop-apps/control-app.mjs tests/fixtures/control-calculator.html "$desktop/sum.json"
```

Add the following entry to the template's `gui-catalog.mjs` array before provisioning the page. The asset name and ID must agree.

```js
{ id:'sum', title:'Sum', runtime:'controls', project:'json' },
```

The standard build includes the compressed asset. The loader checks its SHA-256, the desktop registers its launcher and the WM admits that ID. A new build must update the bound program when its catalog changes. Existing histories require their original build. The test fixture below registers the entry only in a disposable page.

The wrapper installs the existing private message channel, an offline content policy and a control observer before the document runs. The frame has an opaque origin. Publish only trusted documents. All ordinary captured values can reach other readers in a shared window. Password and file controls, private subtrees and several sensitive field patterns are excluded. This filtering cannot infer secrets in arbitrary ordinary text or application output. Mark private subtrees with `data-private` and avoid applications handling confidential values.

## The six mechanisms

| Mechanism | What the implementation uses | Limits |
| --- | --- | --- |
| Framework capture | [Control surface](../packages/wasm-os/src/control-surface.mjs) traverses native inputs, selections, open shadow roots and supported ARIA controls. Replay uses native setters and events. | A canvas-only widget, a hidden heap or a closed shadow root may have no reconstructible controls. A Qt or GTK app needs an exposed surface or a dedicated interpreter. |
| Speculative ordering | [Interaction experiments](../packages/wasm-os/src/interaction.mjs) execute A then B and B then A from independent copies, with metered fresh WASI instances for portable packages. | Up to 47 intervening inputs within a single fuel budget, same grant, epoch and build. A provider request follows its original author and generation. No retry after an uncertain submission. |
| Interaction boundaries | A portable step ends when the linked program returns its fixed-size image. Controls group adjacent edits, retain activations in order, and sample the projection until quiet. The bridge checks pointer and composition state. | A quiet projection cannot establish that arbitrary background tasks are complete. Oversized commands fall back to checkpoints. |
| Equivalence | The observer records a complete checkpoint digest and optional persistent, structural and visual digests. Both copies can receive the same follow-up sequence. | A passing sample only covers those steps. The portable UI checks state bytes and pixels separately and uses their combined digest for exact equality. Local probe fuel is reported separately from the charge on the accepted step. |
| State discovery | Desktop recognizes UTF-8 text, structured JSON, stable collections, embedded documents and fixed-size PNGs. A fresh iframe must restore the candidate and save it again. [Persistent surfaces](../packages/wasm-os/src/persistent-surface.mjs) compare path entries, keyed rows and Unicode text. | Unknown bytes, overlapping edits, reordered identities, unsupported transparency and failed restoration retain a recovery proposal. SQL Studio requires an explicit unique key. Its comparisons and File Explorer changes are read-only. |
| Reusing evidence | Device storage, signed room observations and opt-in JSON exchange use the same join by build, descriptor and control count. Full distinguishing sequences run first. | Up to 45 unordered pairs per portable package. The room indexes 64 scopes, evicting inactive builds first. No observation authorizes a merge. |

## Learning across sessions

Open **Evidence** on any portable package with a checkpoint. The first count is shared. The second includes this profile’s trials and imports. Each row describes a pair of control numbers. Either order can be sampled first. A pair that agreed at one checkpoint and differed at another reads **mixed**, even if peers deliver those facts repeatedly or in reverse order. For an observed difference that took several more actions to expose, the join selects the shortest complete sequence and breaks ties by canonical JSON order. Repetitions matter.

Desktop 2 learns by default for portable Wasm packages. When two branches already contain reversed commands from the same digest, the reducer compares the recorded digests. A successful rebase contributes observations with the accepted command. Both reuse existing traffic. The browser or Node participant that executed the second input also checks an unseen pair automatically. This runs off the input path on disposable copies. A queue of up to eight pending classes per window keeps the latest example for each pair and drops the oldest pending class under overload. Closing the window cancels publication of late results. Known pairs skip automatic replay. **Compare orders** can sample them again at another checkpoint. Only a new finding on a committed pair produces a separate signed report. Automatic experiments use room hints. Device imports also guide local stale-input experiments. The reducer derives the pair from retained history. A writer can make a mistaken report. It can change which follow-up tests run first. It cannot change a checkpoint or skip an execution.

A rejected proposal stays on the device. **Export patterns** explicitly includes private trial classes. It contains the build and execution descriptor, control count, pair codes, outcome flags and button paths. Even those codes may reveal which tools you used. No labels, coordinates, frame bytes, log IDs or identities are needed. **Import patterns** validates the normalized SHA-256 and exact target scope before joining locally. The digest identifies content and carries no authentication. No service connects different rooms.

## Choosing how to handle a race

Try **Apps → Concurrent edits**. Your choice applies to your inputs on this device for this page. Other writers can choose independently. Everyone follows the same accepted order.

**High trust** is the default for personal private Desktops and the Chronolog demo. Imagine Alice clicks Reset while Bob zooms. If Reset wins, Bob's browser may submit Zoom once against the reset image. Everyone sees the newly zoomed image. Reversing the operations would have produced a different result. The history preserves Reset, and the retry supplies no evidence that the orders agreed.

**Strict** is the default for other public pages and approval-mode pages. A portable input needs exact agreement across the intervening history. Document edits must merge without a collision. A conflict stays available to review or fork. Select **Workspace default** to clear your override.

| Input | What high trust permits |
| --- | --- |
| Portable app | Reissue the original control at a newer retained head in the same build and execution grant. The regular signed derivation still executes. |
| App with a command interpreter | Restore the newest snapshot in a private frame, play the local action, then check its observation on restore and resave in another frame. Different hidden state or a changed click target can change the outcome. |
| Structured project | Keep unrelated edits. Apply the later edit to a contested pixel, number, boolean or identical replacement range. Keep simultaneous insertions at one cursor in accepted order. The guest must reopen the resulting project. Changes to geometry or identity, incompatible ranges and opaque snapshots can still require recovery. |
| Terminal | Retry a whole printable typing batch at a newer cursor if the same process retained its starting point and simulation shows no outgoing effect. Enter, control keys, explicit saves, signals and Pi prompts stay tied to the original input boundary. |

Neither setting retries an ambiguous submission. A second race stops the automatic attempt. A delegated execution, fixed-step input tape, daemon wake or external effect keeps its own protocol. Changing the setting cannot change permissions, metering, provider selection or receipt checks.

## Separating experiments from signed edits

The shared object is the ordered interpretation of signed facts. Experiment results alone cannot advance the window. Only a definitively stale attempt is eligible for a new automatic proposal. In strict portable mode the worker loads the recorded predecessor from one read view, checks its digest, re-executes the other writer's command and compares that checkpoint too. To move an input past several edits, it repeats this adjacent swap at each recorded predecessor. The previous combined digest must equal the next proposal-only digest. The first mismatch stops the process, even if a later reset could erase the difference. An explicit historical comparison also checks the recorded second result.

The portable interpreter has no external dispatch channel. Each trial starts from the same pinned code and declared image, with fresh memory outside it. A trial rejects impure reads, staged writes, emitted commands, failed exits and invalid image lengths. The general helper requires the supplied interpreter to enforce isolation. An effects array alone cannot contain arbitrary code. Desktop checks at most eight follow-up actions on matching projections when complete state differs. The shortest observed failing prefix becomes a hint.

When exact checkpoints agree, the next signed proposal names the new head, original predecessor and predicted digest. The reducer checks the normal authority and provider rules and requires the derived bytes to match that digest in the same transaction. The experiment itself is local evidence. Another replica need only apply its ordinary derivation policy to the actual accepted step. Signed metadata about a rebase is provenance supplied by the writer, never proof that both orders were tried. A second race does not trigger a retry loop.

The tab retains a held portable input in page-scoped browser storage when available. Recovery needs the same tab, signer, window and build, and the predecessor must still be among the 48 retained points. Browser GUI document proposals use the separate IndexedDB recovery shelf. Historical restoration never substitutes a speculative result for a stored checkpoint.

## What the Desktop learns from other processes

Try this in a Desktop built with the replay lab. Start **Net** in Portable Puzzles. Rotate two different tiles and open **Evidence** in the title bar. The final board can look identical in either order. Undo may expose two different boards because each history remembers a different last move. The first differing follow-up is part of the result. In Kilo, type two letters in separate settled batches. The order is already visible on screen. Both are useful counterexamples to a rule that assumes different inputs are independent.

The unit of replication is still the process and its accepted history. An experiment asks a narrower question about one build, starting point and observation. `replayableProcess` in [interaction.mjs](../packages/wasm-os/src/interaction.mjs) opens a fresh instance, restores a copied checkpoint, and applies the recorded actions. Every step must report rest, no external effects and a bounded cost. The driver validates supplied observation digests, then tries the reversed pair from a fresh restore. Both orders share a budget. A suffix of up to eight identical probes can expose a hidden difference. The driver closes each instance on failure and cancellation. An adapter still has to enforce isolation and accurately report cost. The driver cannot sandbox arbitrary JavaScript.

| Input surface | What the comparison can establish | Where it stops |
| --- | --- | --- |
| 40 puzzle titles | Recorded slides, clicks, keys or menus, then Undo and Redo on the puzzle observation | An unsupported gesture keeps a checkpoint. An illegal permutation cannot count as agreement. |
| Qt Robot Arm and offline control forms | Poses or supported control values in independent frames | Animations, focus and hidden application state may differ. |
| NetHack | Up to 32 simple movement, search or wait commands per manual save. Compare turn, position and selected status fields. | A decision prompt stops the trial. A native dungeon save contains more than this projection. |
| Piskel, Vector Studio, OpenSCAD | Transport the two document changes in both orders. Restore and resave the intermediate documents, including supported pixels. | Overlapping edits or a guest that rejects the combined document stay separate. |
| Terminal, canvas and view processes | Recreate settled input batches on a simulated historical fork. Compare frame and the last 8 KiB of terminal text. | Missing predecessors, requested HTTP, staged topic or drive writes stop replay. Shell read checks use the current filesystem. |
| Fixed-step simulations | At pause, reproduce the saved tick and engine fingerprint. Reverse the last two runs with all seats together. | Automatic trials cover tapes up to two minutes. Full verification remains available for longer recordings. |
| Timers and service processes | The scheduler samples a fenced wake in simulation and compares the adjacent retained checkpoint, RAM, output and frame at the same time. See **Processes**. | A stale fence, a different process incarnation or an external effect supplies no positive evidence. |
| Effect receipts | Compare a retained virtual HTTP digest and claim with the accepted record. Native callers can use `runtime.audit(destination, effectId)` to check a sealed release against its delivery journal. | Neither path contacts the provider. A matching identity cannot establish what happened remotely. An unknown delivery stays unresolved. |

### How results travel

The lab keeps the most recent experiment available to **Run again** while the window is open. The local summary contains action classes and result bits. A writer can contribute a new observation to the room for a retained point of the same build. The window manager checks the GUI point author or the retained process checkpoint and folds the unordered class pair by bitwise union. Repeating an observation adds nothing. Seeing agreement and disagreement retains both. The room holds up to 528 pairs per build and 64 builds. Eviction uses the deterministic window manager history. Private copies keep their observations on the device.

An observation message contains the window ID, build, point and three integers. It omits command arguments, keys, document data and external response bodies. This minimization applies to the extra evidence message. The ordinary shared application history still contains the operations and saves needed to replicate the machine.

Reported observations are hints from writers. They cannot approve a merge, bypass a continuation fence or trigger an effect. The author’s [conflict policy](#choosing-how-to-handle-a-race) determines whether to propose an ordered retry. The ordinary admission rules decide whether that new command is accepted.

## Run the two-browser examples

From the OS checkout and a sibling Tendriller checkout on Node 24, use the same test app and packages as the automated checks.

```sh
node scripts/desktop-apps/control-app.mjs tests/fixtures/control-calculator.html /tmp/sum.json
cd ../tendriller
npm ci --ignore-scripts
npm run build:artifacts
node --test scripts/test/browser/gui-runtime.test.mjs
DESKTOP_COOP=1 node --test scripts/test/browser/desktop-wm-e2e.test.mjs
DESKTOP_CONTROL_APP=/tmp/sum.json node --test scripts/test/browser/desktop-wm-e2e.test.mjs
DESKTOP_PACKAGE=../chronolog-os/examples/portable/mandelbrot.json node --test scripts/test/browser/desktop-wm-e2e.test.mjs
```

The browser tests use the local packed host fixture and Chromium. Normal visitors use the published page without a visitor-side process.
