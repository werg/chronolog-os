# Installing portable Wasm apps

A room can acquire a new Wasm application while the desktop is running. The room holds the program, window, current state, commands and saved results. The participant who acts runs the step in their own browser and attests it in the same fact. Each replica follows its own derivation policy. A replica accepting an eligible signed claim can display the committed image without executing the application.

## Try it in two browsers

Use a Desktop created from the updated Tendriller template. The WM reducer and UI need to be provisioned together once. Subsequent installs need no page deployment.

Desktop 2 uses the default [learning and replay](GENERIC_INTERACTIONS.md) for browser execution. Only the executing client samples new committed pairs. The report is advisory and has its own operation ID.

1. As an administrator install [mandelbrot.json](../examples/portable/mandelbrot.json) from the Desktop and confirm its title and SHA-256. The application is an interactive Mandelbrot set explorer. Its 734-byte package has digest `32e5a51d7c683e2319255aa6e97bc1cca0222ead5b74343f836d107eb358b169`.
2. In a second signed-in browser with write access, launch **Mandelbrot Explorer**. Click a detail to center and zoom or change the palette. Each click runs one step in that browser and commits it at the window's current head.
3. Choose **Verify action** on the other device. This executes the latest command locally on the retained predecessor and compares the SHA-256 of the entire result, including state and pixels, and every usage counter including Wasm operations. An unavailable predecessor or fork boundary limits verification. A mismatch leaves the shared result intact.
4. **Fork** copies a reference to the current point and starts an independent window. Uninstall the package to remove its launcher. Existing windows and forks keep their pinned version. Reinstall the same package name with new bytes to upgrade the launcher. Old versions and staged blobs are retained.

Only install applications you trust. Inspect the module and its origin before confirming. The public OS domain grants each linked WASI program up to 100 million fuel and three 64 KiB memory pages. Private domains cannot install these public descriptors. Browser resource consumption and module behavior remain the responsibility of the publisher. Shared state and pixel buffers are readable by room participants.

## Build a package

From the OS checkout with the sibling Tendriller source, Node 24 and WABT installed, run

```sh
wat2wasm examples/portable/mandelbrot.wat -o /tmp/mandelbrot.wasm
node scripts/desktop-apps/package.mjs examples/portable/manifest.json /tmp/mandelbrot.wasm /tmp/mandelbrot.json
cmp examples/portable/mandelbrot.json /tmp/mandelbrot.json
```

The [example manifest](../examples/portable/manifest.json) plus the base64 `wasm` field form a UTF-8 JSON package. The format is `chronolog/rgba-wasm/v1`. The lowercase name identifies an installation. The complete file digest identifies one version. A room holds up to 32 packages, each up to 1 MiB. The publisher stages 24 KiB blocks keyed by digest in the admin-protected shared VFS under `/system/pkg-<digest>-<index>`. It reads and verifies the bytes before submitting the registry change. Competing installs compare the prior build. A failed operation may leave unreferenced blocks.

Import only `env.memory` with a minimum of one 64 KiB page. If a maximum is declared it must be one page. Use scalar code with direct calls. The linker rejects unsupported features including tables and memory growth. Export `step(i32 action, i32 x, i32 y)`. Each invocation gets a fresh instance. The runtime restores the previous bytes before calling step. Only the first `stateBytes` bytes followed by `width × height × 4` RGBA bytes survive. Together they must fit the page. Width and height are each 1–256. Pixels are row-major starting at the upper left.

| Input | Meaning |
| --- | --- |
| 0, 0, 0 | Initialize a new window |
| −1, x, y | Tap a pixel |
| 1 through 8, 0, 0 | Invoke a declared button by its one-based index |

This profile suits compact visual tools, turn-based games and simulations. The existing Qt, Piskel, NetHack, OpenSCAD and fixed-clock apps retain their own runtimes. Arbitrary native executables, GTK window forwarding and unrestricted browser scripts are outside this ABI.

## What a successful step means

1. An administrator grants a program on the dedicated `runs` topic. The signed binding associates a package digest with a `wasi-proc-v3` descriptor and display parameters. The linker adds the [WASI adapter](../scripts/desktop-apps/step-adapter.wat) to the scalar module. One page holds the app image and two more hold adapter scratch space. Grants retain up to 128 builds so that older windows can continue to run.
2. The submitter sends one attestation-enabled intent with two ordered updates. In `runs.run` the reducer checks the build, predecessor, device, client and command. It constructs stdin from three command bytes followed by the predecessor image. Initialization has only the command bytes.
3. Chronolog derives the result under the pinned descriptor. The reducer rejects abnormal exits, writes, commands and malformed output. It stores the image as a page tree. The receipt contains the intent, submitter, descriptor, SHA-256 of the base64 stdin string, usage, output byte digest, root and length.
4. In `wm.commitStep` the window manager checks the receipt against this intent and window and advances the head. It accepts only the submitter's own run at the current head (`wm:stale_run` otherwise). A rejection rolls back both updates. The ordinary GUI save route refuses these windows.

The receipt identifies the submitter. Chronolog stores signed derivation claims separately. A replica configured to trust eligible submitters may accept a wrong claim. A claims-only replica without sufficient trusted signatures waits. **Verify action** bypasses the derivation cache and signed claims and runs the pinned descriptor locally. It reports discrepancies without changing history.

## Other shared work

- The browser process scheduler uses `dispatchLatest` to coalesce observations and withdraw obsolete work. It observes process continuations independently of the visible app type. A pending HTTP request blocks autonomous resumption. An inbox wins over the timer. The OS checks incarnation, predecessor and consumed step on settlement.
- `gui-runtime` checks checkpoint integrity, application identity, semantic commands and observations. A failed replay restores the retained checkpoint.
- `simulation-runtime` validates bounded seat inputs and recordings, connects the fixed clock to an engine, and checks tick and digest before presenting replay. Live peer traffic stays on the opted-in session.

## Integrate another runtime

Use the following kit helpers with a dedicated public topic and an application reducer in the same domain.

| Helper | Responsibility |
| --- | --- |
| `derived-binding` | `grantWasiProgram` pins program bytes, limits and metadata. `auditWasiCommand` checks an independently reconstructed input, digest and usage. |
| `derived-command` | `derivedCommandSource` takes application admission and input construction code for a fixed-size pure binary result. `submitDerivedCommand` pairs computation and consumption in one log operation. Reuse the operation ID on retries. |

The Desktop example in Tendriller lives under `docs/tutorial/templates/desktop`. Follow `step-grants.mjs` for provisioning and audit, `step-program.mjs` for the application ABI and `domain.mjs` for the consumer. External effects need their own durable delivery and deduplication protocol.
