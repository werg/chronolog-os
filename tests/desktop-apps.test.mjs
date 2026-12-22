import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { buildSelection, buildApp } from '../scripts/desktop-apps/build.mjs'
import { ownedTempDir, tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

test('desktop selects only declared packages without a visitor server', () => {
  assert.deepEqual(buildSelection(['build','puzzles','nethack','puzzles']), ['puzzles','nethack'])
  assert.deepEqual(buildSelection(['build']), ['nethack','puzzles'])
  assert.throws(() => buildSelection(['build','art']), /Use build/)
  assert.throws(() => buildSelection(['serve','https://desktop.example']), /Use build/)
  assert.throws(() => buildSelection(['build','..']), /Use build/)
})

test('a completed build publishes its packaged entry', async t => {
  const root = tempDir(t, 'desktop-test-')
  await buildApp(root, 'puzzles', async staging => {
    await mkdir(join(staging,'puzzles'))
    await writeFile(join(staging,'puzzles/index.html'),'embedded')
  })
  assert.equal(await readFile(join(root,'puzzles/index.html'),'utf8'),'embedded')
})

test('an incomplete app build preserves the previous entry', async t => {
  const root = tempDir(t, 'desktop-test-')
  await mkdir(join(root,'puzzles'))
  await writeFile(join(root,'puzzles/index.html'),'original')
  await assert.rejects(buildApp(root,'puzzles',async staging=>{
    await mkdir(join(staging,'puzzles'))
    await writeFile(join(staging,'puzzles/index.html'),'')
  }),/Missing application entry/)
  assert.equal(await readFile(join(root,'puzzles/index.html'),'utf8'),'original')
})

test('corrupt local puzzle source cannot replace an existing installation', async t => {
  const { build } = await import('../scripts/desktop-apps/puzzles.mjs')
  const root = ownedTempDir('puzzles-test-')
  const saved = process.env.CHRONOLOG_PUZZLES_ARCHIVE
  t.after(async () => {
    if (saved === undefined) delete process.env.CHRONOLOG_PUZZLES_ARCHIVE
    else process.env.CHRONOLOG_PUZZLES_ARCHIVE = saved
    await rm(root, {recursive: true, force: true})
  })
  await mkdir(join(root, 'puzzles'))
  const entry = join(root, 'puzzles/index.html')
  await writeFile(entry, 'original')
  process.env.CHRONOLOG_PUZZLES_ARCHIVE = entry
  await assert.rejects(build(root), /Puzzles archive SHA-256 mismatch/)
  assert.equal(await readFile(entry, 'utf8'), 'original')
})

// The document the bridge labels and speaks through (bridge.mjs label() and announce()).
function fakeDocument(root = {}) {
  const element = tagName => ({ tagName, hidden: false, children: /** @type {unknown[]} */ ([]), attrs: {}, style: {}, getAttribute(k) { return this.attrs[k] ?? null },
    setAttribute(k, v) { this.attrs[k] = String(v) }, append(...nodes) { this.children.push(...nodes) } })
  return { title: 'Test', readyState: 'complete', documentElement: Object.assign(element('HTML'), { dataset: {}, style: {} }, root),
    head: null, body: element('BODY'), querySelector: () => ({}), createElement: element }
}

test('desktop bridge copies the selected view and survives a rejected restore', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.mjs')
  const { runInNewContext } = await import('node:vm')
  const config = { protocol:'chronolog-desktop/1', branch:'branch', token:'nonce', origin:'https://desktop.example' }
  const window = {name:JSON.stringify(config)}
  /** @type {MessagePort | undefined} */
  let sent
  const parent = {postMessage(message, origin, ports) {
    assert.equal(origin, config.origin)
    assert.equal(message.token, config.token)
    sent = ports[0]
  }}
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent, MessageChannel, Uint8Array, clearTimeout, setTimeout,
    location:{pathname:'/'}, addEventListener() {}, document: fakeDocument(),
  })
  const peer = present(sent)
  t.after(() => peer.close())
  assert.equal((await once(peer, 'message'))[0].type, 'label', 'the bridge first names the window')
  const bridge = window.chronologDesktop
  const heap = new Uint8Array([9, 2, 3, 8])
  const adapter = {
    manual:true, label:() => 'Turn 1', save:() => heap.subarray(1,3),
    restore(bytes) {
      if (bytes.length !== 2) throw Error('Wrong length')
      heap.set(bytes, 1)
    },
  }
  bridge.register(adapter)
  assert.throws(() => bridge.register(adapter), /duplicate/)
  assert.deepEqual((await once(peer,'message'))[0], {type:'ready',manual:true,mode:'state'})
  async function send(id, type, bytes) {
    peer.postMessage({id, type, bytes})
    return (await once(peer,'message'))[0]
  }
  assert.deepEqual(await send(1,'save'), {id:1,label:'Turn 1',bytes:Uint8Array.of(2,3)})
  assert.deepEqual(await send(2,'restore',Uint8Array.of(4)), {id:2,error:'Wrong length'})
  assert.deepEqual([...heap], [9,2,3,8])
  assert.deepEqual(await send(3,'restore',Uint8Array.of(4,5)), {id:3,restored:true})
  assert.deepEqual([...heap], [9,4,5,8])
})

test('a notebook sends kernel runs through the bridge and gets the reply, the refusal or an abort', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.mjs')
  const { runInNewContext } = await import('node:vm')
  const config = { protocol:'chronolog-desktop/1', branch:'branch', token:'nonce', origin:'https://desktop.example' }
  const window = {name:JSON.stringify(config)}
  /** @type {MessagePort | undefined} */ // the bridge's port, set when it posts to its parent
  let sent
  const parent = {postMessage(message, origin, ports) { sent = ports[0] }}
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent, MessageChannel, Uint8Array, clearTimeout, setTimeout,
    location:{pathname:'/'}, addEventListener() {}, document: fakeDocument(),
  })
  const peer = present(sent)
  t.after(() => peer.close())
  assert.equal((await once(peer, 'message'))[0].type, 'label', 'the bridge first names the window')
  const bridge = window.chronologDesktop
  bridge.register({ mode:'project', save:() => Uint8Array.of(1), restore() {} })
  await once(peer, 'message')
  const request = { op:'execute', cell:'c1', source:'1 + 1' }
  const ran = bridge.kernel(request)
  const asked = (await once(peer, 'message'))[0]
  assert.deepEqual(asked, { type:'kernel', id:asked.id, request })
  peer.postMessage({ type:'kernel-reply', id:asked.id, result:{ reply:{ status:'ok' } } })
  assert.deepEqual(JSON.parse(JSON.stringify(await ran)), { reply:{ status:'ok' } })

  const stale = bridge.kernel(request)
  const second = (await once(peer, 'message'))[0]
  assert.notEqual(second.id, asked.id)
  peer.postMessage({ type:'kernel-reply', id:second.id, error:'Another run was accepted first.', code:'kernel:stale', head:{ step:4 } })
  const refused = await stale.then(() => null, error => error)
  assert.equal(refused?.code, 'kernel:stale', 'a refusal keeps its code')
  assert.equal(refused.head.step, 4)

  const stop = new AbortController()
  bridge.kernel(request, { signal:stop.signal }).catch(() => {})
  const third = (await once(peer, 'message'))[0]
  stop.abort()
  assert.deepEqual((await once(peer, 'message'))[0], { type:'kernel-abort', id:third.id })
})

test('fresh Wasm checkpoint grows memory and restores mutable globals only after validation', async () => {
  const {exposeWasmGlobals, wasmCheckpoint} = await import('../scripts/desktop-apps/emport/wasm.mjs')
  // One page, a mutable i32 and i64, and only memory exported in the input.
  const source = Buffer.from('0061736d010000000503010001060b027f0141000b7e0142000b070a01066d656d6f72790200','hex')
  const {binary, globals} = exposeWasmGlobals(source)
  assert.deepEqual(globals.map(([, type]) => type), ['i32','i64'])
  const mod = new WebAssembly.Module(binary)
  const make = () => {
    // Globals are read by computed names, so the exports are open
    const ex = /** @type {any} */ (new WebAssembly.Instance(mod).exports)
    let view
    function refresh() { view = new Uint8Array(ex.memory.buffer) }
    refresh()
    return {ex, reader:() => view, api:wasmCheckpoint(ex.memory, ex, globals, refresh)}
  }
  const first = make(), next = make()
  first.ex.memory.grow(1)
  new Uint8Array(first.ex.memory.buffer)[65536] = 77
  first.ex[globals[0][0]].value = -3
  first.ex[globals[1][0]].value = 123456789012345678n
  const snapshot = first.api.save()
  first.ex[globals[0][0]].value = 55
  new Uint8Array(first.ex.memory.buffer)[65536] = 0
  assert.throws(() => next.api.restore(snapshot.memory, snapshot.globals.slice(1)), /Invalid Wasm/)
  assert.equal(next.ex.memory.buffer.byteLength,65536)
  assert.equal(next.ex[globals[0][0]].value,0)
  next.api.restore(snapshot.memory,snapshot.globals)
  assert.equal(next.reader()[65536],77)
  assert.equal(next.ex[globals[0][0]].value,-3)
  assert.equal(next.ex[globals[1][0]].value,123456789012345678n)
  assert.deepEqual(next.api.save(),snapshot)
})

test('settled observations verify compact commands and reject divergence or unfinished input', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.mjs')
  const { runInNewContext } = await import('node:vm')
  const config = {protocol:'chronolog-desktop/1', branch:'demo', token:'test', origin:'https://demo.example'}
  /** @type {MessagePort | undefined} */
  let sent
  let joint = 0, probes = 0, id = 0
  const window = {name:JSON.stringify(config)}
  const listeners = new Map()
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent:{postMessage(_msg,_origin,[port]) { sent=port }},
    MessageChannel, Uint8Array, clearTimeout, setTimeout, TextEncoder, crypto,
    location:{pathname:'/'}, addEventListener(type, handle) { listeners.set(type,handle) }, document: fakeDocument(),
  })
  const peer = present(sent)
  t.after(() => peer.close())
  assert.equal((await once(peer, 'message'))[0].type, 'label', 'the bridge first names the window')
  window.chronologDesktop.register({
    observe:() => ++probes === 1 ? 'moving' : String(joint),
    describe:() => ({summary:'Set angle',command:['set',joint],scope:'Angle'}),
    label:() => 'Demo', save:() => Uint8Array.of(joint), restore:bytes => {joint=bytes[0]},
    perform:([,n]) => {joint=n},
  })
  await once(peer,'message')
  async function send(type, args={}) {
    peer.postMessage({id:++id,type,...args})
    return (await once(peer,'message'))[0]
  }
  const {action} = await send('save')
  assert.equal(probes,3)
  assert.deepEqual(action.command,['set',0])
  assert.equal(action.observed,'5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9')
  assert.match((await send('perform',{command:['set',1],expected:action.observed})).error,/different result/)
  assert.equal((await send('perform',{command:action.command,expected:action.observed})).observed, action.observed)
  listeners.get('compositionstart')()
  assert.match((await send('save')).error,/Finish/)
  listeners.get('compositionend')()
  assert.equal((await send('save')).action.observed,action.observed)
})

test('appearance messages change only presentation even while a checkpoint is in flight', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.mjs')
  const { runInNewContext } = await import('node:vm')
  const config = {protocol:'chronolog-desktop/1', branch:'theme', token:'test', origin:'https://demo.example',theme:'dark'}
  /** @type {MessagePort | undefined} */ // the bridge's port, set when it posts to its parent
  let sent
  /** @type {((bytes: Uint8Array) => void) | undefined} */
  let finish
  const root = {dataset:{},style:{}}
  const window = {name:JSON.stringify(config)}
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent:{postMessage(_msg,_origin,[port]) {sent=port}},document:fakeDocument(root),
    MessageChannel, Uint8Array, clearTimeout, setTimeout, location:{pathname:'/'}, addEventListener() {},
  })
  const peer = present(sent)
  t.after(() => peer.close())
  assert.equal((await once(peer, 'message'))[0].type, 'label', 'the bridge first names the window')
  assert.equal(root.dataset.desktopTheme,'dark')
  window.chronologDesktop.register({
    save:() => new Promise(resolve => {finish=resolve}), restore() {},
  })
  await once(peer,'message')
  peer.postMessage({id:1,type:'save'})
  peer.postMessage({type:'appearance',theme:'light'})
  peer.postMessage({type:'appearance',theme:'unknown'})
  peer.postMessage({type:'save',id:2})
  assert.deepEqual((await once(peer,'message'))[0],{id:2,error:'The application is busy.'})
  assert.equal(root.dataset.desktopTheme,'light')
  assert.equal(root.style.colorScheme,'light')
  present(finish)(Uint8Array.of(17))
  assert.deepEqual((await once(peer,'message'))[0],{id:1,label:'Test',bytes:Uint8Array.of(17)})
})

test('the control packer wraps unmodified offline Wasm documents in the Desktop bridge', async () => {
  const {packControlApp} = await import('../scripts/desktop-apps/control-app.mjs')
  const {gunzipSync} = await import('node:zlib')
  const {createHash} = await import('node:crypto')
  const html = await readFile(new URL('./fixtures/control-calculator.html', import.meta.url), 'utf8')
  assert.ok(!html.includes('chronologDesktop'))
  const bundle = packControlApp(html)
  const source = gunzipSync(Buffer.from(bundle.data, 'base64')).toString()
  assert.equal(createHash('sha256').update(source).digest('hex'), bundle.digest)
  assert.ok(source.endsWith(html))
  assert.ok(source.indexOf("default-src 'none'") < source.indexOf('<script>'))
  assert.match(source, /createControlSurface/)
  assert.throws(() => packControlApp(' '), /self-contained/)
})
