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
- Notebook cells are named "Code cell 2, run 4", "…, running" or "…, waiting to run" and marked `aria-busy` while running. Outputs are a group named "Output of cell 2", and the `[n]:` prompt is hidden from readers. Tested in Chronolog OS `tests/notebook-a11y.test.mjs`.
- `announce()` (polite) and `toast()` (polite, assertive for danger) are the only live regions new UI should add. `#status` stays a polite status.

## Motion, contrast, forced colours, sound

- `prefers-reduced-motion` turns off every animation and transition, unless Settings → Motion says Full. Settings → Motion can also reduce motion when the system does not ask. Window scrolling stops being smooth then. The close and minimise animations are skipped, not shortened.
- `prefers-contrast: more` darkens text, strengthens borders and the focus ring, and makes the glass panels solid.
- `forced-colors: active` keeps borders on windows, panels, menus and dialogs, outlines the focused window and active taskbar button with `Highlight`, and draws the title-bar icons (CSS masks over `currentColor`) in `ButtonText`. Before, those icons vanished.
- Sounds (`desktop-sounds.mjs`) are off by default and synthesised with Web Audio. When the browser keeps audio suspended, a sound is skipped, not queued. A window-open sound plays only for a window the visitor opened moments ago (`navigator.userActivation`). Tested in `scripts/test/desktop-sounds.test.mjs`.

## Known gaps

- **Full-screen terminal programs** (nano, Pi, NetHack) redraw the screen rather than append lines, so the log stays quiet for them. A reader can read the "Terminal screen" mirror, but there is no cursor-aware review. xterm.js's own `screenReaderMode` is not turned on. It could become a setting.
- **Game canvases** (Freedoom, Life board, puzzles, chess board inside its frame) are not described to screen readers beyond their window name. Chess and the puzzles need their own move announcements in their apps.
- **App frames** (Excalidraw, Notebook and other GUI apps) are sandboxed iframes. Their inner accessibility is the app's own. The Desktop only names the window. The Notebook labels above need the app bundle (`notebook.json`) rebuilt to ship.
- **Moving windows between panes** is keyboard-operable, but free placement does not exist: the window manager tiles at most two panes.
- **The Welcome window** is outside the window manager. It closes with Escape but is not in the Alt+digit order.
- **No automated axe-core run**: axe-core is not a dependency of either repository. The browser scenario checks keyboard reach and focus, not ARIA validity in general.
- **Contrast over the wallpaper**: text on the see-through taskbar and status bar sits over an image, so its contrast cannot be computed from tokens. The more-contrast mode makes those bars solid. The default mode relies on the 70–88% surface tint.
- **Other tracks' panels** (timeline, trust badges, lobbies, moderation) are covered only where they use the tokens and primitives.
