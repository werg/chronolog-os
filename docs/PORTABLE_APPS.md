# Installing portable Wasm apps

A room can acquire a new Wasm application while the desktop is running. The room holds the program, window, current state, commands and saved results. The participant who acts runs the step in their own browser and attests it in the same fact. Each replica follows its own derivation policy. A replica accepting an eligible signed claim can display the committed image without executing the application.

## Try it in two browsers

Use a Desktop created from the updated Tendriller template. The WM reducer and UI need to be provisioned together once. Subsequent installs need no page deployment.

1. As an administrator, choose **Upload package…** under **Workspace apps** in the Apps drawer, pick [mandelbrot.json](../examples/portable/mandelbrot.json) and confirm its title and SHA-256. The application is an interactive Mandelbrot set explorer. Its 2,382-byte package has digest `70f18aaf552e0598f4f19b4cd957c9726f5c9c40d8836eb98fd325a79e45e2dd`. The confirmation also lists what the app can do here, including which of its inputs commute, from the package's [commutation profile](#commutation-profiles).
2. In a second signed-in browser with write access, launch **Mandelbrot Explorer**. Click a detail to center and zoom or change the palette. Each click runs one step in that browser and commits it at the window's current head.
3. Choose **Verify action** on the other device. This executes the latest command locally on the retained predecessor and compares the SHA-256 of the entire result, including state and pixels, and every usage counter including Wasm operations. An unavailable predecessor or fork boundary limits verification. A mismatch leaves the shared result intact.
4. **Fork** copies a reference to the current point and starts an independent window. Uninstall the package to remove its launcher. Existing windows and forks keep their pinned version. Reinstall the same package name with new bytes to upgrade the launcher. Old versions and staged blobs are retained.

Only install applications you trust. Inspect the module and its origin before confirming. The public OS domain grants each linked WASI program up to 100 million fuel and three 64 KiB memory pages. Private domains cannot install these public descriptors. Browser resource consumption and module behavior remain the responsibility of the publisher. Shared state and pixel buffers are readable by room participants.

## Build a package

From the OS checkout with the sibling Tendriller source, Node 24 and WABT installed, run

```sh
wat2wasm examples/portable/mandelbrot.wat -o /tmp/mandelbrot.wasm
node scripts/desktop-apps/package.ts examples/portable/manifest.json /tmp/mandelbrot.wasm /tmp/mandelbrot.json
node scripts/desktop-apps/profile.ts /tmp/mandelbrot.json --write
cmp examples/portable/mandelbrot.json /tmp/mandelbrot.json
```

The [example manifest](../examples/portable/manifest.json) plus the base64 `wasm` field form a UTF-8 JSON package. The format is `chronolog/rgba-wasm/v1`. The lowercase name identifies an installation. The complete file digest identifies one version. A room holds up to 32 packages, each up to 1 MiB. The publisher stages 24 KiB blocks keyed by digest in the admin-protected shared VFS under `/system/pkg-<digest>-<index>`. It reads and verifies the bytes before submitting the registry change. Competing installs compare the prior build. A failed operation may leave unreferenced blocks.

Import only `env.memory` with a minimum of one 64 KiB page. If a maximum is declared it must be one page. Use scalar code with direct calls. The linker rejects unsupported features including tables and memory growth. Export `step(i32 action, i32 x, i32 y)`. Each invocation gets a fresh instance. The runtime restores the previous bytes before calling step. Only the first `stateBytes` bytes followed by `width × height × 4` RGBA bytes survive. Together they must fit the page. Width and height are each 1–256. Pixels are row-major starting at the upper left.

| Input | Meaning |
| --- | --- |
| 0, 0, 0 | Initialize a new window |
| −1, x, y | Tap a pixel |
| 1 through 8, 0, 0 | Invoke a declared button by its one-based index |

This ABI suits compact visual tools, turn-based games and simulations. The existing puzzle, NetHack and fixed-clock apps retain their own runtimes. Arbitrary native executables, GTK window forwarding and unrestricted browser scripts are outside this ABI.

## Commutation profiles

A package can carry a `profile` field, measured once when the package is built. `profile.ts` runs the package's own step in fresh Wasm instances, as the runtime does. For each of three seeds it walks to a checkpoint with seeded inputs. From that checkpoint it runs every pair of input classes in both orders on fresh copies. The classes are a tap and each declared button. Taps try the centre and edges first, then seeded pixels. The same seeds give the same profile, so the `cmp` above checks the profile too.

Each pair gets one outcome. `always` means every sample agreed. `never` means none did. `conditional` names a rule over the two inputs' arguments that held for at least three agreeing samples and for no differing one. `unknown` means too few informative samples. A row keeps its sample counts and the shortest counterexample, including any follow-up inputs that exposed the difference. An input that is refused on its own is not counted.

| Mandelbrot pair | Outcome |
| --- | --- |
| Zoom in · Zoom in, Zoom in · Palette, Tap · Palette, Palette · Reset view | always |
| Zoom in · Reset view, Tap · Reset view, two different taps | never |
| Tap · Zoom in | conditional: the tap is at the centre, 60, 50 |

The profile's `build` is the SHA-256 of the package without its `profile` field, byte for byte as `package.ts` writes it. Desktop ignores a profile for any other build.

When a strict-mode input is refused as stale, Desktop pairs it with each intervening input.

- If every pair is `always`, a `conditional` whose rule holds, or two identical inputs, Desktop skips running both orders. It runs only the held input once at the new head and proposes it with the predicted digest.
- If any pair is `never`, Desktop holds the input for review or a fork without running anything.
- Otherwise it runs the live experiment at every intervening checkpoint, as without a profile.

The profile is a hint for the proposing browser. It can only skip that browser's own experiment. The reducer still re-executes the accepted step, checks the predicted digest and applies the ordinary admission rules, exactly as without a profile. A wrong profile can at most rebase an input that a live experiment would have held. **Compare orders** always runs both orders live.

Other runtimes plug in a driver module: `node scripts/desktop-apps/profile.ts driver.mjs [arguments] --out profile.json`. The module exports `driver(argv)`, which resolves to a `replayableProcess`, its build, a start checkpoint, the input classes and a generator. A class fixes positions of an array command and leaves `null` for arguments. For example `['slide', null]` covers every Fifteen slide. Rules compare arguments: `same`, `differ`, `disjoint` for id lists, and `is` for one side's value. A Desktop GUI app names its profile asset in its `gui-catalog.mjs` entry, for example `profile:'fifteen-profile'`, and Desktop uses it only when its `build` equals the app asset's digest. In strict mode a stale input that the profile says commutes then replays at the head as in high trust. The copy must still restore and resave before the window manager admits it. [profile-puzzle.ts](../scripts/desktop-apps/profile-puzzle.ts) drives a packed Portable Puzzles document in headless Chromium through its own checkpoint adapter, with Undo and Redo as follow-ups.

## What a successful step means

1. An administrator grants a program on the dedicated `runs` topic. The signed binding associates a package digest with a `wasi-proc-v3` descriptor and display parameters. The linker adds the [WASI adapter](../scripts/desktop-apps/step-adapter.wat) to the scalar module. One page holds the app image and two more hold adapter scratch space. Grants retain up to 128 builds so that older windows can continue to run.
2. The submitter sends one attestation-enabled intent with two ordered updates. In `runs.run` the reducer checks the build, predecessor, device, client and command. It constructs stdin from three command bytes followed by the predecessor image. Initialization has only the command bytes.
3. Chronolog derives the result under the pinned descriptor. The reducer rejects abnormal exits, writes, commands and malformed output. It stores the image as a page tree. The receipt contains the intent, submitter, descriptor, SHA-256 of the base64 stdin string, usage, output byte digest, root and length.
4. In `wm.commitStep` the window manager checks the receipt against this intent and window and advances the head. It accepts only the submitter's own run at the current head (`wm:stale_run` otherwise). A rejection rolls back both updates. The ordinary GUI save route refuses these windows.

The receipt identifies the submitter. Chronolog stores signed derivation claims separately. A replica configured to trust eligible submitters may accept a wrong claim. A claims-only replica without sufficient trusted signatures waits. **Verify action** bypasses the derivation cache and signed claims and runs the pinned descriptor locally. It reports discrepancies without changing history.

## Other shared work

- The browser process scheduler uses `dispatchLatest` to coalesce observations and withdraw obsolete work. It observes process continuations independently of the visible app type. A pending HTTP request blocks autonomous resumption. An inbox wins over the timer. The OS checks incarnation, predecessor and consumed step on settlement.
- `gui-runtime` checks checkpoint integrity, application identity, semantic commands and observations. A failed replay restores the retained checkpoint.
- A program that goes on by ticks can run live as a process of the OS (`@chronolog/wasm-os/live-session`): inputs go over direct links, and the log runs each stretch again. See [one shared world](SHARED_INTERACTIONS.md#one-shared-world-independent-players).

## Integrate another runtime

Use the following kit helpers with a dedicated public topic and an application reducer in the same domain.

| Helper | Responsibility |
| --- | --- |
| `derived-binding` | `grantWasiProgram` pins program bytes, limits and metadata. `auditWasiCommand` checks an independently reconstructed input, digest and usage. |
| `derived-command` | `derivedCommandSource` takes application admission and input construction code for a fixed-size pure binary result. `submitDerivedCommand` pairs computation and consumption in one log operation. Reuse the operation ID on retries. |

The Desktop example in Tendriller lives under `docs/tutorial/templates/desktop`. Follow `step-grants.mjs` for provisioning and audit, `step-program.mjs` for the application ABI and `domain.mjs` for the consumer. External effects need their own durable delivery and deduplication protocol.
