# Collaboration without an app-specific adapter

Try two experiments with [Mandelbrot Explorer](../examples/portable/mandelbrot.json). An administrator installs it under **Workspace apps** in the Apps drawer. Let a second writer open the same window. No function in the collaboration layer knows what a fractal is.

1. Choose **Zoom in**, then **Reset view**, then **Compare orders**. The browser runs both orders on disposable copies of the same checkpoint. Reset followed by zoom leaves a different picture. The displayed digests cover every state byte and every pixel. The window stays at its current checkpoint.
2. Open **Settings** and set **When my edits conflict** to **Ask me to review**. Zoom at the same time from two browsers. When both commands address the same predecessor and one is refused as stale, Desktop first reads the package's [commutation profile](PORTABLE_APPS.md#commutation-profiles). Two zooms commute, so it submits the second zoom at the new head without comparing orders. A zoom refused after a reset is held at once, because the profile records that they never commute. Choose **Keep on fork** to use the original predecessor or discard the held input. The original shared window stays put. For a pair the profile does not settle, Desktop runs both orders on disposable copies first.

This works for any installed package that meets the [portable step ABI](PORTABLE_APPS.md). Live shared input, historical checkpoints, branches and finite replay checks also work for self-contained documents whose state is represented by standard controls. The two classes support different checks.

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

## The five mechanisms

| Mechanism | What the implementation uses | Limits |
| --- | --- | --- |
| Framework capture | [Control surface](../packages/wasm-os/src/control-surface.mjs) traverses native inputs, selections, open shadow roots and supported ARIA controls. Replay uses native setters and events. | A canvas-only widget, a hidden heap or a closed shadow root may have no reconstructible controls. A Qt or GTK app needs an exposed surface or a dedicated interpreter. |
| Speculative ordering | [Interaction experiments](../packages/wasm-os/src/interaction.mjs) execute A then B and B then A from independent copies, with metered fresh WASI instances for portable packages. | Up to 47 intervening inputs within a single fuel budget, same grant and build. No retry after an uncertain submission. |
| Interaction boundaries | A portable step ends when the linked program returns its fixed-size image. Controls group adjacent edits, retain activations in order, and sample the projection until quiet. The bridge checks pointer and composition state. | A quiet projection cannot establish that arbitrary background tasks are complete. Oversized commands fall back to checkpoints. |
| Equivalence | The observer records a complete checkpoint digest and optional persistent, structural and visual digests. Both copies can receive the same follow-up sequence. | A passing sample only covers those steps. The portable UI checks state bytes and pixels separately and uses their combined digest for exact equality. Local probe fuel is reported separately from the charge on the accepted step. |
| State discovery | Desktop recognizes UTF-8 text, structured JSON, stable collections, embedded documents and fixed-size PNGs. A fresh iframe must restore the candidate and save it again. [Persistent surfaces](../packages/wasm-os/src/persistent-surface.mjs) compare path entries, keyed rows and Unicode text. | Unknown bytes, overlapping edits, reordered identities, unsupported transparency and failed restoration retain a recovery proposal. Row comparison requires an explicit unique key. |

## Choosing how to handle a race

Open **Settings** and choose **When my edits conflict**. **Apply them in order** selects high trust. **Ask me to review** selects strict. Your choice applies to your inputs on this device for this page. Other writers can choose independently. Everyone follows the same accepted order.

**High trust** is the default for personal private Desktops and the Chronolog demo. Imagine Alice clicks Reset while Bob zooms. If Reset wins, Bob's browser may submit Zoom once against the reset image. Everyone sees the newly zoomed image. Reversing the operations would have produced a different result. The history preserves Reset, and the retry supplies no evidence that the orders agreed.

**Strict** is the default for other public pages and paranoid pages. A portable input needs exact agreement across the intervening history. Document edits must merge without a collision. A conflict stays available to review or fork. Select **Workspace default** to clear your override.

| Input | What high trust permits |
| --- | --- |
| Portable app | Reissue the original control at a newer retained head in the same build and execution grant. The regular signed derivation still executes. |
| App with a command interpreter | Restore the newest snapshot in a private frame, play the local action, then check its observation on restore and resave in another frame. Different hidden state or a changed click target can change the outcome. |
| Structured project | Keep unrelated edits. Apply the later edit to a contested pixel, number, boolean or identical replacement range. Keep simultaneous insertions at one cursor in accepted order. The guest must reopen the resulting project. Changes to geometry or identity, incompatible ranges and opaque snapshots can still require recovery. |
| Terminal | Retry a whole printable typing batch at a newer cursor if the same process retained its starting point and simulation shows no outgoing effect. Enter, control keys, explicit saves, signals and Pi prompts stay tied to the original input boundary. |

Neither setting retries an ambiguous submission. A second race stops the automatic attempt. A fixed-step input tape, daemon wake or external effect keeps its own protocol. Changing the setting cannot change permissions, metering or receipt checks.

## Separating experiments from signed edits

The shared object is the ordered interpretation of signed facts. Experiment results alone cannot advance the window. Only a definitively stale attempt is eligible for a new automatic proposal. In strict portable mode the worker loads the recorded predecessor from one read view, checks its digest, re-executes the other writer's command and compares that checkpoint too. To move an input past several edits, it repeats this adjacent swap at each recorded predecessor. The previous combined digest must equal the next proposal-only digest. The first mismatch stops the process, even if a later reset could erase the difference. An explicit historical comparison also checks the recorded second result. A package's commutation profile can skip this local experiment or stop before it. It cannot skip the reducer's re-execution, its digest check or admission.

The portable interpreter has no external dispatch channel. Each trial starts from the same pinned code and declared image, with fresh memory outside it. A trial rejects impure reads, staged writes, emitted commands, failed exits and invalid image lengths. The general helper requires the supplied interpreter to enforce isolation. An effects array alone cannot contain arbitrary code. Desktop checks at most eight follow-up actions on matching projections when complete state differs. The window names the first action after which the copies differ.

When exact checkpoints agree, the next signed proposal names the new head, original predecessor and predicted digest. The reducer checks the normal authority rules and requires the derived bytes to match that digest in the same transaction. The experiment itself is local evidence. Another replica need only apply its ordinary derivation policy to the actual accepted step. Signed metadata about a rebase is provenance supplied by the writer, never proof that both orders were tried. A second race does not trigger a retry loop.

The tab retains a held portable input in page-scoped browser storage when available. Recovery needs the same tab, signer, window and build, and the predecessor must still be among the 48 retained points. Browser GUI document proposals use the separate IndexedDB recovery shelf. Historical restoration never substitutes a speculative result for a stored checkpoint.

## Replaying a process on a disposable copy

Different inputs are not automatically independent. Rotate two different tiles in the Net puzzle and the final board can look identical in either order. Undo still tells the two histories apart, because each remembers a different last move. That is why a comparison runs follow-up actions after the pair and reports the first one that differs.

The unit of replication is still the process and its accepted history. An experiment asks a narrower question about one build, starting point and observation. `replayableProcess` in [interaction.mjs](../packages/wasm-os/src/interaction.mjs) opens a fresh instance, restores a copied checkpoint, and applies the recorded actions. Every step must report rest, no external effects and a bounded cost. The driver validates supplied observation digests, then tries the reversed pair from a fresh restore. Both orders share a budget. A suffix of up to eight probes can expose a hidden difference. The driver closes each instance on failure and cancellation. An adapter still has to enforce isolation and accurately report cost. The driver cannot sandbox arbitrary JavaScript.

The Desktop uses these comparisons in two places. **Compare orders** in a portable package window runs both orders of the last two inputs, and strict mode repeats the comparison at each intervening checkpoint before it moves a held input, unless the package's commutation profile already settles every pair. For a GUI app with a command interpreter, high trust replays your one action on a hidden copy of the accepted head, then checks the copy's observation after a restore and resave. Strict mode does the same when the app's profile says the action commutes with every intervening one. Results stay in the browser that ran them. Only the signed step that follows enters the shared history.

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
