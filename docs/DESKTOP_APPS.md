# Shared applications for Chronolog Desktop

See [Install apps and delegate execution](EXECUTION_PROVIDERS.md) for portable Wasm packages. Browser and optional Node providers submit metered actions through Chronolog. The other GUI apps below retain their own checkpoint and replay formats.

## Talk and build together

[Open the public Desktop](https://chronolog-os-demo-f4fg.tendriller.site/). The updated template adds **Room Chat** for replies, reactions and shared proposals. To connect a coding client, choose **Connect your agent**, copy the setup command and prompt for Claude Code or Codex, and paste the one-use code into the pairing form. Type `@local` followed by a request in the paired tab. The coding session must stay active. This route needs no publisher grant.

On enabled premium or sponsored pages, try `@cloud Write a Python file that draws a triangle using ASCII.` Ordinary conversation stays in the room. Only the explicitly addressed message goes to the provider. Replies are public. Review code before saving under `/shared/proposals/`. Saving creates a new file without running it. Neither pairing nor Workers AI receives control of the surrounding page. The live page requires an updated service and a fresh template publication for these features.

## Try a visual application

Select **Vector Studio** in the gallery. Change the sun’s radius or a color in CodeMirror and watch the SVG preview. **Next scene** switches between a sunset and an orbital drawing. In a shared window, wait for the other browser to see the drawing. Use the history slider to inspect an earlier version, then **Fork here** to take the design in two directions. A private window has its own IndexedDB history.

Only the SVG source is retained. The preview uses an image element inside the sandbox. It never evaluates source as page markup. An exported SVG remains a source file from its authors. Review shared files before embedding them in other sites. The app accepts up to 262,144 UTF-16 code units. A settled edit can be a compact JSON field update or splice when exact byte reconstruction succeeds. The editor uses the same head check as the other GUI apps. Simultaneous edits can conflict.

To rebuild the self-contained document, run `node scripts/desktop-apps/vector-editor.mjs ../tendriller` after installing the locked Tendriller dependencies. The builder includes the upstream licenses and writes `vector.json` in the Desktop template. The page downloads it only on launch or restoration.

| Desktop feature | Where it executes |
| --- | --- |
| Bundled document apps and puzzles | Browser sandbox with an opaque origin, no external frame URL. Private history or room checkpoints. |
| Freedoom | Browser simulation worker for each player, with direct controls and shared replay. |
| Terminal, canvas and view processes | Private browser VM or shared Chronolog processes with browser rendering. |
| Files, package inspector and developer tools | Browser interfaces over the workspace. A local window can still read and edit shared files. |
| Pi | In-browser demo responder or WebGPU inference after downloading model assets. Ollama or another compatible endpoint is optional. |
| Installed Wasm packages | Requesting browser by default. A window owner can explicitly accept a browser or Node participant for pure steps. |

The page still needs access to its published assets and a room session for collaboration. The catalog does not require a visitor-side agent.

## Share a window

Open the same Desktop page in two browser profiles with write access. Select **Shared** and launch **Fifteen**. Both peers see the same window. Slide tile 9 left in one profile, then slide tile 1 up in the other. Choose **Fork here** or use **Machine history** to inspect and branch a point. Reopening the page restores the room's active windows. Choose **Private** before opening a window to keep that copy on this device. Read-only visitors can watch shared windows and use private ones.

**GUI apps** includes Vector Studio, Qt Robot Arm, Piskel, NetHack and OpenSCAD. **Portable Puzzles** and the Fifteen shortcut cover the 40-game collection. The page fetches its own compressed bundles on demand and checks the SHA-256 of each document. Visitors need no companion service. The page already provides a CodeMirror editor and a shared VFS.

Each browser renders the upstream app in an isolated frame. The shared window manager orders settled edits and stores the app build, parent, command when available, digest and checkpoint reference. A writer must name the current head. Concurrent writes against one head can have only one winner. An out-of-date writer rejoins the latest accepted state and may lose uncommitted changes. A shared fork refers to an existing checkpoint and has its own subsequent history. Anyone with access to the room can read shared checkpoints, including document contents.

A shared window retains the most recent 48 points. Saves up to 28 KiB commit in the same operation as their shared VFS bytes. Larger saves stage chunks first and commit the reference last, up to 4 MiB stored and 32 MiB decoded. Staged bytes can survive a rejected edit. Old files remain in the shared drive after history eviction or window close. The browser validates size and SHA-256 on restoration. Fifteen can advance an up-to-date peer by executing the slide against the prior board and comparing the resulting observation. It can fall back to a checkpoint. Other applications can reopen from their shared saves. NetHack requires **Save** at a command prompt, including the first time a player shares the dungeon.

**Machine history** shows up to 120 changes observed by this tab across shared and private windows. The view pins the selected range while live updates continue. The graph shows process steps, GUI checkpoints and shared revisions. An available checkpoint can fork one window. The machine view clears on reload. The underlying shared windows and saved histories outlive the view.

The peer count includes this tab and humans and agents seen over the last five minutes. It measures recent activity. Idle tabs can drop out and closed tabs can linger until cleanup. New shared edits carry the tab's presence identifier and refresh the count even if ephemeral signals are unavailable. There is no periodic heartbeat.

The light and dark switch follows system appearance until a preference is saved. It styles the desktop, app controls and Fifteen display. Art, dungeon colors and game palettes retain their meaning. Qt's native scene theme is a replayable action controlled inside Qt.

## Share drafts while working

Open the same shared **Canvas Paint**, interactive TUI or **Data Explorer** window on two admitted devices. Select **Join live preview** in each window. Wait for the direct peer count. Start dragging on Canvas Paint and hold the mouse down. The other participant can see your pending stroke before the shared shape count changes. Releasing the mouse commits the shape. **Leave live preview** stops the direct channel and keeps the shared app open.

Joining makes unfinished input visible to other joined members of that process. This can include terminal keystrokes. Leave previews off for sensitive input. Normal committed work still goes to the room. A private window has no preview link. A direct connection can fail on restricted networks, and preview delivery is best effort. Ordinary saves and commits remain available.

## Play a shared simulation

In **Shared → GUI apps**, open **Freedoom · Co-op**. Two admitted writers with distinct device keys open the same window and choose **Join P1** and **Join P2**. Public edit access alone can leave live signals unavailable. Ask the owner for a writer invite if the page reports missing membership. P1 presses **Start** when the link is ready. Click the view to focus it. Use W/S to move, A/D to strafe, the arrow keys to turn, Space to use and F for action. Each player sees their own view. Audio is disabled.

P1 orders inputs at 35 ticks per second. The browsers exchange controls directly over WebRTC. Only players opt into the match. The log service carries discovery and connection setup, which can reach other readers. The current connection uses host candidates only. Try two profiles on one machine or peers on a common LAN. Networks that block direct connectivity can prevent joining.

Pause to save the ordered inputs, or use **Save replay**. P1 also saves every five seconds of play. A player change restarts from the last published save. Leave your player slot to **Verify replay** in a new worker or **Fork** the saved match. A match can hold 30 minutes. Replay runs from the beginning and may take longer on slow devices. The game fingerprint helps detect divergence. It cannot certify an honest player or a legal move.

The page includes [Freedoom Phase 2](https://github.com/freedoom/freedoom/releases/tag/v0.13.0) and a [Doomgeneric](https://github.com/ozkl/doomgeneric/tree/e257a09527062bfb986b6e5e0780839b6cbd5b71) port. Use **Credits** and **Engine source** in the window for licenses and corresponding source. See [Shared interactions](SHARED_INTERACTIONS.md) for the application boundaries.

## Watch a replay

Open the Desktop example and choose **Watch it live** or add `?demo=replay` to its URL. The built-in Fifteen app needs no local server. Its real Wasm engine plays three moves. Open **History** on narrow screens. The journal shows how a movement becomes a named command, how many bytes the command takes, and whether a second instance reproduced the observed result.

Choose **Slide 9 left**, then **Fork here**. Try a different move in the copy and choose **Latest** in the original. **Replay this path** follows the selected point's ancestors, including a rewind followed by a new continuation. It plays in a disposable copy. **Stop** returns to the live app. **Resume** reopens both histories after reload.

**Copy replay link** is available for verified paths from the built-in starting board with up to 47 slides. For example, `?demo=replay#fifteen=9.13.11` contains only the tile targets. The recipient runs those moves afresh against their own copy of this demo. A link contains no source checkpoint or expected digest. It depends on this version's opening layout. The app rejects illegal moves. Choose **Try it yourself** or `?demo=history` for an untouched board.

## What a match means

| Journal result | Evidence |
| --- | --- |
| Replay matched | A fresh instance restored the preceding save, interpreted a compact action, then returned the expected SHA-256 of its declared observation. |
| Edit matched | A bounded change to serialized project fields or a text splice reproduced the exact saved bytes. This check can run without opening another editor. |
| Checkpoint | A local recovery point, including unsupported actions or work omitted when the verifier queue is full. |
| Checkpoint only | Replay diverged, timed out or could not start. No claim of equivalence is made. |

The journal always retains an independent checkpoint. Command sizes are UTF-8 JSON sizes and exclude the checkpoint, metadata and digest. They measure replay instructions, not total storage. Saves retain private document data. Private checkpoints stay in this browser. Shared checkpoints go to the room.

The [bridge](../scripts/desktop-apps/bridge.mjs) accepts an adapter with `save()`, `restore(bytes)`, and optional `label()`, `describe()`, `observe()` and `perform(command)`. An automatic adapter calls `changed()` after relevant changes. The bridge groups notifications over 150 ms. For an observing adapter it rejects ongoing composition or pointer input and looks for two equal canonical strings at least 55 ms apart, with a limit of 16 observations. Qt also waits for its own animation and native controls to settle. This is a heuristic. Later callbacks and hidden state can still change.

An observer chooses which facts matter. The puzzle adapter uses the engine's save with timer and cursor information excluded. Clicks, keys and menu actions have interpreters shared by the collection. Fifteen refines a click into a tile command. A drag or configuration operation can retain a label and snapshot alone. The Robot Arm adapter reads the native Qt accessibility labels and samples the material background from WebGL. It replays named changes via native controls, correcting slider rounding with arrow keys. This integration is specific to the pinned example.

The desktop runs one automatic verifier per window with a backlog of three. It keeps the live frame usable. Automatic execution is confined to supported puzzle and Robot Arm interpreters. Project edits use an exact digest after reconstruction, with a 2 MiB limit on the diff inputs and a 2 KiB command limit. Larger projects retain checkpoints. No background replay of arbitrary shell commands, network actions or external file writes is performed.

## Refresh packaged assets

The desktop ships its app bundles. Maintainers can regenerate them from the Chronolog OS checkout beside Tendriller with Node 24, npm, curl, tar, unzip, Emscripten 4.0.20, CMake, Ninja and Perl.

```sh
node scripts/desktop-apps.mjs build
node scripts/desktop-apps.mjs embed
node scripts/desktop-apps/puzzle-pack.mjs
node scripts/desktop-apps/embed-art.mjs art qt cad
node scripts/desktop-apps/embed-nethack.mjs artifacts/desktop/nethack ../tendriller/docs/tutorial/templates/desktop
node scripts/desktop-apps/doom-data.mjs
node scripts/desktop-apps/doom-engine-build.mjs artifacts/desktop/doom-engine ../tendriller/docs/tutorial/templates/desktop
node scripts/desktop-apps/doom-engine-verify.mjs
```

Check the published part counts in `gui-catalog.mjs` after rebuilding. A changed build digest requires the matching application version for old saves. Review the upstream source, licenses and redistribution requirements before publication. Keep the staging tree in `artifacts/desktop` out of commits.

| App | What runs | Try |
| --- | --- | --- |
| Freedoom Phase 2 | Doomgeneric in a Wasm worker, independent views and a 35 Hz shared clock | Join with two page members, play, pause and verify the replay |
| Qt Robot Arm | Official Qt 6.8.0 Wasm, Qt Quick 3D and WebGL 2 | Change the arm controls and switch themes |
| Portable Puzzles | Forty upstream C games compiled with Emscripten | Open Fifteen, move a tile, drag History back, then choose Latest |
| Piskel | Upstream JavaScript pixel editor with in-frame confirmation dialogs | Draw, export PNG and import another image |
| NetHack | NetHackWeb and the upstream NetHack 5.0 Wasm engine | Accept a role, play a turn and use the Desktop Save button at a command prompt |
| OpenSCAD | Playground, plain source editor and the OpenSCAD Wasm engine | Edit a model and press F5. Optional library packs are omitted |

## Boundaries and history

Chronolog process windows have retained step history and checkpoint forks. GUI applications share their declared checkpoint state and actions. Their DOM, JavaScript runtime, GPU resources and event timing remain local to each renderer.

### What each window can restore

| Application | Checkpoint boundary | Restored state |
| --- | --- | --- |
| Fifteen and the 40-game collection | Accepted actions at the common C frontend, after control returns to JavaScript | Linear memory, typed mutable Wasm globals, drawing surfaces, timers and UI controls |
| Qt Robot Arm | Completed supported gestures and keyboard actions | Four joint angles, collision status and Material theme. Transient focus and animation timing are excluded. |
| Piskel | Project edits | Native sprite project including layers, frames and playback speed |
| OpenSCAD | Project changes | Source and project settings. Geometry rebuilds. Camera position, worker and editor undo state are transient. |
| NetHack | Manual Save at a dungeon command prompt | Native dungeon save and settings. The engine reopens the save to continue. Its normal save semantics apply. |

For the Wasm path, `puzzle-wasm.mjs` exports numeric mutable globals at build time and copies the heap and global values at a safe point. It assumes a fixed function table, an idle stack and a host adapter that can restore every relevant resource. All puzzle titles share one adapter. Arbitrary browser windows with live workers, network requests or GPU objects need separate support.

The Desktop owns the timeline. Each document sends a private MessagePort with a per-frame nonce. The parent checks its source, origin and nonce. The bundled app runs in an opaque sandbox. Restore starts a hidden instance and keeps the original until the candidate reports success. A fork owns an independent copy of the selected point. Playing after a rewind appends a new point, retaining later points until eviction. Resume opens the latest saved point. Wait for the save indicator to clear before closing.

In Private mode, IndexedDB holds up to 24 local copies per page, each limited to 48 points or 64 MiB after compression. Each input is at most 32 MiB. Writes update the payload and branch together and reject stale heads. Reopen checks the app build, byte length and SHA-256 digest. The Resume drawer can delete a closed copy's Desktop history. This does not clear an upstream app's own databases. Browser storage eviction or a build change can make saves unavailable. Keep important work separately.

## Linux display experiments

`packages/riscv-core/ts/display.mjs` exposes `createDisplay(canvas)`. Pass raw reactor device snapshot bytes to `display.snapshot(bytes)` or a completed BGRA frame to `display.present({width,height,pixels})`. Treat the frame as immutable through the next animation frame. A missing scanout returns null. Close the display with `destroy()`. A caller can use `onLost` to replace the canvas after WebGPU device loss. This presentation API is independent of the app launcher.

The reader understands CRVSNP05 and CA64SNP1. Frame presentation is local, coalesces pending frames, and falls back to Canvas2D if WebGPU is unavailable. Neither GPU results nor browser timing enter the VM. The Linux default remains headless. Both emulators have the same 2D VirtIO device. The tested RISC-V image registered fb0 with modesetting enabled, but the live probe did not produce a flushed frame. The current ARM64 kernel recipe lacks the RISC-V DRM options. Neither emulated machine advertises 3D acceleration. The Qt demo uses its own browser graphics path.

## Browser checks

Run `checkActionHistory(page, screenshotPath)` from [browser-check.mjs](../scripts/desktop-apps/browser-check.mjs) with Playwright Chromium on a clean Desktop at 1440 × 940. It exercises three verified moves, interrupted playback, rewind, link replay in a clean browser context and a fork. The check writes a replay URL to the browser clipboard. `checkProjectEdits()` loads the sibling template modules to exercise exact and rejected edits.

The Desktop template lives under `docs/tutorial/templates/desktop` in Tendriller. Run `checkSharedGui(a,b,screenshot)` in two separately signed-in Playwright contexts on a fresh page. The check covers moves from both authors, fork visibility and reload. Run `checkMachine(page,prefix)` in a fresh private context for the machine timeline and theme switch. `checkBuiltin(page,screenshot)` deliberately damages an older point of a local test fork and verifies the live board survives. Pass the Playwright browser to `checkPuzzleCollection(browser)` for the upstream adapter checks.

Run the portable contract checks on Node 24 with the following command.

```sh
node scripts/test-strict.mjs tests/desktop-apps.test.mjs tests/scanout.test.mjs
```
