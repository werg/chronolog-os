import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { inlineFonts, packDocument } from '../scripts/desktop-apps/excalidraw.ts'
import { present } from './present.ts'

// Shaped like Excalidraw 0.18.1's dist/prod chunk that declares font faces.
const chunk = 'var a="./fonts/Excalifont/Excalifont-Regular-349fac6ca4700ffec595a7150a0d1e1d.woff2";' +
  'var b="./fonts/Xiaolai/Xiaolai-Regular-0a1b.woff2",c=`./fonts/Virgil/Virgil-Regular.woff2`;'

test('Excalidraw fonts become data URIs and the CJK fallback makes no request', () => {
  const reads: string[] = []
  const { js, families } = inlineFonts(chunk, (file: string) => { reads.push(file); return Buffer.from('wOF2' + file) })
  assert.deepEqual(families, ['Excalifont', 'Virgil', 'Xiaolai'])
  assert.deepEqual(reads, ['Excalifont/Excalifont-Regular-349fac6ca4700ffec595a7150a0d1e1d.woff2', 'Virgil/Virgil-Regular.woff2'])
  assert.ok(!js.includes('./fonts/'))
  assert.match(js, /var b="data:font\/woff2;base64,"/)
  assert.ok(js.includes('`data:font/woff2;base64,' + Buffer.from('wOF2Virgil/Virgil-Regular.woff2').toString('base64') + '`'))
  assert.throws(() => inlineFonts(chunk, () => null), /Missing Excalidraw font Excalifont/)
})

test('a large page splits into parts that reassemble to the checked digest', () => {
  const page = Array.from({ length: 4000 }, (_, i) => createHash('sha256').update(String(i)).digest('hex')).join('\n')
  const whole = packDocument(page)
  assert.deepEqual(whole.parts, [])
  assert.equal(whole.manifest.digest, createHash('sha256').update(page).digest('hex'))
  const split = packDocument(page, 50_000)
  assert.equal(split.manifest.parts, split.parts.length)
  assert.ok(split.parts.length > 1 && split.parts.every(part => part.length <= 50_000))
  assert.equal(split.manifest.data, undefined)
  const html = gunzipSync(Buffer.from(split.parts.join(''), 'base64')).toString()
  assert.equal(createHash('sha256').update(html).digest('hex'), split.manifest.digest)
})

test('gesture release resumes a restore once even without a final scene change', async () => {
  const { gestureGate } = await import('../scripts/desktop-apps/excalidraw-gesture.ts')
  const applied: string[] = []
  const gate = gestureGate(() => applied.push('edit'))
  const drawing = { newElement: {} }
  assert.equal(gate.waitForGesture({}), null)
  gate.change(drawing)
  const restored = present(gate.waitForGesture(drawing)).then(() => applied.push('restore'))
  gate.release({ editingTextElement: {} })
  await Promise.resolve()
  assert.deepEqual(applied, [])
  gate.release({})
  gate.release({})
  await restored
  assert.deepEqual(applied, ['restore'])
  gate.change(drawing)
  gate.release({})
  assert.deepEqual(applied, ['restore', 'edit'])
})

test('a timed-out restore cannot replace a later edit', async t => {
  const { gestureGate } = await import('../scripts/desktop-apps/excalidraw-gesture.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let edits = 0
  const gate = gestureGate(() => edits++)
  const moving = { cursorButton: 'down' }
  gate.change(moving)
  const wait = gate.waitForGesture(moving)
  assert.ok(wait)
  t.mock.timers.tick(25000)
  await assert.rejects(wait, /Finish the current interaction/)
  gate.release({ cursorButton: 'up' })
  assert.equal(edits, 1, 'release must save the edit after a restore times out')
})

test('overlapping restores during one gesture each resume once, and one timing out leaves the others', async t => {
  const { gestureGate } = await import('../scripts/desktop-apps/excalidraw-gesture.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let edits = 0
  const gate = gestureGate(() => edits++)
  const drawing = { newElement: {} }
  const settled: string[] = []
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const wait = (name: string) => present(gate.waitForGesture(drawing)).then(() => settled.push(name), error => settled.push(name + ': ' + error.message))
  gate.change(drawing)
  const first = wait('first')
  t.mock.timers.tick(20000)
  const second = wait('second')
  t.mock.timers.tick(5000)
  await first
  assert.deepEqual(settled, ['first: Finish the current interaction first.'])
  gate.release({})
  await flush()
  assert.deepEqual(settled, ['first: Finish the current interaction first.', 'second'], 'a timed-out restore must not cancel a later one')
  await second
  assert.equal(edits, 0, 'the resumed restore owns the gesture edit')

  gate.change(drawing)
  const both = [wait('third'), wait('fourth')]
  gate.release({})
  await flush()
  assert.deepEqual(settled.slice(2).sort(), ['fourth', 'third'], 'every overlapping restore resumes once')
  await Promise.all(both)
  gate.change(drawing)
  gate.release({})
  assert.equal(edits, 1, 'a gesture with no restore waiting saves its edit')
})

test('two minutes of active text editing keep a restore alive without per-keystroke messages', async t => {
  const { gestureGate } = await import('../scripts/desktop-apps/excalidraw-gesture.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const editing = { editingTextElement: {} }
  let renewals = 0
  const gate = gestureGate(() => assert.fail('restore owns the final edit'))
  const wait = gate.waitForGesture(editing, () => renewals++)
  for (let i = 0; i < 1200; i++) {
    gate.change(editing)
    t.mock.timers.tick(100)
  }
  gate.release({})
  await wait
  assert.ok(renewals >= 4 && renewals <= 12)
})

test('the focus a press causes does not end its stroke; any other focus reaches Excalidraw', async () => {
  const { keepPressThroughFocus } = await import('../scripts/desktop-apps/excalidraw-gesture.ts')
  const win = new EventTarget()
  let focused = false
  let seen = 0
  keepPressThroughFocus(win as unknown as Window, () => focused)
  win.addEventListener('focus', () => { seen++ })
  const fire = (type: string) => win.dispatchEvent(new Event(type))
  fire('pointerdown')
  fire('focus')
  assert.equal(seen, 0, 'the press that focuses the window keeps its stroke')
  fire('focus')
  assert.equal(seen, 1, 'a later focus in the same press is a missed release')
  fire('pointerup')
  fire('focus')
  assert.equal(seen, 2)
  focused = true
  fire('pointerdown')
  fire('focus')
  assert.equal(seen, 3, 'a press in a focused window hides nothing')
})
