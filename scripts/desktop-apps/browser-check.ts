// SPDX-License-Identifier: MIT
// Pass a Playwright Page on a fresh Desktop with the Private scope selected.
// This check only opens private windows. It needs no signed-in test account.
import assert from 'node:assert/strict'
import {inflateSync} from 'node:zlib'

// Minimal structural types for Playwright Page/Browser/Locator passed into these check helpers.
interface PwLocator {
  first: () => PwLocator
  nth: (index: number) => PwLocator
  locator: (selector: string) => PwLocator
  frameLocator: (selector: string) => PwLocator
  getByText: (text: string | RegExp, options?: { exact?: boolean }) => PwLocator
  filter: (options: { hasText?: string | RegExp }) => PwLocator
  click: (options?: { position?: { x: number, y: number } }) => Promise<void>
  waitFor: () => Promise<void>
  count: () => Promise<number>
  innerText: () => Promise<string>
  allTextContents: () => Promise<string[]>
  boundingBox: () => Promise<{ width: number, height: number }>
  getAttribute: (name: string) => Promise<string | null>
  isVisible: () => Promise<boolean>
  evaluate: <R>(fn: (el: HTMLCanvasElement) => R) => Promise<R>
  evaluateAll: <R>(fn: (els: HTMLAnchorElement[]) => R) => Promise<R>
}
interface PwContext {
  grantPermissions: (permissions: string[], options?: { origin?: string }) => Promise<void>
  on: (event: string, handler: (arg: { error: () => { stack: string }, url: () => string }) => void) => void
  newPage: (options?: { viewport?: { width: number, height: number } }) => Promise<PwPage>
  browser: () => PwBrowser
  close: () => Promise<void>
}
interface PwPage {
  locator: (selector: string) => PwLocator
  frameLocator: (selector: string) => PwLocator
  waitForFunction: <R>(fn: () => R) => Promise<R>
  screenshot: (options: { path: string }) => Promise<void>
  reload: () => Promise<void>
  goto: (url: string) => Promise<void>
  url: () => string
  context: () => PwContext
  close: () => Promise<void>
  evaluate: <R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A) => Promise<R>
}
interface PwBrowser {
  newContext: (options?: { offline?: boolean, viewport?: { width: number, height: number } }) => Promise<PwContext>
  newPage: (options?: { viewport?: { width: number, height: number } }) => Promise<PwPage>
}
type TestHooks = {
  save: () => Uint8Array | Promise<Uint8Array>
  restore: (bytes: Uint8Array) => void | Promise<void>
  observe: () => string
  perform: (cmd: unknown[]) => void
  describe: () => Record<string, unknown>
}
type TestGlobal = typeof globalThis & {
  changes?: number
  testHooks?: TestHooks
  chronologDesktop?: { connected: boolean, register: (hooks: TestHooks) => void, changed: () => void }
}

export async function checkBuiltin(page: PwPage, screenshot?: string) {
  const games = page.locator('[data-local-app="fifteen"]')
  const original = games.first()
  const fork = games.nth(1)
  const button = (game: PwLocator, step: string) => game.locator('[data-step="' + step + '"]:enabled')
  const status = (game: PwLocator) => game.frameLocator('iframe').locator('#statusbar').innerText()
  async function move(game: PwLocator, col: number, row: number) {
    const canvas = game.frameLocator('iframe').locator('#puzzlecanvas')
    const {width, height} = await canvas.boundingBox()
    await canvas.click({position:{x:width*(col+.5)/4, y:height*(row+.5)/4}})
    await button(game, 'back').waitFor()
  }
  await page.waitForFunction(() => !!document.getElementById('try-history')?.onclick)
  await page.locator('#try-history').click()
  await button(original, 'fork').waitFor()
  assert.equal(await status(original), 'Moves: 0')
  await move(original,1,2)
  await button(original, 'back').click()
  await button(original, 'latest').waitFor()
  assert.equal(await status(original), 'Moves: 0')
  await button(original, 'fork').click()
  await button(fork, 'fork').waitFor()
  await move(fork,0,3)
  assert.equal(await status(original), 'Moves: 0')
  await button(original, 'latest').click()
  await button(original, 'back').waitFor()
  assert.equal(await status(original), 'Moves: 1')
  const pixels = (game: PwLocator) => game.frameLocator('iframe').locator('#puzzlecanvas').evaluate(el => el.toDataURL())
  const one = await pixels(original), two = await pixels(fork)
  assert.ok(one !== two)
  if (screenshot) await page.screenshot({path:screenshot})
  await page.reload()
  const copies = page.locator('#app-copies-group')
  await copies.locator('summary').click()
  await copies.locator('[data-resume]').nth(1).waitFor()
  assert.equal(await copies.locator('[data-resume]').count(), 2)
  await copies.locator('[data-resume]').filter({hasText:'fork'}).click()
  await button(original, 'back').waitFor()
  assert.equal(await status(original), 'Moves: 1')
  assert.ok(await pixels(original) === two)

  // In this disposable context, damage only the fork's older point.
  const id = await copies.locator('[data-resume]').filter({hasText:'fork'}).getAttribute('data-resume')
  await page.evaluate(async (id: string | null) => {
    const databases = await indexedDB.databases()
    const matches = databases.filter(db => db.name?.startsWith('chronolog.desktop.checkpoints.v1.'))
    if (matches.length !== 1) throw Error('Run the check with a clean storage partition.')
    const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const firstDb = matches[0]
    if (!firstDb?.name) throw Error('Missing database name.')
    const db = await read(indexedDB.open(firstDb.name)) as IDBDatabase
    const tx = db.transaction(['branches','frames'],'readwrite')
    const branch = await read(tx.objectStore('branches').get(id!)) as { entries: { id: string, size: number }[] }
    const older = branch.entries[0]
    if (!older) throw Error('Missing older checkpoint entry.')
    await read(tx.objectStore('frames').put(new Blob([new Uint8Array(older.size)]), older.id))
    db.close()
  }, id)
  await button(original, 'back').click()
  await original.locator('.local-detail.is-error').waitFor()
  assert.equal(await status(original), 'Moves: 1')
  assert.ok(await pixels(original) === two)
}

// Pass a Playwright Browser. Verify independent Wasm instances without a server.
export async function checkPuzzleCollection(browser: PwBrowser) {
  const base = new URL('../../artifacts/desktop/puzzles/', import.meta.url)
  const context = await browser.newContext({offline: true, viewport: {width: 860, height: 660}})
  await (context as unknown as { addInitScript: (fn: () => void) => Promise<void> }).addInitScript(() => {
    const g = globalThis as TestGlobal
    g.changes = 0
    g.chronologDesktop = {connected: true, register: hooks => {g.testHooks = hooks}, changed() { g.changes = (g.changes ?? 0) + 1 }}
  })
  const errors: string[] = [], outbound: string[] = []
  context.on('weberror', event => errors.push(event.error().stack))
  context.on('request', request => { if (!request.url().startsWith('file:')) outbound.push(request.url()) })
  const library = await context.newPage()
  function state(bytes: number[]) {
    const packed = Buffer.from(bytes)
    const offset = packed.indexOf(10) + 1
    const raw = inflateSync(packed.subarray(offset))
    const length = raw.readUInt32LE()
    const meta = JSON.parse(raw.subarray(4, 4 + length).toString('utf8'))
    const machine = raw.subarray(4 + length, 4 + length + meta.memory + meta.globals)
    const pixels = raw.subarray(4 + length + meta.memory + meta.globals)
    return {meta, machine, pixels}
  }
  try {
    await library.goto(new URL('index.html', base).href)
    const links = await library.locator('.puzzle-list a').evaluateAll(nodes => nodes.map(node => node.href))
    assert.equal(links.length, 40)
    const results: [string | undefined, number, number][] = []
    const retained = await context.newPage()
    const fresh = await context.newPage()
    for (const link of links) {
      await retained.goto(link)
      await retained.waitForFunction(() => (globalThis as TestGlobal).testHooks)
      const saved = await retained.evaluate(async () => Array.from(await (globalThis as TestGlobal).testHooks!.save()))
      const before = state(saved)
      await fresh.goto(link)
      await fresh.waitForFunction(() => (globalThis as TestGlobal).testHooks)
      const reopened = await fresh.evaluate(async (bytes: number[]) => {
        await (globalThis as TestGlobal).testHooks!.restore(Uint8Array.from(bytes))
        return Array.from(await (globalThis as TestGlobal).testHooks!.save())
      }, saved)
      const after = state(reopened)
      assert.ok(before.machine.equals(after.machine), new URL(link).pathname + ' machine state')
      assert.ok(before.pixels.equals(after.pixels), new URL(link).pathname + ' drawing state')
      assert.equal(before.meta.display.desc, after.meta.display.desc)
      assert.equal(await retained.evaluate(() => (globalThis as TestGlobal).testHooks!.observe()),await fresh.evaluate(() => (globalThis as TestGlobal).testHooks!.observe()),link)
      const action = await retained.evaluate(async () => {
        const g = globalThis as TestGlobal
        const hooks = g.testHooks!
        const previous = hooks.observe()
        hooks.perform(['menu','new'])
        await Promise.resolve()
        return { changed: previous !== hooks.observe(), count: g.changes, ...(hooks.describe() as { summary?: string; command?: unknown }) }
      })
      assert.equal(action.changed,true,link)
      assert.equal(action.count,1,link)
      assert.equal(action.summary,'Start a new game',link)
      assert.deepEqual(action.command,['menu','new'],link)
      results.push([new URL(link).pathname.split('/').pop(), saved.length, before.meta.display.surfaces.length])
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(outbound, [])
    console.log(`All ${results.length} puzzles saved and restored initial state in fresh offline pages.`)
    console.log(`Checkpoint size ${Math.min(...results.map(row => row[1]))}–${Math.max(...results.map(row => row[1]))} bytes. Blitter cases ${results.filter(row => row[2] > 2).map(row => row[0]).join(', ')}.`)
  } finally { await context.close() }
}

// Requires a fresh Desktop context. Exercise the real Wasm action path and
// replay the resulting URL in another browser partition with empty IndexedDB.
export async function checkActionHistory(page: PwPage, screenshot?: string) {
  const games = page.locator('[data-local-app="fifteen"]')
  const game = games.first()
  const board = game.frameLocator('iframe[title="Fifteen"]')
  const journal = game.locator('.action-journal')
  const steps = journal.locator('.journal-line')
  await page.context().grantPermissions(['clipboard-write','clipboard-read'], {origin:new URL(page.url()).origin})
  await page.locator('#watch-history').click()
  await journal.locator('[data-verdict=matched]').nth(2).waitFor()
  await journal.getByText(/Successor checks · Undo a move · Redo a move · Refuse an invalid tile/).waitFor()
  assert.deepEqual(await steps.locator('b').allTextContents(), [
    'Opened Fifteen','Slide 9 left','Slide 13 down','Slide 11 down',
  ])
  assert.equal(await board.locator('#statusbar').innerText(),'Moves: 3')
  assert.match(await steps.nth(1).innerText(),/11 B/)
  if (screenshot) await page.screenshot({path:screenshot})
  await journal.locator('.journal-play').click()
  await game.frameLocator('iframe[title="Replaying Fifteen"]').getByText('Moves: 1',{exact:true}).waitFor()
  await journal.locator('.journal-play').click()
  await game.locator('[data-step=back]:enabled').waitFor()
  assert.equal(await board.locator('#statusbar').innerText(),'Moves: 3')
  await steps.nth(1).click()
  await game.locator('[data-step=latest]:enabled').waitFor()
  assert.equal(await board.locator('#statusbar').innerText(),'Moves: 1')
  await journal.locator('.journal-link').click()
  await journal.getByText('Copied ✓',{exact:true}).waitFor()
  const url = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(new URL(url).hash, '#fifteen=9')
  assert.equal(new URL(url).search, '?demo=replay')
  const other = await page.context().browser().newPage({viewport:{width:1440,height:940}})
  try {
    await other.goto(url)
    await other.locator('.journal-line[data-verdict=matched]').waitFor()
    assert.equal(await other.frameLocator('iframe[title="Fifteen"]').locator('#statusbar').innerText(),'Moves: 1')
    assert.equal(await other.locator('.journal-line').count(),2)
  } finally { await other.close() }
  await game.locator('[data-step=fork]').click()
  await games.nth(1).locator('[data-step=fork]:enabled').waitFor()
  assert.equal(await games.nth(1).frameLocator('iframe[title="Fifteen"]').locator('#statusbar').innerText(),'Moves: 1')
}

// Exercise the actual template modules from the adjacent Tendriller checkout.
export async function checkProjectEdits(directory = new URL('../../../tendriller/docs/tutorial/templates/desktop/',import.meta.url)) {
  const {planAction,reconstruct,tilePath} = await import(new URL('app-actions.mjs',directory).href)
  const {fingerprint} = await import(new URL('app-saves.mjs',directory).href)
  const encode = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj))
  const base = {active:0,version:1,documents:[{text:'A'.repeat(500),cursor:500,anchor:500,modified:true}]}
  const typed = structuredClone(base)
  const doc = typed.documents[0]
  assert.ok(doc)
  doc.text += '🌱'
  doc.cursor++
  doc.anchor++
  const before = encode(base), after = encode(typed)
  const edit = await planAction({project:'json'}, null,'Document',after,before,async () => before)
  assert.equal(edit.summary,'Insert 1 character')
  assert.equal(edit.verdict,'exact')
  assert.equal(edit.command[0],'fields')
  assert.deepEqual(await reconstruct(before,edit.command,await fingerprint(after)),after)
  await assert.rejects(reconstruct(before,edit.command,await fingerprint(before)),/did not match/)
  const corrupted = ['fields',[['set',['unknown'],1]]]
  await assert.rejects(reconstruct(before,corrupted,await fingerprint(before)),/Unknown project field/)
  const unavailable = await planAction({project:'json'},null,'Document',after,before,async () => { throw Error('evicted') })
  assert.equal(unavailable.verdict,'saved')
  const history = [{id:'root',action:{start:[]}}, {id:'a',parent:'root',action:{verdict:'matched',command:['slide',9]}},
    {id:'b',parent:'root',action:{verdict:'matched',command:['slide',5]}}]
  assert.deepEqual(tilePath(history,2),[5])
  assert.ok(history[2])
  history[2].action.verdict = 'fallback'
  assert.equal(tilePath(history,2),null)
}

// Two independently signed-in pages in a clean room, with Shared selected.
export async function checkSharedGui(a: PwPage, b: PwPage, screenshot?: string) {
  const game = (page: PwPage) => page.locator('[data-shared-app=fifteen]').first()
  const board = (win: PwPage | PwLocator) => win.frameLocator('iframe[title=Fifteen]')
  const expectMoves = (win: PwPage | PwLocator, n: number) => board(win).getByText('Moves: '+n,{exact:true}).waitFor()
  const slide = async (page: PwPage, col: number, row: number) => {
    const canvas = board(game(page)).locator('#puzzlecanvas')
    const {width,height} = await canvas.boundingBox()
    await canvas.click({position:{x:width*(col+.5)/4,y:height*(row+.5)/4}})
  }
  // Fifteen opens from the Puzzles picker in the app drawer
  if (!(await a.locator('#sidebar').isVisible())) await a.locator('#dock-toggle').click()
  await a.locator('#open-puzzles').click()
  await a.locator('.puzzle-picker [data-puzzle=fifteen]').click()
  for (const page of [a,b]) await game(page).locator('[data-step=fork]:enabled').waitFor()
  await slide(a,1,2)
  await expectMoves(game(b),1)
  await slide(b,1,3)
  await expectMoves(game(a),2)
  if (screenshot) await a.screenshot({path:screenshot})
  await game(a).locator('[data-step=fork]:enabled').click()
  await expectMoves(b.locator('[data-shared-app=fifteen]').nth(1),2)
  await b.reload()
  await expectMoves(game(b),2)
}
