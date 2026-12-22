// SPDX-License-Identifier: MIT
// What a screen reader hears for Notebook cells and their outputs (notebook-status.mjs), and
// that the cell view names each cell with it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cellLabel, editorLabel, kernelLine, keyboardScroll, outputsLabel, peerActivityText, trustEpochOf, trustMark, TRUST_WAITING } from '../scripts/desktop-apps/notebook-status.mjs'
import { notebookPage } from '../scripts/desktop-apps/notebook.mjs'
import { SYNTAX, SYNTAX_TAGS, highlightSpecs } from '../scripts/desktop-apps/notebook-theme.mjs'
import { contrast, declarations } from './contrast.mjs'
import { present } from './present.mjs'

test('a cell is named by its kind, number, run count and state', () => {
  const code = { cell_type: 'code', execution_count: 4, outputs: [] }
  assert.equal(cellLabel(code, 2), 'Code cell 2, run 4')
  assert.equal(cellLabel({ ...code, execution_count: null }, 1), 'Code cell 1')
  assert.equal(cellLabel(code, 3, { running: true }), 'Code cell 3, running')
  assert.equal(cellLabel(code, 3, { queued: true }), 'Code cell 3, waiting to run')
  // Running wins over queued; a text cell has no run count.
  assert.equal(cellLabel(code, 3, { running: true, queued: true }), 'Code cell 3, running')
  assert.equal(cellLabel({ cell_type: 'markdown', execution_count: 9 }, 1), 'Text cell 1')
  assert.equal(cellLabel({ cell_type: 'raw' }, 5), 'Raw cell 5')
  assert.equal(outputsLabel(2, 3), 'Output of cell 2')
  assert.equal(outputsLabel(2, 0), 'Output of cell 2, none yet')
})

test('peerActivityText distinguishes remote peer runs, Python startup, and self runs', () => {
  const cells = [{ id: 'c1' }, { id: 'c2' }]
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'c2' } }, cells), 'Ada is running cell 2…')
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'c1', starting: true } }, cells), 'Ada is starting Python & running cell 1…')
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'missing' } }, cells), 'Ada is running a cell…')
  // Own run is never reported as remote peer activity.
  assert.equal(peerActivityText({ running: { by: 'Me', cell: 'c1', mine: true } }, cells), '')
  assert.equal(peerActivityText({ coprocessing: { by: 'Bob' }, step: 4 }, cells), 'coprocessing at state 4 (Bob)…')
})

test('the cell view labels cells and outputs, and hides the visual [n]: prompt', () => {
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.match(view, /view\.el\.setAttribute\('aria-label', cellLabel\(cell, number, \{ running: isRunning, queued: isQueued \}\)\)/)
  assert.match(view, /view\.outputs\.setAttribute\('aria-label', outputsLabel\(number, /)
  assert.match(view, /view\.prompt\.setAttribute\('aria-hidden', 'true'\)/)
})

test('the kernel line is a few words; its details are plain words and the raw ids only debug facts', () => {
  const kernel = { implementation: 'ipython', python: '3.13.18', pid: 'nb-gui-8cbf', step: 6, count: 2, forkedFrom: { pid: 'tpl-python-kernel-bda58', step: 2 } }
  const debug = 'process nb-gui-8cbf · state 6 · forked from tpl-python-kernel-bda58 at state 2'
  const idle = kernelLine(kernel, { viewers: ['Ada', '', /** @type {any} a viewer without a name */ (null), 'Bob'] })
  assert.deepEqual(idle, {
    summary: 'Python 3.13 · idle',
    details: 'IPython 3.13.18 · 2 runs · started from the Python template · shared with Ada, Bob',
    debug,
    state: 'idle',
  })
  assert.doesNotMatch(idle.summary + idle.details, /process|state|nb-gui|tpl-/)
  assert.deepEqual(kernelLine(kernel, { running: true, cellNumber: 3, elapsed: ' (12s)' }),
    { summary: 'Python 3.13 · running cell 3… (12s)', details: 'IPython 3.13.18 · 2 runs · started from the Python template', debug, state: 'running' })
  assert.deepEqual(kernelLine(null), { summary: 'No kernel yet · the first run starts one', details: '', debug: '', state: 'none' })
  assert.equal(kernelLine(null, { running: true, elapsed: ' (2s)' }).summary, 'Starting Python… (2s)')
  // A fork of a notebook's kernel, one run, and a fresh kernel that has not run yet
  const forked = kernelLine({ python: '3.13.1', pid: 'nb-b', step: 9, count: 1, forkedFrom: { pid: 'nb-a', step: 8 } })
  assert.deepEqual([forked.details, forked.debug], ['Python 3.13.1 · 1 run · forked from another kernel', 'process nb-b · state 9 · forked from nb-a at state 8'])
  assert.equal(kernelLine({ python: '3.13.1', pid: 'nb-c', step: 1, count: 0 }).details, 'Python 3.13.1 · no runs yet')
  // A peer's run replaces "idle"; an earlier point says the next run restores it
  assert.equal(kernelLine({ python: '3.13.1', pid: 'p', step: 1 }, { activity: 'Ada is running cell 2…' }).summary, 'Python 3.13 · Ada is running cell 2…')
  const earlier = kernelLine({ python: '3.13.1', pid: 'p', step: 1 }, { rewound: true })
  assert.deepEqual([earlier.summary, earlier.state], ['Python 3.13 · an earlier point: the next run restores it', 'earlier'])
  assert.equal(kernelLine({ pid: 'p', step: 1 }, { viewers: ['A', 'B', 'C', 'D', 'E'] }).details, 'Python · shared with A, B, C +2')
  // What the last run did to the kernel stands in for "idle" (a peer's activity still wins)
  assert.equal(kernelLine(kernel, { notice: 'forked for this notebook' }).summary, 'Python 3.13 · forked for this notebook')
  assert.equal(kernelLine(kernel, { notice: 'forked for this notebook', activity: 'Ada is running cell 2…' }).summary, 'Python 3.13 · Ada is running cell 2…')
})

test('kernel lifecycle news goes to the kernel line, never into a cell\'s outputs; the process id stays copyable', () => {
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(view, /Forked the kernel for this notebook|Started a kernel for this notebook|Restored the kernel to this point/)
  assert.match(view, /setKernelNotice\(decision === 'spawn' \? 'started for this notebook'/)
  assert.match(view, /\$\('#kernel-copy'\)\.addEventListener\('click', \(\) => void copyProcessId\(\)\)/)
  const page = readFileSync(new URL('../scripts/desktop-apps/notebook.mjs', import.meta.url), 'utf8')
  assert.match(page, /<div id="kernel-more" hidden><span id="kernel-facts"><\/span><button type="button" id="kernel-copy" hidden>Copy process id<\/button><\/div>/)
})

test('ordinary provenance is a quiet mark; not checked, overturned and warnings keep their words', () => {
  assert.equal(trustMark({ state: 'ran-here', tone: 'ok' }), '✓')
  assert.equal(trustMark({ state: 'checked', tone: 'ok' }), '✓')
  assert.equal(trustMark({ state: 'proved', tone: 'violet' }), '✓')
  assert.equal(trustMark({ state: 'checking' }), '…')
  for (const state of ['signed', 'unknown', 'overturned', 'preview', 'refused']) assert.equal(trustMark({ state }), null, state)
  // A normally quiet state with a warning tone is shown in words
  assert.equal(trustMark({ state: 'checked', tone: 'warn' }), null)
  assert.equal(trustMark({ state: 'ran-here', tone: 'danger' }), null)
  // The quiet badge keeps its words for screen readers and as its tooltip
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.match(view, /badge\.title = detail \? label \+ ' · ' \+ detail : label/)
  assert.match(view, /words\.className = 'sr'\s+words\.textContent = label/)
})

test("a run's badge says it waits for the Desktop, never that a check is under way, and is asked for again when the Desktop's epoch moves", () => {
  assert.deepEqual({ ...TRUST_WAITING }, { state: 'waiting', label: 'Waiting for the Desktop…' }, 'the placeholder says what is happening')
  assert.notEqual(TRUST_WAITING.state, 'checking', 'checking is the Desktop\'s word for a Verify that is running')
  assert.doesNotMatch(TRUST_WAITING.label, /check/iu, 'no check is implied while nothing was asked of one')
  assert.equal(trustMark(TRUST_WAITING), '…', 'the wait is a quiet mark that keeps its words')
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(view, /Checking…/u, 'the view claims no check of its own')
  assert.match(view, /paintTrust\(badge, TRUST_WAITING\)\s+askTrust\(cell, key\)/u, 'a badge not yet answered shows the wait and asks')

  // The Desktop pushes an epoch in its kernel status; it moves when what its browser checked changed
  assert.deepEqual(trustEpochOf({ trustEpoch: 3 }, 2), { epoch: 3, moved: true }, 'a higher epoch is news')
  assert.deepEqual(trustEpochOf({ trustEpoch: 3 }, 3), { epoch: 3, moved: false }, 'the same epoch is no news')
  assert.deepEqual(trustEpochOf({ trustEpoch: 1 }, 3), { epoch: 3, moved: false }, 'an epoch never goes back')
  for (const status of [null, undefined, {}, { trustEpoch: '9' }, { trustEpoch: 1.5 }, { trustEpoch: null }])
    assert.deepEqual(trustEpochOf(status, 0), { epoch: 0, moved: false }, 'a status that carries no epoch moves nothing: ' + JSON.stringify(status))
  // A moved epoch asks again for every badge held, and only the latest ask for a badge is kept
  assert.match(view, /if \(epoch\.moved && connection\) for \(const cell of doc\.cells\) \{[^}]*askTrust\(cell, key, true\)/u, 'a moved epoch asks again for the badges held')
  assert.match(view, /const latest = \(\) => asked\.get\(key\) === ask[\s\S]*if \(latest\(\)\) recordTrust\(cell, answer\)/u, "an older ask's answer is dropped")
})

test("each cell's own actions have names, and the touch layout keeps them on the selected cell", async () => {
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  for (const name of ['Move cell up', 'Move cell down', 'Delete cell', 'Copy link to this cell']) assert.match(view, new RegExp(`aria-label="${name}"`), name)
  assert.match(view, /<select data-cell="type" aria-label="Cell type"/)
  const { notebookPage } = await import('../scripts/desktop-apps/notebook.mjs')
  const page = notebookPage({ script: '', notices: '' })
  assert.ok(page.includes('.cell:hover>.cell-tools,.cell.selected>.cell-tools,.cell-tools:focus-within{opacity:1}'))
  const coarse = page.slice(page.indexOf('@media (pointer:coarse)'))
  assert.ok(coarse.indexOf('.cell.selected>.cell-tools{opacity:1;pointer-events:auto}') > 0, 'touch keeps the selected cell\'s actions visible')
  assert.ok(coarse.indexOf('.cell-tools{opacity:0;pointer-events:none') > 0, 'touch hides the other cells\' actions')
})

// axe-core's serious findings on the Notebook (DESKTOP_A11Y): 92 color-contrast on the code colours,
// 6 aria-input-field-name and 3 scrollable-region-focusable on the editors, 3 target-size on the cell actions.
const page = notebookPage({ script: '', notices: '' })
// The body of the rule whose whole selector list is `selector` (it starts a line or follows another rule)
const cssRule = selector => {
  const found = page.match(new RegExp('(?:^|[\\n}])' + selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '\\{([^}]*)\\}', 'u'))
  assert.ok(found, 'a rule for ' + selector)
  return found[1]
}

test('the editor\'s text and code colours keep 4.5:1 on both editor backgrounds in the light and dark schemes', () => {
  const root = declarations(present(page.match(/:root\{([^}]*)\}/u))[1])
  const pair = name => root[name].match(/^light-dark\((#[0-9a-f]+),(#[0-9a-f]+)\)$/iu)?.slice(1)
  // The editor sits on --panel (a code cell) or --bg (a text cell)
  assert.match(cssRule('.editor'), /background:var\(--panel\)/u)
  assert.match(cssRule('.markdown .editor'), /background:var\(--bg\)/u)
  const names = Object.keys(root).filter(name => name.startsWith('--syn-'))
  assert.deepEqual(names.sort(), Object.keys(SYNTAX).map(role => '--syn-' + role).sort(), 'the page defines each role, and only those')
  for (const name of ['--fg', '--muted', ...names]) {
    assert.ok(pair(name), name + ' has a light and a dark value')
    for (const surface of ['--panel', '--bg']) {
      pair(name).forEach((colour, scheme) => {
        const ratio = contrast(colour, pair(surface)[scheme])
        assert.ok(ratio >= 4.5, `a code colour keeps 4.5:1: ${name} on ${surface}, ${['light', 'dark'][scheme]}: ${ratio.toFixed(2)}:1`)
      })
    }
  }
  // The page's variables are the module's palette
  for (const [role, [light, dark]] of Object.entries(SYNTAX)) assert.deepEqual(pair('--syn-' + role), [light, dark], role)
})

test('the editors paint code with those variables, never with CodeMirror\'s light-only default style', () => {
  const fake = new Proxy({}, { get: (_, name) => typeof name !== 'string' ? undefined
    : ['definition', 'local', 'special'].includes(name) ? tag => `${name}(${tag})` : name })
  const specs = highlightSpecs(fake)
  assert.deepEqual(specs.flatMap(spec => spec.color ? [spec.color] : []).filter(color => !/^var\(--syn-[A-Za-z]+\)$/u.test(color)), [],
    'every colour is a --syn-* variable')
  for (const [role, names] of Object.entries(SYNTAX_TAGS)) {
    const spec = specs.find(item => item.color === `var(--syn-${role})`)
    assert.deepEqual(spec?.tag, names, role + ' paints its tags')
  }
  assert.ok(specs.some(spec => spec.tag === 'special(string)' || spec.tag?.includes?.('special(string)')))
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.match(view, /const codeColours = HighlightStyle\.define\(highlightSpecs\(tags\)\)/, 'the Notebook defines its code colours from its palette')
  assert.match(view, /syntaxHighlighting\(codeColours\)/, 'the editors highlight with the Notebook\'s colours')
  assert.doesNotMatch(view, /defaultHighlightStyle/, 'the default style has no dark colours')
  // The lock pins the Lezer tags the style is written in
  assert.equal(JSON.parse(readFileSync(new URL('../scripts/desktop-apps/notebook/package.json', import.meta.url), 'utf8')).dependencies['@lezer/highlight'], '1.2.5')
})

test('each editor is a named text box a keyboard can reach, and an overflowing output can be scrolled from the keyboard', () => {
  assert.equal(editorLabel({ cell_type: 'code' }, 3), 'Cell 3 code', 'a code cell\'s editor is named by its number and kind')
  assert.equal(editorLabel({ cell_type: 'markdown' }, 1), 'Cell 1 text', 'a text cell\'s editor is named by its number and kind')
  assert.equal(editorLabel({ cell_type: 'raw' }, 12), 'Cell 12 raw text', 'a raw cell\'s editor is named by its number and kind')
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.match(view, /EditorView\.contentAttributes\.of\(\{ 'aria-label': label, tabindex: '0' \}\)/, 'the editor is named and focusable')
  assert.match(view, /view\.naming\.reconfigure\(editorNaming\(label\)\)/, 'a cell that moves is renamed with its number')
  assert.match(view, /nameEditor\(cell, view, number\)/, 'a cell\'s editor is named when the cell is drawn')
  // A box that fits adds no tab stop; one that overflows takes focus and a name, and loses both when it fits again
  const box = (scrollWidth, clientWidth) => {
    const attributes = new Map()
    return { scrollWidth, clientWidth, scrollHeight: 20, clientHeight: 20, attributes,
      setAttribute: (name, value) => attributes.set(name, value), removeAttribute: name => attributes.delete(name) }
  }
  const fits = box(300, 300)
  assert.equal(keyboardScroll(fits, 'Output of cell 2, scrollable'), false)
  assert.deepEqual([...fits.attributes], [])
  const wide = box(900, 300)
  assert.equal(keyboardScroll(wide, 'Output of cell 2, scrollable'), true, 'an overflowing box takes focus and a name')
  assert.deepEqual([...wide.attributes], [['tabindex', '0'], ['role', 'group'], ['aria-label', 'Output of cell 2, scrollable']],
    'an overflowing box takes focus and a name')
  wide.scrollWidth = 300
  assert.equal(keyboardScroll(wide, 'Output of cell 2, scrollable'), false)
  assert.deepEqual([...wide.attributes], [], 'it fits again: no tab stop')
  assert.match(view, /keyboardScroll\(box, outputsLabel\(position\(id\) \+ 1, 1\) \+ ', scrollable'\)/)
  assert.match(view, /new ResizeObserver\(\(\) => scrollableOutputs\(\)\)\.observe\(\$\('#cells'\)\)/, 'a resize can make an output scroll')
})

test('each cell action is at least 24px square, also on a touch screen', () => {
  const px = (rule, property) => Number(rule.match(new RegExp(property + ':(\\d+)px'))?.[1])
  const actions = cssRule('.cell-tools button,.cell-tools select')
  assert.ok(px(actions, 'min-height') >= 24, `a cell action is at least 24px square: min-height ${px(actions, 'min-height')}px`)
  assert.ok(px(actions, 'min-width') >= 24, `a cell action is at least 24px square: min-width ${px(actions, 'min-width')}px`)
  const coarse = page.slice(page.indexOf('@media (pointer:coarse)'))
  assert.match(coarse, /\.cell-tools button,\.cell-tools select\{min-height:34px;min-width:34px\}/)
})
