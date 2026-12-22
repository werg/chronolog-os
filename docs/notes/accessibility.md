# Desktop accessibility: what is covered and what is missing

Track UX8b, 2026-12-14. Code: Tendriller `demo-flagship`, `docs/tutorial/templates/desktop/` (paths below are relative to it unless named), and Chronolog OS `scripts/desktop-apps/notebook-*.mjs`. User-facing behaviour is in [DESKTOP_APPS.md](../DESKTOP_APPS.md#keyboard-screen-readers-and-appearance).

## Design system

`desktop-design.mjs` holds the Desktop's tokens as data and generates the `--os-*` custom properties for light, dark and `prefers-contrast: more`. `index.html` carries the generated CSS between the `os-design` markers, so the first paint is themed. The older names (`--deck-*`, `--mint`, `--accent`, …) and the kit's `--ds-*` are aliases of the tokens, so every panel follows one palette. The same file has five primitives: `button`, `badge`, `panel`, `openDialog` and `toast`, plus `announce`.

| Check | Where | Result |
| --- | --- | --- |
| Text contrast ≥ 4.5:1 | `scripts/test/desktop-design.test.mjs` (Tendriller) | 41 text/background pairs per palette: ink, muted and faint text on every surface, each tone on surfaces and its tint, text on accent buttons and toasts. Light, dark and both more-contrast palettes. |
| Focus ring ≥ 3:1 | same | Focus colour on surfaces and the wallpaper colour; under more contrast, borders too. |
| Nearest rejected | same | A faint text a quarter shade lighter, or a tint mixed too strong, fails the check. |
| Page carries the tokens | same | `index.html` must hold exactly `tokenCss()`, and the aliased names must not keep old literals. Regenerate with `DESKTOP_DESIGN_WRITE=1`. |

## Keyboard

`desktop-keys.mjs` is one shortcut registry for the page. It matches `event.code`, so the keys work on any layout, and it maps Option on a Mac correctly. The old Alt+digit switcher read `event.key`, which is `¡` for Option+1, so it did nothing on a Mac. The registry refuses a key that already has an owner in the same scope, browser keys (Ctrl/⌘+W, T, N, Q, L, R, Ctrl+Tab, devtools) and global keys without Ctrl, Alt or ⌘. A window's own keys (`within: element`) win while focus is inside it. `desktop-a11y.mjs` wires the window manager keys, the help overlay, a keyboard split divider (ARIA separator with value), arrow keys along the taskbar and skip links. The palette is a modal: Tab stays inside it and the desktop behind is `inert`.

Tests: `scripts/test/desktop-keys.test.mjs` covers parsing, Mac labels, Alt+digit by code, conflicts, refused keys, window scope and the Desktop map. The browser scenario `DESKTOP_A11Y=1` runs `scripts/test/browser/desktop-a11y-scenario.mjs` through `desktop-wm-e2e.test.mjs`. With no mouse and reduced motion, it goes through skip links, the Apps menu, opening a Terminal, typing a command, the spoken log, help, leaving the terminal, the palette, a second window, pane resize and move, minimise, close and the theme. It asserts focus after every step.

## Screen readers

- Windows are `<section>` regions labelled "Title · Private/Shared window" and focusable with `tabindex=-1`. Taskbar buttons have names (also when the label is hidden on phones), `aria-current` and "minimized".
- Terminal (`shared/helpers/xterm-terminal.mjs`): the full-screen mirror is no longer `aria-live`. Rewriting it made readers re-read the screen or say nothing. New output goes to a polite `role=log` through `shared/helpers/terminal-announcer.mjs`: batched every 300 ms, colour codes stripped, more than 12 lines read as 10 and a count, last 30 entries kept. Tested in `scripts/test/terminal-announcer.test.mjs`.
- Full-screen terminal programs (the alternate screen: nano, Pi, NetHack) are read through `createScreenAnnouncer` in `terminal-announcer.mjs`. On a new screen it reads the title row, the cursor row and the first footer row. After that it reads only the changed title, the topmost changed footer row that has text (nano's message line), and the cursor row when the cursor moves. Rows that are only spaces or box drawing are silent, and the shortcut rows are not read again. Tested with nano screens in `scripts/test/terminal-announcer.test.mjs`.
- Game canvases: `game-descriptions.mjs` gives the Life and Freedoom canvas an `aria-describedby` description built from the seat's heads-up values, the lobby and (for Life) the cell under the pointer. It is refreshed every 2 s, only while the canvas is on screen. Discrete events are announced once, politely: paused or running, empty board, health low (crossing 25), down, out of ammo. Joins and leaves stay with the lobby feed. Tested in `scripts/test/game-descriptions.test.mjs`.
- Chess (`scripts/desktop-apps/chess-text.mjs`): the board image is hidden from readers. A hidden paragraph lists every piece by square, a status line says each move once in words, and a **Your move** field takes SAN or coordinates (case-aware, so "bc4" is the pawn). Tested in Chronolog OS `tests/chess-text.test.mjs`. Its text keeps 4.5:1 on its surfaces in both themes (`--on-accent` on the accent, and lighter notice, ok and bad colours in the dark theme), computed in `tests/desktop-chess.test.mjs`.
- Puzzle menu bar: upstream's `<li role="separator">` made each menu fail axe's `list` rule. The packing step (`puzzle-menu.mjs`, used by `puzzle-pack.mjs` and `embed.mjs`, no Emscripten rebuild) makes it a class-named gap hidden from readers; the menu CSS, the number-key shortcuts and the dark theme follow the class. The Type submenu keeps upstream's `role=menu` over `li` items, which axe has not checked while open. Tested in Chronolog OS `tests/puzzle-menu.test.mjs`.
- Puzzles: the bridge offers `chronologDesktop.announce(text)`, a polite region in the app document. A burst of calls is said once, as its last words, 600 ms after it settles. The puzzle frontend calls it after each committed change with `puzzleTrace().spoken(status)`, which gives the move or menu action ("Rotate or lock a tile", "Undo the last move", "Slide 3 left"), except a bare key press, and the status bar when its words change ("COMPLETED!", a count). The status already on screen after opening or restoring is not read as news. Tested in `tests/desktop-bridge-labels.test.mjs`.
- App frames: the bridge (`scripts/desktop-apps/bridge.mjs`) gives every app document a `lang`, the app's name as a title if it has none, and `role=main` on its one top-level container when there is no main landmark. It sends the title to the Desktop, which names the frame with `frameTitle` ("Puzzles: Net") and follows retitling. Tested in `tests/desktop-bridge-labels.test.mjs` (the serialized bridge run in a `vm`) and `scripts/test/app-frame-title.test.mjs`.
- Notebook cells are named "Code cell 2, run 4", "…, running" or "…, waiting to run" and marked `aria-busy` while running. Outputs are a group named "Output of cell 2", and the `[n]:` prompt is hidden from readers. Each editor is a text box named "Cell 3 code" ("Cell 3 text" for a text cell) and takes focus itself, so a long line's sideways scroll is reachable from the keyboard; a rich output that overflows (a wide table) takes focus and a name only while it overflows. Code colours are `--syn-*` variables with a light and a dark value, each 4.5:1 on both editor backgrounds (`notebook-theme.mjs`; CodeMirror's default style is dark-on-dark in the dark theme), and each cell action is at least 24px square. Tested in Chronolog OS `tests/notebook-a11y.test.mjs`.
- The status bar's session chip is named with the words it shows, first ("Shared VM · 3 people here", "Private VM · Share · saved in this browser"): WCAG 2.5.3, which axe checks by counting every visible word, decorative ones too. The avatars' initials are drawn by CSS, so they are not words. `sessionChipName` in `desktop-a11y.mjs`; tested in Tendriller `scripts/test/desktop-keys.test.mjs`.
- `announce()` (polite) and `toast()` (polite, assertive for danger) are the only live regions new UI should add. `#status` stays a polite status.

## Motion, contrast, forced colours, sound

- `prefers-reduced-motion` turns off every animation and transition, unless Settings → Motion says Full. Settings → Motion can also reduce motion when the system does not ask. Window scrolling stops being smooth then. The close and minimise animations are skipped, not shortened.
- `prefers-contrast: more` darkens text, strengthens borders and the focus ring, and makes the glass panels solid.
- `forced-colors: active` keeps borders on windows, panels, menus and dialogs, outlines the focused window and active taskbar button with `Highlight`, and draws the title-bar icons (CSS masks over `currentColor`) in `ButtonText`. Before, those icons vanished.
- Sounds (`desktop-sounds.mjs`) are off by default and synthesised with Web Audio. When the browser keeps audio suspended, a sound is skipped, not queued. A window-open sound plays only for a window the visitor opened moments ago (`navigator.userActivation`). Tested in `scripts/test/desktop-sounds.test.mjs`.

## Automated checks: axe-core, 200% zoom, forced colours

`DESKTOP_A11Y=1` runs `scripts/test/browser/desktop-a11y-audit.mjs` after the keyboard scenario. It uses axe-core 4.14.1, a pinned dev dependency of Tendriller with the WCAG 2.x A/AA and best-practice rules. axe runs over the Desktop with a Terminal and Life open, inside the Chess, Notebook and Fifteen frames, and over the chrome in the light and dark themes. The scenario then checks the chrome at 200% zoom (half the CSS viewport) and in forced colours. No visible control may be off screen, covered at its centre or cut off without an ellipsis. Screenshots go to `test-results/desktop-a11y`. Serious and critical findings fail the run.

Accepted exceptions are listed in `AXE_EXCEPTIONS` in the scenario, and each must be listed here with its reason:

- None.

What the 200% zoom pass changed:
- The command palette fits a short viewport, and its list scrolls.
- In a window narrower than 380px, the title bar keeps its title and Close. Share and Fork show only their icons, other buttons shorten, and the Private/Shared badge and viewer count step aside.

What the forced-colours pass changed: pressed, checked, selected and current states, which were drawn only with a fill, now get a `Highlight` outline.

## Known gaps

- **Full-screen terminal review**: only the message/status line and cursor line are read. Reading another part of a full-screen program means the reader's own review of the "Terminal screen" mirror. xterm.js's `screenReaderMode` is not turned on.
- **Freedoom's view** is only summarised: health, armor, ammo and who plays, not what is on screen. Life is playable from the keyboard: the arrows move a drawing cursor, Space or Enter flips the cell, and the description reads the cell and whether it is alive.
- **Inside app frames**: the bridge adds only a language, a title and a main landmark. The rest of an app's accessibility is its own: Excalidraw's canvas, and the puzzles' canvases. The Notebook, Chess and puzzle changes ship when their bundles (`notebook.json`, `chess.json`, the puzzles) are rebuilt.
- **Moving windows between panes** is keyboard-operable, but free placement does not exist: the window manager tiles at most two panes.
- **The Welcome guide** is outside the window manager and not in the Alt+digit order. Alt+Shift+G opens it with focus inside. However it closes, focus that would fall to the page goes back to where it was, or to its taskbar button (`toggleWelcome`/`welcomeClosed` in `desktop-a11y.mjs`, tested in `scripts/test/desktop-keys.test.mjs`).
- **Keyboard cursors inside puzzles** are the upstream games' own. A puzzle says what a move did, but not where its cursor is.
- **Contrast over the wallpaper** is now computed, not assumed. The see-through bars and panels tint the wallpaper with the surface at 88% (`--glass` was 70%). Every text colour (ink, muted, faint, accent) reaches at least 4.52:1 over the darkest and the lightest possible wallpaper pixel, in both themes (`scripts/test/desktop-design.test.mjs`). At 70%, muted text fell to 2.97:1 over a white patch in the dark theme. The desktop icon labels (74%, ink only) stay above 5.6:1. The more-contrast mode still makes the bars solid.
- **Other tracks' panels** (timeline, trust badges, lobbies, moderation) are covered only where they use the tokens and primitives.
