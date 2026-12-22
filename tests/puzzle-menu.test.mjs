// SPDX-License-Identifier: MIT
// The upstream puzzle pages' menu bar is a <ul> with one gap in it, `<li role="separator"></li>`, which
// axe's `list` rule refuses (DESKTOP_A11Y: "Fifteen: list (serious) at #gamemenu > ul"). The packing
// step (puzzle-pack.mjs for the forty, embed.mjs for the Fifteen demo) makes it a hidden, class-named
// gap, and the CSS, the number-key shortcuts and the dark theme that named it by its role follow.
// The pages and scripts here are excerpts of the upstream build, in the shape the packers read.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { embed } from '../scripts/desktop-apps/embed.mjs'
import { fixPuzzleMenu } from '../scripts/desktop-apps/puzzle-menu.mjs'
import { bundlePuzzles } from '../scripts/desktop-apps/puzzle-pack.mjs'
import { installPuzzleTheme } from '../scripts/desktop-apps/puzzle-theme.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

// The menu as jspage.pl writes it (puzzles 20261129.8291b01)
const menu = `<form id="gamemenu"><ul>
  <li><div tabindex="0">Game<ul>
    <li><button type="button" id="specific">Enter game ID...</button></li>
    <li><button type="button" id="random">Enter random seed...</button></li>
    <li><button type="button" id="save">Download save file...</button></li>
    <li><button type="button" id="load">Upload save file...</button></li>
    <li><button type="button" id="prefs">Preferences...</button></li>
  </ul></div></li>
  <li><div tabindex="0">Type<ul role="menu" id="gametype"></ul></div></li>
  <li role="separator"></li>
  <li><button type="button" id="new">
    New<span class="verbiage"> game</span>
  </button></li>
  <li><button type="button" id="restart">
    Restart<span class="verbiage"> game</span>
  </button></li>
  <li><button type="button" id="undo">
    Undo<span class="verbiage"> move</span>
  </button></li>
  <li><button type="button" id="redo">
    Redo<span class="verbiage"> move</span>
  </button></li>
  <li><button type="button" id="solve">
    Solve<span class="verbiage"> game</span>
  </button></li>
</ul></form>`

// The page's menu handler as compiled from emccpre.js: the number keys pick from `:scope > li:not(...)`
const handler = String.raw`function isuseful(item){return item.querySelector(":scope > :not(:disabled)")}function nextmenuitem(item){do{item=item.nextElementSibling}while(item!==null&&!isuseful(item));return item}function prevmenuitem(item){do{item=item.previousElementSibling}while(item!==null&&!isuseful(item));return item}function firstmenuitem(menu){var item=menu&&menu.firstElementChild;while(item!==null&&!isuseful(item))item=item.nextElementSibling;return item}function lastmenuitem(menu){var item=menu&&menu.lastElementChild;while(item!==null&&!isuseful(item))item=item.previousElementSibling;return item}function menukey(event){var target=event.target;var key=event.key;var thisitem=target.closest("li");var thismenu=thisitem.closest("ul");var targetitem=null;var parentitem;var parentitem_up=null;var parentitem_sideways=null;function ishorizontal(menu){var cs=window.getComputedStyle(menu);return cs.display=="flex"&&cs.flexDirection=="row"}if(dlg_dimmer!==null)return;if(["1","2","3","4","5","6","7","8","9","0"].includes(key)){var shortcutitem=thismenu.querySelectorAll(":scope > li:not([role='separator']")[(Number(key)+9)%10];if(shortcutitem){target=shortcutitem.firstElementChild;target.focus();thisitem=target.closest("li");key="Enter"}}if(!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Enter","Escape","Backspace","SoftRight","F10"].includes(key))return;if(ishorizontal(thismenu)){if(key=="ArrowLeft")targetitem=prevmenuitem(thisitem)||lastmenuitem(thismenu);else if(key=="ArrowRight")targetitem=nextmenuitem(thisitem)||firstmenuitem(thismenu);else if(key=="ArrowUp")targetitem=lastmenuitem(thisitem.querySelector("ul"));else if(key=="ArrowDown"||key=="Enter")targetitem=firstmenuitem(thisitem.querySelector("ul"))}else{parentitem=thismenu.closest("li");if(parentitem){if(ishorizontal(parentitem.closest("ul")))parentitem_up=parentitem;else parentitem_sideways=parentitem}if(key=="ArrowUp")targetitem=prevmenuitem(thisitem)||parentitem_up||lastmenuitem(thismenu);else if(key=="ArrowDown")targetitem=nextmenuitem(thisitem)||parentitem_up||firstmenuitem(thismenu);else if(key=="ArrowRight")targetitem=thisitem.querySelector("li")||parentitem_up&&nextmenuitem(parentitem_up);else if(key=="Enter")targetitem=thisitem.querySelector("li");else if(key=="ArrowLeft")targetitem=parentitem_sideways||parentitem_up&&prevmenuitem(parentitem_up);else if(key=="Backspace")targetitem=parentitem}if(targetitem)targetitem.firstElementChild.focus();else if(key=="Enter")target.click();else if(key=="Escape"||key=="SoftRight"||key=="F10"||key=="Backspace")onscreen_canvas.focus();event.preventDefault();event.stopPropagation()}menuform.addEventListener("keydown",menukey);`

const page = (slug, title) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
#gamemenu li {
    border: 1px solid rgb(180,180,180);
}

#gamemenu li[role=separator] {
    width: 1.5em;
    border: 0;
}
</style>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="../puzzles.css">
</head>
<body>
<nav class="game-nav" aria-label="Collection"><a href="../index.html">← All puzzles</a></nav>
<h1 align=center>${title}</h1>
<hr>
<main id="puzzle" style="display: none">
${menu}
  <div id="resizable"><canvas id="puzzlecanvas" tabindex="0"></canvas><div id="statusbar"></div></div>
</main>
<p align="center">
<a href="../manual.html#${slug}">Full instructions</a>
</p>
<script src="${slug}.js"></script>
</body>
</html>
`
const engine = () => Buffer.from(`"use strict";var Module={};Module['arguments']=[decodeURIComponent(location.hash)];` +
  `var chronologDesktop='chronolog-puzzle-v1:';${handler}`)

// --- A small reader for the menu's markup: tags, attributes and the text each element holds ---
const VOID = new Set(['br', 'hr', 'img', 'input', 'link', 'meta'])
/** @typedef {{ tag: string, attrs: Record<string, string>, text: string, children: Node[] }} Node */
/** @returns {Node} */
function parse(/** @type {string} */ markup) {
  /** @type {Node} */
  const root = { tag: '#root', attrs: {}, text: '', children: [] }
  const stack = [root]
  for (const part of markup.split(/(<[^>]+>)/)) {
    const tag = /^<(\/?)([a-z][a-z0-9]*)((?:\s[^>]*?)?)(\/?)>$/i.exec(part)
    if (!tag) { present(stack.at(-1)).text += part.trim(); continue }
    const [, closing, name, attrs, selfClosing] = tag
    const lower = name.toLowerCase()
    if (closing) {
      while (stack.length > 1 && present(stack.pop()).tag !== lower);
      continue
    }
    /** @type {Node} */
    const node = { tag: lower, text: '', children: [], attrs: Object.fromEntries([...attrs.matchAll(/([a-z][a-z0-9-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gi)]
      .map(([, key, quoted, single, bare]) => [key.toLowerCase(), quoted ?? single ?? bare ?? ''])) }
    present(stack.at(-1)).children.push(node)
    if (!VOID.has(lower) && !selfClosing) stack.push(node)
  }
  return root
}
const gamemenu = (/** @type {string} */ html) => parse(/<form id="gamemenu">[\s\S]*?<\/form>/.exec(html)?.[0] ?? '').children[0].children[0]

/**
 * What axe's `list` rule (4.14: invalid-children-evaluate) objects to in every <ul> that has no role of
 * its own: a child that is not an <li>, or an <li> with a role other than listitem, unless it is hidden
 * from assistive technology.
 */
function listProblems(/** @type {Node} */ node, parent = '#root') {
  const here = `${node.tag}${node.attrs.id ? '#' + node.attrs.id : ''}`
  const problems = []
  if (node.tag === 'ul' && node.attrs.role === undefined) {
    for (const child of node.children.filter(child => child.attrs['aria-hidden'] !== 'true')) {
      if (child.tag !== 'li') problems.push(`${here} > ${child.tag}`)
      else if (child.attrs.role !== undefined && child.attrs.role !== 'listitem') problems.push(`${here} > li[role=${child.attrs.role}]`)
    }
  }
  return [...problems, ...node.children.flatMap(child => listProblems(child, here))]
}

/** Whether a simple selector, `.class` or `[attribute=value]`, matches an element's attributes. */
function matches(/** @type {string} */ selector, /** @type {Record<string, string>} */ attrs) {
  const attribute = /^\[([a-z-]+)=["']?([^"'\]]*)["']?\]$/.exec(selector)
  if (attribute) return attrs[attribute[1]] === attribute[2]
  const className = /^\.([a-z-]+)$/.exec(selector)
  if (className) return (attrs.class ?? '').split(/\s+/).includes(className[1])
  throw new Error('Unsupported selector ' + selector)
}

/** What each number key (1 to 9, then 0) picks, by the menu handler's own selector over the menu's items. */
function numberKeys(/** @type {Node} */ list, /** @type {string} */ script) {
  const found = /querySelectorAll\(":scope > li(?::not\((.*?)\)?)?"\)\[\(Number\(key\)\+9\)%10\]/.exec(script)
  assert.ok(found, 'the menu handler lists the items the number keys pick from')
  const items = list.children.filter(item => item.tag === 'li' && !(found[1] && matches(found[1], item.attrs)))
  return items.map(item => item.children[0]?.attrs.id ?? item.children[0]?.text ?? 'gap')
}

/** The dark theme's rule that paints the menu's items: the selector the gap must not match. */
function darkMenuExclusion() {
  const style = /** @type {Record<string, any>} */ ({})
  const noop = () => {}
  vm.runInNewContext('(' + installPuzzleTheme + ')()', {
    document: { getElementById: () => null, createElement: () => style, head: { append: noop }, readyState: 'complete',
      documentElement: { setAttribute: noop }, querySelector: () => null, addEventListener: noop },
  })
  const rule = /#gamemenu > ul > li:not\(([^)]*)\) \{\s*background: var\(--puzzle-surface\);/.exec(style.textContent)
  assert.ok(rule, 'the dark theme paints the menu bar\'s items')
  return rule[1]
}

const separatorOf = (/** @type {Node} */ list) => list.children.filter(item => !item.children.length)

test('the menu is a list of list items: the upstream gap is a list item with a role, the packed one is hidden from assistive technology', () => {
  const upstream = gamemenu(page('fifteen', 'Fifteen'))
  // The nearest rejected page: what axe reported at #gamemenu > ul
  assert.deepEqual(listProblems(upstream), ['ul > li[role=separator]'], 'the upstream menu has one item with a role of its own')
  const { html } = fixPuzzleMenu(page('fifteen', 'Fifteen'), engine(), 'fifteen')
  const packed = gamemenu(html)
  assert.deepEqual(listProblems(packed), [], 'the packed menu has only list items')
  // Nothing else changed in the list: the same items in the same order, the gap still between Type and New
  assert.equal(packed.children.length, upstream.children.length, 'the gap keeps its place in the menu')
  assert.deepEqual(packed.children.map(item => item.children[0]?.attrs.id ?? item.children[0]?.text ?? 'gap'),
    ['Game', 'Type', 'gap', 'new', 'restart', 'undo', 'redo', 'solve'], 'the menu keeps its items in order')
  const [gap] = separatorOf(packed)
  assert.equal(gap.attrs['aria-hidden'], 'true', 'the gap is hidden from assistive technology')
  assert.equal(gap.attrs.role, undefined, 'the gap has no role of its own')
  // The submenus stay as they were: the Game menu's list holds only buttons in list items, and Type keeps its role
  assert.match(html, /<ul role="menu" id="gametype"><\/ul>/, 'the Type menu is untouched')
})

test('the gap is found by its class wherever it was found by its role: the menu CSS, the number keys and the dark theme', () => {
  const before = gamemenu(page('fifteen', 'Fifteen'))
  const { html, script } = fixPuzzleMenu(page('fifteen', 'Fifteen'), engine(), 'fifteen')
  const after = gamemenu(html)
  const [gap] = separatorOf(after)
  // The menu's own CSS: the gap keeps its width and loses its border
  assert.ok(html.includes('#gamemenu li.separator {\n    width: 1.5em;\n    border: 0;\n}') && !html.includes('li[role=separator]'),
    'the gap keeps its width and loses its border')
  assert.ok(matches('.separator', gap.attrs) && !matches('.separator', after.children[0].attrs), 'the class names the gap and no other item')
  // The number keys: 1 to 9 and 0 pick the same items as upstream's, which skip the gap
  const keys = numberKeys(after, script.toString())
  assert.deepEqual(numberKeys(before, engine().toString()), ['Game', 'Type', 'new', 'restart', 'undo', 'redo', 'solve'])
  assert.deepEqual(keys, numberKeys(before, engine().toString()), 'the number keys pick the same items')
  assert.equal(keys[2], 'new', '3 is New, as before')
  // The dark theme leaves the gap unpainted, as it did when the gap had the role
  const excluded = darkMenuExclusion()
  assert.ok(matches(excluded, gap.attrs) && !matches(excluded, after.children[0].attrs), 'the dark theme leaves the gap unpainted')
  // Only the selector changed in the script: the engine's build id and its checkpoints still name it
  assert.equal(script.toString().replace(':scope > li:not(.separator)', ":scope > li:not([role='separator']"), engine().toString(),
    'only the number keys\' selector changed in the script')
})

test('a page or script that is not upstream\'s is refused, not packed unfixed', () => {
  const upstream = page('fifteen', 'Fifteen')
  assert.throws(() => fixPuzzleMenu(upstream.replace('<li role="separator"></li>', ''), engine(), 'fifteen'),
    /Unexpected fifteen puzzle menu marker <li role="separator"><\/li>/, 'a page without the gap is refused')
  assert.throws(() => fixPuzzleMenu(upstream.replace('</ul></form>', '<li role="separator"></li></ul></form>'), engine(), 'fifteen'),
    /Unexpected fifteen puzzle menu marker/, 'a page with two gaps is refused')
  assert.throws(() => fixPuzzleMenu(upstream.replace('#gamemenu li[role=separator] {', '#gamemenu li.gap {'), engine(), 'fifteen'),
    /Unexpected fifteen puzzle menu marker #gamemenu li\[role=separator\] \{/, 'a page whose CSS names the gap differently is refused')
  assert.throws(() => fixPuzzleMenu(upstream, Buffer.from('"use strict";'), 'fifteen'),
    /Unexpected fifteen puzzle menu marker :scope > li:not/, 'a script without the number-key selector is refused')
  assert.throws(() => fixPuzzleMenu(upstream, Buffer.concat([engine(), engine()]), 'fifteen'),
    /Unexpected fifteen puzzle menu marker :scope > li:not/, 'a script with two number-key selectors is refused')
})

const decode = (/** @type {string} */ bundle) => {
  const { digest, data } = JSON.parse(bundle)
  const html = gunzipSync(Buffer.from(data, 'base64')).toString()
  const script = Buffer.from(/src="data:text\/javascript;charset=utf-8;base64,([A-Za-z0-9+/=]+)"/.exec(html)?.[1] ?? '', 'base64')
  return { digest, html, script }
}

test('every one of the forty puzzles is packed with a valid menu list and the same number keys', async t => {
  // Forty distinct games, each a page and script of the shape the upstream build gives
  const slugs = Array.from({ length: 40 }, (_, i) => 'p' + String.fromCharCode(97 + i % 26) + String.fromCharCode(97 + Math.floor(i / 26)))
  const root = tempDir(t, 'puzzle-menu-')
  const source = join(root, 'puzzles')
  await mkdir(join(source, 'play'), { recursive: true })
  await mkdir(join(root, 'page'))
  await Promise.all([
    writeFile(join(source, 'index.html'), slugs.map(slug => `<li><a href="play/${slug}.html"><strong>Puzzle ${slug}</strong><span>Goal of ${slug}</span></a></li>`).join('\n')),
    writeFile(join(source, 'manual.html'), ['common-features', ...slugs].map(slug => `<section><h2 id="${slug}">Chapter ${slug}</h2><pre>How to play ${slug}</pre></section>`).join('\n')),
    writeFile(join(source, 'licenses.txt'), 'Licences'),
    ...slugs.flatMap(slug => [writeFile(join(source, 'play', `${slug}.html`), page(slug, `Puzzle ${slug}`)), writeFile(join(source, 'play', `${slug}.js`), engine())]),
  ])
  const entries = await bundlePuzzles(source, join(root, 'bundles'), join(root, 'page'))
  assert.equal(entries.length, 40)
  const problems = [], keys = new Set()
  for (const { file } of entries) {
    const { digest, html, script } = decode(await readFile(join(root, 'bundles', file), 'utf8'))
    problems.push(...listProblems(gamemenu(html)).map(problem => `${file}: ${problem}`))
    assert.equal(createHash('sha256').update(html).digest('hex'), digest, `${file} is stamped with the page it carries`)
    keys.add(numberKeys(gamemenu(html), script.toString()).join())
  }
  assert.deepEqual(problems, [], 'every puzzle page is packed with only list items in its menu')
  assert.deepEqual([...keys], ['Game,Type,new,restart,undo,redo,solve'], 'every puzzle\'s number keys pick the same items')
  // The page's script is the one that goes with the page: it names the gap as the page does
  const { html, script } = decode(await readFile(join(root, 'bundles', entries[0].file), 'utf8'))
  assert.ok(html.includes('class="separator"') && script.includes(':scope > li:not(.separator)'), 'the packed script names the gap as its page does')
})

test('the Fifteen demo is packed the same way', async t => {
  const root = tempDir(t, 'puzzle-menu-')
  await mkdir(join(root, 'puzzles/play'), { recursive: true })
  await writeFile(join(root, 'puzzles/licenses.txt'), 'Licences')
  await writeFile(join(root, 'puzzles/play/fifteen.html'), page('fifteen', 'Fifteen'))
  await writeFile(join(root, 'puzzles/play/fifteen.js'), engine())
  await embed(join(root, 'puzzles'), root)
  const { html, script } = decode(await readFile(join(root, 'fifteen.json'), 'utf8'))
  assert.deepEqual(listProblems(gamemenu(html)), [], 'the demo\'s menu has only list items')
  assert.deepEqual(numberKeys(gamemenu(html), script.toString()), ['Game', 'Type', 'new', 'restart', 'undo', 'redo', 'solve'], 'the demo\'s number keys pick the same items')
  assert.ok(script.includes('"#4x4:8,11,3,6,14,13,4,2,0,9,12,10,5,1,7,15"'), 'the demo still opens on its repeatable position')
})
