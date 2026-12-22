// SPDX-License-Identifier: MIT
// The upstream puzzle pages' menu bar is a <ul> of buttons and submenus with one gap in it,
// `<li role="separator"></li>`. A list may hold only list items, so axe's `list` rule (and a
// screen reader's item count) rejects the whole menu for that one element. The gap is decoration:
// it keeps its place and width, loses the role, and is hidden from assistive technology.
//
// Everything upstream that found the gap by its role finds it by its class now: the menu's own
// CSS, the keyboard handler's number shortcuts (1-9 and 0 count the items that are not the gap, so
// 3 is still New) and the Desktop's dark theme (puzzle-theme.mjs). The menu's other behaviour is
// untouched: arrow keys already skip an item with nothing to focus, and the gap has no children.
//
// This runs where the pages are packed (puzzle-pack.mjs, embed.mjs), not where they are compiled:
// puzzles.mjs and puzzle-frontend.mjs are unchanged, so no Emscripten rebuild is needed, and the
// engine's build id (a hash of the Wasm and its glue) still names the same engine.

/** The gap as upstream writes it, and the CSS and script text that name it by its role. */
const upstream = {
  markup: '<li role="separator"></li>',
  style: '#gamemenu li[role=separator] {',
  // The page's menu handler lists a menu's items for the number keys. Upstream leaves the
  // selector's parenthesis open, which the browser closes at the end of the string.
  shortcuts: ":scope > li:not([role='separator']",
}

/** What the packed page carries instead. `separator` is the class every consumer matches. */
export const separator = Object.freeze({
  className: 'separator',
  markup: '<li class="separator" aria-hidden="true"></li>',
  style: '#gamemenu li.separator {',
  shortcuts: ':scope > li:not(.separator)',
})

/**
 * `text` with `marker` replaced once; anything but exactly one occurrence means upstream's page
 * changed and the fix must be looked at again.
 * @param {string} text
 * @param {string} marker
 * @param {string} replacement
 * @param {string} id the puzzle, for the message
 */
function replaceOnce(text, marker, replacement, id) {
  const first = text.indexOf(marker)
  if (first < 0 || text.indexOf(marker, first + marker.length) >= 0) {
    throw new Error(`Unexpected ${id} puzzle menu marker ${marker}`)
  }
  return text.slice(0, first) + replacement + text.slice(first + marker.length)
}

/** The same for the script's bytes: only the marker's bytes change. */
function replaceBytesOnce(bytes, marker, replacement, id) {
  const find = Buffer.from(marker)
  const first = bytes.indexOf(find)
  if (first < 0 || bytes.indexOf(find, first + find.length) >= 0) {
    throw new Error(`Unexpected ${id} puzzle menu marker ${marker}`)
  }
  return Buffer.concat([bytes.subarray(0, first), Buffer.from(replacement), bytes.subarray(first + find.length)])
}

/**
 * The puzzle page with its menu a valid list, and the script that goes with it.
 * @param {string} html the upstream page (play/<id>.html)
 * @param {Buffer} script the engine's script (play/<id>.js)
 * @param {string} id the puzzle
 * @returns {{ html: string, script: Buffer }}
 */
export function fixPuzzleMenu(html, script, id) {
  return {
    html: replaceOnce(replaceOnce(html, upstream.markup, separator.markup, id), upstream.style, separator.style, id),
    script: replaceBytesOnce(script, upstream.shortcuts, separator.shortcuts, id),
  }
}
