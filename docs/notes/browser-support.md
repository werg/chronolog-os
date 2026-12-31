# Browser support for the Desktop

What Chronolog Desktop needs from a browser, what differs between Chrome, Firefox and Safari, and what is done about each difference. Paths starting with `templates/` and `shared/` are in Tendriller's `docs/tutorial`. Originally from the 2026-12-14 audit, updated 2026-12-31 for Electron / embedded Chromium `exnref` compatibility.

## Minimum versions

Older Desktop builds compiled raw `exnref` Wasm guests directly in the browser, which set the minimum versions below. Since `@chronolog/materializer` added `lowerWasmExceptions`, Chronolog lowers `try_table` / `throw` / `throw_ref` / `exnref` out of every guest binary into plain MVP Wasm before execution:

| Browser / runtime | Native `exnref` support | Notes |
| --- | --- | --- |
| Chrome, Edge | 137+ | Full native `exnref` |
| Firefox | 131+ | Full native `exnref` |
| Safari (macOS, iOS, iPadOS) | 18.4+ | Full native `exnref` |
| Electron | 37+ (Chromium 137+) | Older Electron (e.g. Electron 33 / Chromium 130) can also pass `app.commandLine.appendSwitch('js-flags', '--experimental-wasm-exnref')` before `app.whenReady()` |

A few platform calls set a lower floor: `AbortSignal.any` needs Safari 17.4 and Firefox 124, `Promise.withResolvers` (`shared/helpers/gui-replay.mjs`) needs Safari 17.4 and Firefox 121. Both are below the native `exnref` versions.

### Pre-render feature check

In Tendriller's Desktop template (`templates/desktop/engine-support.mjs`), run the engine-support check **before** mounting or rendering desktop chrome so an unsupported browser never flashes the full desktop for 1–2 seconds before showing the compatibility screen.

The check validates tiny probes for the Wasm features the image and runtime use (multi-value, reference types, bulk memory, sign extension, saturating float-to-int, mutable global exports, and optionally `exnref`) plus `AbortSignal.any`, `Promise.withResolvers` and Web Crypto. No WebAssembly at all (Lockdown Mode on an iPhone, iPad or Mac) and a page without HTTPS get their own cards. `scripts/test/desktop-engine.test.mjs` verifies the `exnref` probe under V8 with `--no-experimental-wasm-exnref`.

### Electron and embedded Chromium guidance

Embedded Chromium shells (such as Electron 33 / Chromium 130) often lag desktop Chrome's Chromium version:

- **Native support:** Upgrade to **Electron 37+** (Chromium 137+).
- **Workaround on older Electron (e.g. Electron 33 / Chromium 130):** Enable V8's `exnref` flag before `app.whenReady()`:
  ```js
  app.commandLine.appendSwitch('js-flags', '--experimental-wasm-exnref')
  ```
- **Running without native `exnref` (degraded / lowered mode):** Because `@chronolog/materializer`'s `lowerWasmExceptions` lowers `exnref` to plain Wasm for every guest build (`wasiProcV3Build`, `compileWasmContinuation`, and `loweredProgram`), browsers and Electron versions without native `exnref` can continue without blocking the Desktop, provided the other baseline Wasm + JS features are present.

### Which binaries contain `exnref` vs. run without it

Audited directly under Node 24 with `--no-experimental-wasm-exnref`:

- **Zero `exnref` (validate and run natively even without lowering):**
  - Shell & coreutils: `chronolog-shell.wasm`
  - All 13 starter tools (`packages/wasm-os-tools/artifacts/*`): `js` / `node` (QuickJS-NG), `rg`, `fd`, `tendril-build` / `oxc`, `tree-sitter`, `wasm-tools`, `wcc`, `chronolog-tools`, `pkg-build`, `rustc`, `zk`, and their `.continuation.wasm` jobs
  - All 3 interactive apps (`packages/wasm-os-apps/artifacts/*`): `pi`, `freedoom`, `life`
  - CPython interpreter (`python3.wasm`, `_sqlite3.so`), all 183 `python-builds`, and all 182 `python-job-builds`
  - All 18 prebuilt continuation jobs (`packages/nix-autoport/jobs/*.continuation.wasm`, including `sh`, `cpython-python3`, `node`, `bun`, `less`, `ed`, `gawk`, `bc`, `dc`, `perl`, `nano`, `sqlite3`, `bison`, `mpg123`, `zip`, `unzip`) and all 12 prebuilt `tool-builds`
  - All 14 `@chronolog/*` internal `.wasm` modules (`engine.wasm`, `quickjs.wasm`, `sqlite-cas.wasm`, `mldsa65.wasm`, `wasm-passes.wasm`, `wasm-native-checker-metered.wasm`, etc.)
  - Most preinstalled nixpkgs utilities (`bison`, `brotli`, `bzip2`, `clang` / `cc.wasm` / `llvm.wasm`, `cmark`, `cmp`, `diff3`, `sdiff`, `dos2unix`, `figlet`, `flac`, `getopt`, `gifsicle`, `grep`, `gzip`, `jq`, `m4`, `make`, `nano`, `patch`, `pkgconf`, `scdoc`, `sed`, `sqlite3`, `tree`, `unzip`, `which`, `xxd`, `xz`, `zip`, `zstd`, etc.)
- **24 raw upstream nixpkgs binaries that contain `exnref` before lowering (all 24 lower cleanly to valid non-`exnref` Wasm via `loweredProgram` / `lowerWasmExceptions`):**
  - `bc`, `dc`, `bun.wasm`, `diff`, `duk` (duktape), `ed`, `flex`, `gawk`, `less`, `lua` / `luac` (5.1, 5.2, 5.3, 5.4), `mawk`, `node.wasm`, `optipng`, `perl`, `pngcrush`, `re2c`, `mrustc.wasm`
- **Runtime behavior in `@chronolog/wasm-os`:**
  - `wasmImportNames` (`packages/wasm-os/src/wasm-admit.ts`) and `isTerminalProgram` (`packages/wasm-os/src/program-forms.ts`) do not fail when inspecting raw `exnref` binaries on engines without native `exnref` (`wasmImportNames` falls back to `loweredProgram(raw)` on an `exnref` `CompileError`, and `isTerminalProgram` scans Wasm section 2 directly without compiling function bodies).
  - If any direct compilation path (`validateWasiAbi`, or a fallback failure on an un-lowerable `exnref` module) encounters a missing-`exnref` `WebAssembly.CompileError`, it surfaces structured error code `WASM_EXNREF_UNSUPPORTED` (handled by `explainFailure` in `packages/wasm-os/src/friendly-errors.ts`) with actionable guidance naming supported browser versions and the Electron `--experimental-wasm-exnref` switch rather than an opaque `CompileError`.

## Determinism: nothing browser-specific is recorded

Everything a peer records or hashes must come out the same in every engine and locale. The audit looked for engine error text, locale collation and formatting (`localeCompare`, `Intl`, `toLocale*`), clocks, random numbers and float formatting on recorded paths.

- **Engine error text in a rejection code.** The materializer wrote `wasi:${err.message.toLowerCase()}`, so a recursion failure recorded `wasi:maximum call stack size exceeded` in Chrome and `wasi:too much recursion` in Firefox. Rejection codes enter the history digest, so replicas on different browsers disagreed. The OS topic (`packages/wasm-os/src/os-topic.ts`, `runnerCode`) and Tendriller's derived steps (`shared/helpers/derived-command.mjs`) now keep only a runner code (`wasi:` and one lowercase word) and record `wasi:quantum_failed` otherwise. Tests: `tests/stable-codes.test.ts` and Tendriller's `scripts/test/desktop-determinism.test.mjs`. The upstream fix in the materializer is tracked separately.
- **Locale collation in shared orders.** `orderProvisionalBatches` (`shared/helpers/provisional-proc.mjs`) ordered peers' provisional batches with `localeCompare`, which differs by locale and ICU version: Node's `en` order of `b, a_b, B, a-b, ä` is `ä, a_b, a-b, b, B`, code-unit order is `B, a-b, a_b, b, ä`. Package manifests (`shared/helpers/hub-tools.mjs`) and generated `Cargo.lock` files (`shared/helpers/pkg-registry.mjs`) also used it. All three now compare code units. A test scans the reducers and these files for `localeCompare`, `Intl` and `toLocale*`, and the reducers for clocks, random numbers and `.message`.
- **Safe uses.** Dates, sizes and sort orders shown only on screen (file lists, notebook "Ran" lines, the network-access list) may use the locale. Float formatting is not recorded: numbers in recorded state are integers or come from the guest.

## Phones and touch

| Problem | Browsers | What the Desktop does |
| --- | --- | --- |
| Focusing a field under 16px zooms the page | iOS Safari | Fields and the terminal's hidden text area are 16px on touch screens |
| The on-screen keyboard covers the terminal | iOS Safari (Android resizes the page) | `visualViewport` gives the covered height; the Desktop moves up by it (`touch-wm.mjs`, `--os-keyboard`), and `interactive-widget=resizes-content` lets Chrome on Android resize instead |
| No Ctrl, Esc, Tab or arrows on a phone keyboard | All touch | The terminal key bar (`key-bar.mjs`) |
| The notch and the home indicator cover controls (`viewport-fit=cover`) | iOS Safari, Android with cutouts | `env(safe-area-inset-*)` padding on the chassis, top bar and taskbar |
| Double-tap zoom delays taps | iOS Safari | `touch-action: manipulation` |
| Long-press selects the window chrome | iOS Safari | `-webkit-user-select: none` on title bars and the taskbar |
| HTML drag and drop does not start from touch | iOS Safari, Chrome on Android | Title bars take pointer events: a drag swaps panes, a sideways swipe on a narrow screen shows the next window |
| The pane divider scrolls the page instead | All touch | `touch-action: none` on the divider |
| No full screen for a page (only for videos) | iPhone Safari (iPad has it) | The full-screen button says so and points to Share → Add to Home Screen (`templates/desktop/dock.mjs`); the page declares itself a Home Screen web app (`apple-mobile-web-app-capable`), which opens without Safari's bars |

The Desktop needs HTTPS on a phone, as everywhere outside `localhost`: Web Crypto, which signs every change, needs a secure context. It needs no cross-origin isolation (COOP/COEP).

## Other differences

- **Paste in the terminal.** The terminal takes the browser's paste event (Ctrl+Shift+V, Cmd+V, the context menu, a phone's Paste) and reads its text (`shared/helpers/xterm-terminal.mjs`). It no longer calls `navigator.clipboard.readText()`, for which Firefox and Safari ask each time.
- **Alt+digit on a Mac.** Option+1 types `¡`, so shortcuts read `event.code` (the physical key) in `desktop-keys.mjs`, and Alt+1 … Alt+9 work on any layout.
- **`OffscreenCanvas`.** Present in Safari 16.4 and later; `canvas-view.mjs` falls back to a canvas in the page.
- **`DecompressionStream`.** In every supported version; `shared/helpers/gui-runtime.mjs` calls it without a check, which is fine at the minimums above.
- **`backdrop-filter`.** Unprefixed in Safari 18 and later, so in every supported browser.
- **WebRTC messages.** Firefox and Safari accept data channel messages up to 256 KiB, Chrome larger ones. The Desktop opens no app streams of its own. Chronolog's app streams accept messages up to 1 MiB, so an app that sends more than 256 KiB at once over a direct link to Firefox or Safari fails; known gap, in Chronolog's peer session.

## How it is checked

- Node: `scripts/test/desktop-touch.test.mjs` (key bar bytes, swipes, the keyboard inset), `scripts/test/desktop-determinism.test.mjs`, `scripts/test/desktop-friendly.test.mjs` and `scripts/test/desktop-egress.test.mjs` in Tendriller; `tests/friendly-errors.test.mjs` and `tests/stable-codes.test.ts` here.
- Browser: `DESKTOP_MOBILE=1` runs Bob on a 390 × 844 touch phone in Chromium (one window at a time, swipes, the key bar's Ctrl-C stops a program with SIGINT, 16px fields). `DESKTOP_BROWSER=firefox` or `webkit` runs any Desktop scenario in Playwright's Firefox or WebKit. Real iOS Safari and Android are not covered by automation.
