// SPDX-License-Identifier: MIT
// App documents in Desktop frames label themselves through the bridge (scripts/desktop-apps/bridge.mjs):
// a language, a title, a main landmark, and the title sent to the Desktop to name the frame.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { installDesktopBridge } from '../scripts/desktop-apps/bridge.mjs'

function element(tagName, attrs = {}, children = []) {
  return { tagName, hidden: false, children, attrs: { ...attrs },
    getAttribute(k) { return this.attrs[k] ?? null }, setAttribute(k, v) { this.attrs[k] = String(v) } }
}

// Runs the bridge exactly as the apps embed it (its source text) against a stub document.
async function run({ name, title = '', lang = null, body = [], main = false }) {
  const root = element('HTML', lang ? { lang } : {})
  const document = { title, readyState: 'complete', documentElement: root, head: null, body: element('BODY', {}, body),
    querySelector: () => main ? {} : null }
  const said = []
  let port
  const window = { name: JSON.stringify(name), document, MessageChannel, JSON, String, Error, Map, Set, Uint8Array, Promise,
    location: { pathname: '/' }, addEventListener() {}, setTimeout, clearTimeout,
    parent: { postMessage(message, origin, ports) { port = ports[0] } } }
  window.window = window
  vm.runInNewContext(`(${installDesktopBridge})()`, window)
  if (!port) return { said, root, document }
  port.onmessage = ({ data }) => said.push(data)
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
