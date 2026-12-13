# Installing apps and delegating execution

A room can acquire a new Wasm application while the desktop is running. The room holds the program, window, current state, commands and saved results. A participant supplies computation when someone acts. By default the writer submits the action. With delegation, a single approved participant submits the action requested by a writer. Each replica follows its own trust policy. A replica accepting an eligible signed claim can display the committed image without executing the application.

## Try it in two browsers

Use a Desktop created from the updated Tendriller template. The updated WM reducer and UI need to be provisioned together once. Subsequent installs need no page deployment.

Desktop 2 uses the same default [learning and replay](GENERIC_INTERACTIONS.md) for ordinary browser execution and delegated browser or Node execution. Only the executing client samples new committed pairs. The report is advisory and has its own operation ID. A delegated command stays bound to the exact request and epoch. A fresh request is required if its predecessor changes.

1. As an administrator choose **Shared → Room apps → Install Wasm app**, select [mandelbrot.json](../examples/portable/mandelbrot.json) and confirm its title and SHA-256. The application is an interactive Mandelbrot set explorer. Its 734-byte package has digest `32e5a51d7c683e2319255aa6e97bc1cca0222ead5b74343f836d107eb358b169`.
2. In a second signed-in browser with write access, launch **Mandelbrot Explorer** from Room apps. This browser owns the new window. Click a detail to center and zoom or change the palette.
3. In the first browser choose **Offer this device**. In the second browser review the offer and choose **Accept provider**. The first browser now computes subsequent changes requested by either participant.
4. Choose **Verify action** on the second device. This explicitly executes the latest command locally on the retained predecessor and compares the SHA-256 of the entire result, including state and pixels, and every usage counter including Wasm operations. An unavailable predecessor or fork boundary limits verification. A mismatch leaves the shared result intact.
5. The window owner, provider or an administrator can choose **Return to local**. That retires the provider and any pending request. If the provider goes offline, the window owner can do this manually. Resume from the last committed result and repeat any abandoned action.
6. **Fork** copies a reference to the current point and starts an independent window without delegation. Uninstall with **×** in Room apps. Existing windows and forks keep their pinned version. Reinstall the same package name with new bytes to upgrade the launcher. Old versions and staged blobs are retained.

Only install applications you trust. Inspect the module and its origin before confirming. The public OS domain grants each linked WASI program up to 100 million fuel and three 64 KiB memory pages. Private domains cannot install these public descriptors. Browser resource consumption and module behavior remain the responsibility of the publisher. Shared state and pixel buffers are readable by room participants.

## Bring a Node participant

No visitor needs a companion service. For a computer already authorized to run a Tendriller page agent, choose **Copy provider target** in the window. Set the agent process environment variable `CHRONOLOG_PROVIDER` to that exact `window-id@sha256` string before starting the agent. The value identifies the job and carries no credentials. The agent checks the window and package before it offers service. The owner still approves the offer.

The agent uses its existing signed log session. It opens no HTTP port. Browser and Node participants both submit the same derived command through the page session. Neither uploads a rendered result. The offer is scoped to one window and build. A lost provider needs a new offer after release. Closing a provider gracefully attempts to release it. A browser refresh can leave a claim in place until the owner releases it.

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
2. The submitter sends one attestation-enabled intent with two ordered updates. In `runs.run` the reducer checks the build, predecessor, device, client, epoch and command. Delegated actions also require a matching pending request. It constructs stdin from three command bytes followed by the predecessor image. Initialization has only the command bytes.
3. Chronolog derives the result under the pinned descriptor. The reducer rejects abnormal exits, writes, commands and malformed output. It stores the image as a page tree. The receipt contains the intent, submitter, descriptor, SHA-256 of the base64 stdin string, usage, output byte digest, root and length.
4. In `wm.commitStep` the window manager checks the receipt against this intent and window, advances the head and clears the pending request. A rejection rolls back both updates. The ordinary GUI save route refuses these windows.

The receipt identifies the submitter. Chronolog stores signed derivation claims separately. A replica configured to trust eligible submitters may accept a wrong claim. A claims-only replica without sufficient trusted signatures waits. **Verify action** bypasses the derivation cache and signed claims and runs the pinned descriptor locally. It reports discrepancies without changing history.

See [build routes](NIX_DERIVATION_ARCHITECTURE.md) for the distinction between metered compilation and signed native publisher results.

## Other shared work

- `dispatchLatest` coalesces observations and withdraws obsolete work. The portable provider, native publisher and browser process scheduler use it. The scheduler observes process continuations independently of the visible app type. A pending HTTP request blocks autonomous resumption. An inbox wins over the timer. The OS checks incarnation, predecessor and consumed step on settlement. Browser and agent may race, so duplicate computation is possible.
- `gui-runtime` checks checkpoint integrity, application identity, semantic commands and observations. A failed replay restores the retained checkpoint.
- `simulation-runtime` validates bounded seat inputs and recordings, connects the fixed clock to an engine, and checks tick and digest before presenting replay. Live peer traffic stays on the opted-in session.
- `effect-runtime` supervises final effect delivery. A sink must provide a deduplication contract before ambiguous writes can be retried. The HTTP gateway requires both signed egress policy and operator approval. Set `DESKTOP_HTTP_ALLOWLIST` only for explicitly selected origins. A provider assignment alone authorizes no network effects.

## Integrate another runtime

Use the following kit helpers with a dedicated public topic and an application reducer in the same domain.

| Helper | Responsibility |
| --- | --- |
| `execution-provider` | `executionPolicySource` checks offers, acceptance, cancellation and ownership in the reducer. `executionDriver({mine, dispatch, onError})` coalesces observations. Feed it `update(snapshot, head, ready)` and call `close()` on teardown. Dispatch receives the observed snapshot, pending request and abort signal. Check eligibility again in the reducer because a submitted intent can outlive cancellation. |
| `derived-binding` | `grantWasiProgram` pins program bytes, limits and metadata. `auditWasiCommand` checks an independently reconstructed input, digest and usage. |
| `derived-command` | `derivedCommandSource` takes application admission and input construction code for a fixed-size pure binary result. `submitDerivedCommand` pairs computation and consumption in one log operation. Reuse the operation ID on retries. |

The Desktop example in Tendriller lives under `docs/tutorial/templates/desktop`. Follow `step-grants.mjs` for provisioning and audit, `step-program.mjs` for the application ABI and `domain.mjs` for the consumer. The browser and optional Node agent use the same path. Scheduling allows one pending request per window. Recovery after a lost provider is manual. External effects need their own durable delivery and deduplication protocol.
