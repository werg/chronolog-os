// SPDX-License-Identifier: MIT
// Serialized into the puzzle document by the Desktop host.
export function installPuzzleTheme() {
  if (document.getElementById('desktop-puzzle-theme')) return
  const root = document.documentElement
  const style = document.createElement('style')
  style.id = 'desktop-puzzle-theme'
  style.textContent = `
    html[data-desktop-theme="dark"] {
      color-scheme: dark;
      --puzzle-shell: #0e1612;
      --puzzle-surface: #17241e;
      --puzzle-hover: #23392d;
      --puzzle-ink: #f3efe4;
      --puzzle-muted: #a5bab0;
      --puzzle-disabled: #82988b;
      --puzzle-line: #354d42;
      --puzzle-link: #99e2b9;
      background: var(--puzzle-shell);
      color: var(--puzzle-ink);
      accent-color: var(--puzzle-link);
    }
    [data-desktop-theme="dark"] body {
      background: var(--puzzle-shell);
      color: var(--puzzle-ink);
    }
    [data-desktop-theme="dark"] :is(a, .collection-header a, .game-nav a) {
      color: var(--puzzle-link);
    }
    [data-desktop-theme="dark"] :is(.collection-header, .manual section) {
      border-color: var(--puzzle-line);
    }
    [data-desktop-theme="dark"] .puzzle-list a {
      background: var(--puzzle-surface);
      border-color: var(--puzzle-line);
      color: var(--puzzle-ink);
    }
    [data-desktop-theme="dark"] .puzzle-list a:is(:hover, :focus-visible) {
      background: var(--puzzle-hover);
      border-color: #709582;
    }
    [data-desktop-theme="dark"] .puzzle-list span { color: var(--puzzle-muted); }
    [data-desktop-theme="dark"] hr { border: 0; border-top: 1px solid var(--puzzle-line); }
    [data-desktop-theme="dark"] #gamemenu li { border-color: var(--puzzle-line); }
    [data-desktop-theme="dark"] #gamemenu ul ul,
    [data-desktop-theme="dark"] #gamemenu > ul > li:not([role="separator"]) {
      background: var(--puzzle-surface);
    }
    [data-desktop-theme="dark"] #gamemenu :disabled { color: var(--puzzle-disabled); }
    [data-desktop-theme="dark"] #gamemenu li > :hover:not(:disabled),
    [data-desktop-theme="dark"] #gamemenu li > .focus-within {
      background: var(--puzzle-hover);
    }
    [data-desktop-theme="dark"] #gamemenu li > div::after { filter: invert(.87); }
    [data-desktop-theme="dark"] :is(a, button, input, select, summary, #gamemenu div):focus-visible {
      outline: 2px solid var(--puzzle-link);
      outline-offset: 2px;
    }
    [data-desktop-theme="dark"] #resizable {
      background: var(--puzzle-surface);
      border-radius: 9px;
      box-shadow: 0 0 0 1px var(--puzzle-line), 0 12px 30px #0005;
    }
    [data-desktop-theme="dark"] #statusbar {
      background: var(--puzzle-surface);
      border-color: var(--puzzle-line);
      border-radius: 0 0 9px 9px;
      color: var(--puzzle-link);
    }
    [data-desktop-theme="dark"] #resizehandle { color: var(--puzzle-muted); }
    [data-desktop-theme="dark"] #dlgform {
      background: var(--puzzle-surface);
      border: 1px solid var(--puzzle-line);
      border-radius: 9px;
      box-shadow: 0 14px 36px #0008;
      color: var(--puzzle-ink);
    }
    [data-desktop-theme="dark"] #dlgdimmer { opacity: .62; }
    [data-desktop-theme="dark"] .tip {
      background: var(--puzzle-hover);
      box-shadow: inset 0 0 0 1px var(--puzzle-line);
      color: var(--puzzle-ink);
    }
    [data-desktop-theme="dark"] .tip strong { color: var(--puzzle-link); }
    [data-desktop-theme="dark"] summary { color: var(--puzzle-link); }
    [data-desktop-theme="dark"] details pre { color: var(--puzzle-muted); }

    /* Fifteen uses grayscale tiles. Composite the palette at display time,
       leaving the engine's canvas data and every other game's colors intact. */
    [data-desktop-theme="dark"][data-monochrome-puzzle] #puzzlecanvas {
      border-radius: 9px 9px 0 0;
      filter: invert(.88) sepia(.17) hue-rotate(70deg) saturate(1.34);
    }
  `
  document.head.append(style)
  const markFifteen = () => {
    if (document.querySelector('h1')?.textContent.trim() === 'Fifteen') {
      root.setAttribute('data-monochrome-puzzle', '')
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', markFifteen, { once: true })
  else markFifteen()
}
