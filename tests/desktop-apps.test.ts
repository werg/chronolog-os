import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { buildApp } from '../scripts/desktop-apps/build.ts'
import { tempDir } from './temp-dir.ts'
import { present } from './present.ts'

test('an incomplete app build preserves the previous entry', async t => {
  const root = tempDir(t, 'desktop-test-')
  await mkdir(join(root,'puzzles'))
  await writeFile(join(root,'puzzles/index.html'),'original')
  await assert.rejects(buildApp(root,'puzzles',async (staging: string) => {
    await mkdir(join(staging,'puzzles'))
    await writeFile(join(staging,'puzzles/index.html'),'')
  }),/Missing application entry/)
  assert.equal(await readFile(join(root,'puzzles/index.html'),'utf8'),'original')
})

interface DesktopBridgeGlobal {
  register(adapter: unknown): void
  kernel(request: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>
}

interface FakeElement {
  tagName: string
  hidden: boolean
  children: unknown[]
  attrs: Record<string, string>
  style: Record<string, string>
  dataset?: Record<string, string>
  getAttribute(k: string): string | null
  setAttribute(k: string, v: unknown): void
  append(...nodes: unknown[]): void
}

// The document the bridge labels and speaks through (bridge.ts label() and announce()).
function fakeDocument() {
  const element = (tagName: string): FakeElement => ({ tagName, hidden: false, children: [], attrs: {}, style: {}, getAttribute(k: string) { return this.attrs[k] ?? null },
    setAttribute(k: string, v: unknown) { this.attrs[k] = String(v) }, append(...nodes: unknown[]) { this.children.push(...nodes) } })
  return { title: 'Test', readyState: 'complete', documentElement: Object.assign(element('HTML'), { dataset: {}, style: {} }),
    head: null, body: element('BODY'), querySelector: () => ({}), createElement: element }
}

test('desktop bridge copies the selected view and survives a rejected restore', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.ts')
  const { runInNewContext } = await import('node:vm')
  const config = { protocol:'chronolog-desktop/1', branch:'branch', token:'nonce', origin:'https://desktop.example' }
  const window: { name: string, chronologDesktop?: DesktopBridgeGlobal } = {name:JSON.stringify(config)}
  let sent: MessagePort | undefined
  const parent = {postMessage(message: { token?: string }, origin: string, ports: MessagePort[]) {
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
  const bridge = present(window.chronologDesktop)
  const heap = new Uint8Array([9, 2, 3, 8])
  const adapter = {
    manual:true, label:() => 'Turn 1', save:() => heap.subarray(1,3),
    restore(bytes: Uint8Array) {
      if (bytes.length !== 2) throw Error('Wrong length')
      heap.set(bytes, 1)
    },
  }
  bridge.register(adapter)
  assert.throws(() => bridge.register(adapter), /duplicate/)
  assert.deepEqual((await once(peer,'message'))[0], {type:'ready',manual:true,mode:'state'})
  async function send(id: number, type: string, bytes?: Uint8Array) {
    peer.postMessage({id, type, bytes})
    return (await once(peer,'message'))[0]
  }
  assert.deepEqual(await send(1,'save'), {id:1,label:'Turn 1',bytes:Uint8Array.of(2,3)})
  assert.deepEqual(await send(2,'restore',Uint8Array.of(4)), {id:2,error:'Wrong length'})
  assert.deepEqual([...heap], [9,2,3,8])
  assert.deepEqual(await send(3,'restore',Uint8Array.of(4,5)), {id:3,restored:true})
  assert.deepEqual([...heap], [9,4,5,8])
})

test('a restore that merged local edits is acknowledged and then asks for a save', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.ts')
  const { runInNewContext } = await import('node:vm')
  const window: { name: string, chronologDesktop?: { register(adapter: unknown): void } } = {name:JSON.stringify({ protocol:'chronolog-desktop/1', branch:'b', token:'t', origin:'https://desktop.example' })}
  let sent: MessagePort | undefined
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent:{postMessage(_message: unknown, _origin: string, [port]: MessagePort[]) { sent = port }}, MessageChannel, Uint8Array, clearTimeout, setTimeout,
    location:{pathname:'/'}, addEventListener() {}, document: fakeDocument(),
  })
  const peer = present(sent)
  t.after(() => peer.close())
  await once(peer, 'message')
  let finish: ((bytes: Uint8Array) => void) | undefined
  present(window.chronologDesktop).register({ save:() => new Promise(resolve => { finish = resolve }), restore:() => ({ localChanges:true }) })
  await once(peer, 'message')
  peer.postMessage({ type:'restore', id:1 })
  assert.deepEqual((await once(peer, 'message'))[0], { id:1, restored:true })
  assert.equal((await once(peer, 'message'))[0].type, 'changed')
  // A second save while one is in flight is refused, and the first still delivers its bytes
  peer.postMessage({ type:'save', id:2 })
  peer.postMessage({ type:'save', id:3 })
  assert.deepEqual((await once(peer, 'message'))[0], { id:3, error:'The application is busy.' })
  present(finish)(Uint8Array.of(17))
  assert.deepEqual((await once(peer, 'message'))[0], { id:2, label:'Test', bytes:Uint8Array.of(17) })
})

test('each save of a quick series has the picture of its own state, and an unchanged state is drawn once', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.ts')
  const { runInNewContext } = await import('node:vm')
  for (const observed of [true, false]) {
    const window: { name: string, chronologDesktop?: DesktopBridgeGlobal } = {name:JSON.stringify({ protocol:'chronolog-desktop/1', branch:'b', token:'t', origin:'https://desktop.example' })}
    let sent: MessagePort | undefined
    runInNewContext('(' + installDesktopBridge + ')()', {
      window, parent:{postMessage(_message: unknown, _origin: string, [port]: MessagePort[]) { sent = port }}, MessageChannel, Uint8Array, clearTimeout, setTimeout, TextEncoder, crypto,
      location:{pathname:'/'}, addEventListener() {}, document: fakeDocument(),
    })
    const peer = present(sent)
    t.after(() => peer.close())
    await once(peer, 'message')
    let state = 1, drawn = 0, id = 0
    present(window.chronologDesktop).register({
      save:() => Uint8Array.of(state), restore() {},
      ...(observed && { observe:() => String(state) }),
      preview:() => { drawn++; return { bytes:Uint8Array.of(state), mediaType:'image/webp' } },
    })
    await once(peer, 'message')
    const picture = async () => {
      peer.postMessage({ type:'save', id:++id })
      return (await once(peer, 'message'))[0].preview
    }
    assert.deepEqual(await picture(), { bytes:Uint8Array.of(1), mediaType:'image/webp' })
    assert.deepEqual(await picture(), { bytes:Uint8Array.of(1), mediaType:'image/webp' })
    assert.equal(drawn, observed ? 1 : 2, 'a state that cannot be observed is always drawn')
    state = 2
    assert.deepEqual(await picture(), { bytes:Uint8Array.of(2), mediaType:'image/webp' })
  }
})

test('a notebook sends kernel runs through the bridge and gets the reply, the refusal or an abort', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.ts')
  const { runInNewContext } = await import('node:vm')
  const config = { protocol:'chronolog-desktop/1', branch:'branch', token:'nonce', origin:'https://desktop.example' }
  const window: { name: string, chronologDesktop?: DesktopBridgeGlobal } = {name:JSON.stringify(config)}
   // the bridge's port, set when it posts to its parent
  let sent: MessagePort | undefined
  const parent = {postMessage(_message: unknown, _origin: string, ports: MessagePort[]) { sent = ports[0] }}
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent, MessageChannel, Uint8Array, clearTimeout, setTimeout,
    location:{pathname:'/'}, addEventListener() {}, document: fakeDocument(),
  })
  const peer = present(sent)
  t.after(() => peer.close())
  assert.equal((await once(peer, 'message'))[0].type, 'label', 'the bridge first names the window')
  const bridge = present(window.chronologDesktop)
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
  const refused = await stale.then(() => null, (error: { code?: string, head?: { step: number } }) => error)
  assert.equal(refused?.code, 'kernel:stale', 'a refusal keeps its code')
  assert.equal(refused?.head?.step, 4)

  const stop = new AbortController()
  bridge.kernel(request, { signal:stop.signal }).catch(() => {})
  const third = (await once(peer, 'message'))[0]
  stop.abort()
  assert.deepEqual((await once(peer, 'message'))[0], { type:'kernel-abort', id:third.id })
})

test('fresh Wasm checkpoint grows memory and restores mutable globals only after validation', async () => {
  const {exposeWasmGlobals, wasmCheckpoint} = await import('../scripts/desktop-apps/emport/wasm.ts')
  // One page, a mutable i32 and i64, and only memory exported in the input.
  const source = Buffer.from('0061736d010000000503010001060b027f0141000b7e0142000b070a01066d656d6f72790200','hex')
  const {binary, globals} = exposeWasmGlobals(source)
  assert.deepEqual(globals.map((entry) => entry[1]), ['i32','i64'])
  const mod = new WebAssembly.Module(binary)
  const make = () => {
    // Globals are read by computed names, so the exports are open
    const ex = new WebAssembly.Instance(mod).exports as { memory: WebAssembly.Memory } & Record<string, WebAssembly.Global | WebAssembly.Memory>
    let view: Uint8Array | undefined
    function refresh() { view = new Uint8Array(ex.memory.buffer) }
    refresh()
    return {ex, reader:() => view, api:wasmCheckpoint(ex.memory, ex as unknown as Record<string, WebAssembly.Global>, globals as unknown as Parameters<typeof wasmCheckpoint>[2], refresh)}
  }
  const first = make(), next = make()
  first.ex.memory.grow(1)
  new Uint8Array(first.ex.memory.buffer)[65536] = 77
  const g0 = present(present(globals[0])[0]), g1 = present(present(globals[1])[0])
  ;(first.ex[g0] as WebAssembly.Global).value = -3
  ;(first.ex[g1] as WebAssembly.Global).value = 123456789012345678n
  const snapshot = first.api.save()
  ;(first.ex[g0] as WebAssembly.Global).value = 55
  new Uint8Array(first.ex.memory.buffer)[65536] = 0
  assert.throws(() => next.api.restore(snapshot.memory, snapshot.globals.slice(1)), /Invalid Wasm/)
  assert.equal(next.ex.memory.buffer.byteLength,65536)
  assert.equal((next.ex[g0] as WebAssembly.Global).value,0)
  next.api.restore(snapshot.memory,snapshot.globals)
  assert.equal(present(next.reader())[65536],77)
  assert.equal((next.ex[g0] as WebAssembly.Global).value,-3)
  assert.equal((next.ex[g1] as WebAssembly.Global).value,123456789012345678n)
  assert.deepEqual(next.api.save(),snapshot)
})

test('settled observations verify compact commands and reject divergence or unfinished input', async t => {
  const { installDesktopBridge } = await import('../scripts/desktop-apps/bridge.ts')
  const { runInNewContext } = await import('node:vm')
  const config = {protocol:'chronolog-desktop/1', branch:'demo', token:'test', origin:'https://demo.example'}
  let sent: MessagePort | undefined
  let joint = 0, probes = 0, id = 0
  const window: { name: string, chronologDesktop?: DesktopBridgeGlobal } = {name:JSON.stringify(config)}
  const listeners = new Map<string, () => void>()
  runInNewContext('(' + installDesktopBridge + ')()', {
    window, parent:{postMessage(_msg: unknown,_origin: string,[port]: MessagePort[]) { sent=port }},
    MessageChannel, Uint8Array, clearTimeout, setTimeout, TextEncoder, crypto,
    location:{pathname:'/'}, addEventListener(type: string, handle: () => void) { listeners.set(type,handle) }, document: fakeDocument(),
  })
  const peer = present(sent)
  t.after(() => peer.close())
  assert.equal((await once(peer, 'message'))[0].type, 'label', 'the bridge first names the window')
  present(window.chronologDesktop).register({
    observe:() => ++probes === 1 ? 'moving' : String(joint),
    describe:() => ({summary:'Set angle',command:['set',joint],scope:'Angle'}),
    label:() => 'Demo', save:() => Uint8Array.of(joint), restore:(bytes: Uint8Array) => {joint=present(bytes[0])},
    perform:([,n]: [string, number]) => {joint=n},
  })
  await once(peer,'message')
  async function send(type: string, args: Record<string, unknown> = {}) {
    peer.postMessage({id:++id,type,...args})
    return (await once(peer,'message'))[0]
  }
  const {action} = await send('save')
  assert.equal(probes,3)
  assert.deepEqual(action.command,['set',0])
  assert.equal(action.observed,'5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9')
  assert.match((await send('perform',{command:['set',1],expected:action.observed})).error,/different result/)
  assert.equal((await send('perform',{command:action.command,expected:action.observed})).observed, action.observed)
  present(listeners.get('compositionstart'))()
  assert.match((await send('save')).error,/Finish/)
  present(listeners.get('compositionend'))()
  assert.equal((await send('save')).action.observed,action.observed)
})
