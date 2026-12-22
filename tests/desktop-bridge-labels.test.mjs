// SPDX-License-Identifier: MIT
// App documents in Desktop frames label themselves through the bridge (scripts/desktop-apps/bridge.mjs):
// a language, a title, a main landmark, and the title sent to the Desktop to name the frame; apps
// speak through chronologDesktop.announce, and the puzzles say each change once (puzzle-trace.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { installDesktopBridge } from '../scripts/desktop-apps/bridge.mjs'
import { puzzleTrace } from '../scripts/desktop-apps/puzzle-trace.mjs'
import { present } from './present.mjs'

/**
 * A stub DOM element: only what the bridge touches.
 * @typedef {{ tagName: string, hidden: boolean, children: any[], attrs: Record<string, string>, style: Record<string, any>, textContent: string, getAttribute(k: string): string | null, setAttribute(k: string, v: any): void, append(child: any): void }} StubElement
 */
/** @param {string} tagName @param {Record<string, string>} [attrs] @param {any[]} [children] @returns {StubElement} */
function element(tagName, attrs = {}, children = []) {
  return { tagName, hidden: false, children, attrs: { ...attrs },
    style: {}, textContent: '',
    getAttribute(k) { return this.attrs[k] ?? null }, setAttribute(k, v) { this.attrs[k] = String(v) },
    append(child) { this.children.push(child) } }
}

// Runs the bridge exactly as the apps embed it (its source text) against a stub document.
/**
 * @typedef {object} RunOptions
 * @property {any} [name]
 * @property {string} [title]
 * @property {any} [lang]
 * @property {any[]} [body]
 * @property {boolean} [main]
 * @property {any} [then]
 */
async function run(/** @type {RunOptions} */ { name, title = '', lang = null, body = [], main = false, then = async () => {} }) {
  const root = element('HTML', lang ? { lang } : {})
  const document = { title, readyState: 'complete', documentElement: root, head: null, body: element('BODY', {}, body),
    querySelector: () => main ? {} : null, createElement: tag => element(tag.toUpperCase()) }
  const said = []
  /** @type {any} */ // the bridge's end of the MessageChannel, set when it posts to its parent
  let port
  const window = { name: JSON.stringify(name), document, MessageChannel, JSON, String, Error, Map, Set, Uint8Array, Promise,
    location: { pathname: '/' }, addEventListener() {}, setTimeout, clearTimeout,
    parent: { postMessage(message, origin, ports) { port = ports[0] } } }
  window.window = window
  vm.runInNewContext(`(${installDesktopBridge})()`, window)
  await then(window, port)
  if (!port) return { said, root, document }
  port.onmessage = (/** @type {{ data?: any }} */ { data }) => said.push(data)
  await new Promise(resolve => setTimeout(resolve, 20))
  port.close()
  return { said, root, document }
}
const config = { protocol: 'chronolog-desktop/1', token: 't', branch: 'b', origin: 'https://desk.example', title: 'Chess' }

test('a bare app document gets a language, the app\'s name as title and its one container as main', async () => {
  const board = element('DIV', { id: 'board' })
  const { said, root, document } = await run({ name: config, body: [element('SCRIPT'), board] })
  assert.equal(root.attrs.lang, 'en')
  assert.equal(document.title, 'Chess')
  assert.equal(board.attrs.role, 'main')
  assert.deepEqual(said.filter(m => m.type === 'label'), [{ type: 'label', title: 'Chess' }])
})

test('an app\'s own language, title and landmarks are kept; two containers get no guessed main', async () => {
  const a = element('DIV'), b = element('DIV')
  const own = await run({ name: config, title: '  Net  ', lang: 'de', body: [a, b] })
  assert.equal(own.root.attrs.lang, 'de')
  assert.equal(own.document.title, '  Net  ')
  assert.equal(a.attrs.role, undefined)
  assert.equal(b.attrs.role, undefined)
  assert.deepEqual(own.said.filter(m => m.type === 'label'), [{ type: 'label', title: 'Net' }])
  const landmark = element('DIV')
  await run({ name: config, body: [landmark], main: true })
  assert.equal(landmark.attrs.role, undefined, 'the app already has a main landmark')
})

test('outside a Desktop frame the bridge does nothing', async () => {
  const board = element('DIV')
  const { said, root } = await run({ name: { ...config, protocol: 'other' }, body: [board] })
  assert.equal(root.attrs.lang, undefined)
  assert.equal(board.attrs.role, undefined)
  assert.deepEqual(said, [])
})

test('announce: a burst of calls is said once, as its last words, in a polite region made in advance', async () => {
  /** @type {StubElement} */
  /** @type {{ attrs: Record<string, string>, textContent?: string } | undefined} */ // the live region, found below
  let region
  await run({ name: config, body: [element('DIV')], then: async window => {
    region = window.document.body.children.find(el => el.attrs.role === 'status')
    assert.equal(region?.attrs['aria-live'], 'polite')
    window.chronologDesktop.announce('Slide 3 left')
    window.chronologDesktop.announce('  Slide 4\n up ')
    window.chronologDesktop.announce('')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(region.textContent, '', 'nothing while the burst goes on')
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(region.textContent, 'Slide 4 up')
  } })
  assert.equal(present(region).attrs.role, 'status')
})

test('puzzles say each change once: the move, not a bare key, and the status bar only when it changes', () => {
  let save = 'STATEPOS:1:1\n', status = 'Moves: 0'
  const trace = puzzleTrace({ name: 'Net', ready: () => true, read: () => ({ save, text: '' }) })
  trace.reset()
  trace.hear(status)
  save = 'MOVE:2:R1,1\nSTATEPOS:1:2\n'
  status = 'Moves: 1'
  assert.equal(trace.commit({ kind: 'pointer', x: 1, y: 1, button: 0 }), true)
  assert.equal(trace.spoken(status), 'Rotate or lock a tile. Moves: 1')
  save = 'MOVE:2:R1,1\nMOVE:2:R2,1\nSTATEPOS:1:3\n'
  trace.commit({ kind: 'key', key: 'ArrowLeft', location: 0, shift: false, ctrl: false })
  assert.equal(trace.spoken(status), '', 'a bare key with an unchanged status says nothing')
  save = 'MOVE:2:R1,1\nMOVE:2:R2,1\nMOVE:2:L0,0\nSTATEPOS:1:4\n'
  trace.commit({ kind: 'key', key: 'Enter', location: 0, shift: false, ctrl: false })
  assert.equal(trace.spoken('COMPLETED!'), 'COMPLETED!')
  save = 'MOVE:2:R1,1\nMOVE:2:R2,1\nMOVE:2:L0,0\nSTATEPOS:1:3\n'
  assert.equal(trace.commit({ kind: 'menu', action: 'undo' }), true)
  assert.equal(trace.spoken('COMPLETED!'), 'Undo the last move', 'the same status is not news')
})

test('a restore with merged local edits schedules one save after acknowledgement', async () => {
  const { said } = await run({ name: config, then: async (window, port) => {
    window.chronologDesktop.register({ save() {}, restore: () => ({ localChanges: true }) })
    port.postMessage({ type: 'restore', id: 1 })
    await new Promise(resolve => setTimeout(resolve, 220))
  } })
  assert.deepEqual(said.filter(m => m.restored || m.type === 'changed').map(m => m.restored || m.type), [true, 'changed'])
})
