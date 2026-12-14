# Browser support for the Desktop

What Chronolog Desktop needs from a browser, what differs between Chrome, Firefox and Safari, and what is done about each difference. Paths starting with `templates/` and `shared/` are in Tendriller's `docs/tutorial`. This note is from the 2026-12-14 audit.

## Minimum versions

The Desktop runs Wasm guests built with the exception-handling proposal's `exnref` form (`wasm-eh-v1`, `shared/helpers/setup.mjs`). Older engines cannot compile them:

| Browser | First version that runs the guests |
| --- | --- |
| Chrome, Edge | 137 |
| Firefox | 131 |
| Safari (macOS, iOS, iPadOS) | 18.4 |

A few platform calls set a lower minimum: `AbortSignal.any` needs Safari 17.4 and Firefox 124, `Promise.withResolvers` (`shared/helpers/gui-replay.mjs`) needs Safari 17.4 and Firefox 121. Both are below the Wasm minimum.

Before it boots, the Desktop validates one tiny module per Wasm feature the image is built with (`templates/desktop/engine-support.mjs`): exnref exceptions, multi-value, reference types, bulk memory, sign extension, saturating float-to-int and mutable global exports. It also looks up `AbortSignal.any`, `Promise.withResolvers` and Web Crypto. If one is missing, a full-page card says "This demo needs a newer browser" with the versions above, and lists what is missing under **What this browser is missing**. No WebAssembly at all (Lockdown Mode on an iPhone, iPad or Mac) and a page without HTTPS get their own words. `scripts/test/desktop-engine.test.mjs` runs the exnref module in V8 with exnref turned off and expects exactly that feature to be reported.

## Determinism: nothing browser-specific is recorded

Everything a peer records or hashes must come out the same in every engine and locale. The audit looked for engine error text, locale collation and formatting (`localeCompare`, `Intl`, `toLocale*`), clocks, random numbers and float formatting on recorded paths.

- **Engine error text in a rejection code.** The materializer wrote `wasi:${err.message.toLowerCase()}`, so a recursion failure recorded `wasi:maximum call stack size exceeded` in Chrome and `wasi:too much recursion` in Firefox. Rejection codes enter the history digest, so replicas on different browsers disagreed. The OS topic (`packages/wasm-os/src/os-topic.mjs`, `runnerCode`) and Tendriller's derived steps (`shared/helpers/derived-command.mjs`) now keep only a runner code (`wasi:` and one lowercase word) and record `wasi:quantum_failed` otherwise. Tests: `tests/stable-codes.test.mjs` and Tendriller's `scripts/test/desktop-determinism.test.mjs`. The upstream fix in the materializer is tracked separately.
- **Locale collation in shared orders.** `orderProvisionalBatches` (`shared/helpers/provisional-proc.mjs`) ordered peers' provisional batches with `localeCompare`, which differs by locale and ICU version: Node's `en` order of `b, a_b, B, a-b, ä` is `ä, a_b, a-b, b, B`, code-unit order is `B, a-b, a_b, b, ä`. Package manifests (`shared/helpers/hub-tools.mjs`) and generated `Cargo.lock` files (`shared/helpers/pkg-registry.mjs`) also used it. All three now compare code units. A test scans the reducers and these files for `localeCompare`, `Intl` and `toLocale*`, and the reducers for clocks, random numbers and `.message`.
- **Safe uses.** Dates, sizes and sort orders shown only on screen (file lists, notebook "Ran by" lines, the network-access list) may use the locale. Float formatting is not recorded: numbers in recorded state are integers or come from the guest.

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

- Node: `scripts/test/desktop-touch.test.mjs` (key bar bytes, swipes, the keyboard inset), `scripts/test/desktop-determinism.test.mjs`, `scripts/test/desktop-friendly.test.mjs` and `scripts/test/desktop-egress.test.mjs` in Tendriller; `tests/friendly-errors.test.mjs` and `tests/stable-codes.test.mjs` here. Their guards are mutation sites in `scripts/desktop-mutations.mjs` and `scripts/test-mutations.mjs`.
- Browser: `DESKTOP_MOBILE=1` runs Bob on a 390 × 844 touch phone in Chromium (one window at a time, swipes, the key bar's Ctrl-C stops a program with SIGINT, 16px fields). `DESKTOP_BROWSER=firefox` or `webkit` runs any Desktop scenario in Playwright's Firefox or WebKit. Real iOS Safari and Android are not covered by automation.
