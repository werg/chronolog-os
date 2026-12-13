// SPDX-License-Identifier: MIT
// Pass a Playwright Page on a fresh Desktop with the Private scope selected.
// This check only opens private windows. It needs no signed-in test account.
import assert from 'node:assert/strict'
import {inflateSync} from 'node:zlib'

export async function checkWindows(page, screenshot) {
  const panel = page.locator('#local-app-group')
  await page.locator('#open-qt').waitFor({state:'attached'})
  if (!await panel.evaluate(el => el.open)) await panel.locator('summary').click()
  const launch = id => page.locator('#open-' + id).click()
  const local = page.locator('[data-win-kind="local-app"].local')
  const timings = {}
  let start = performance.now()
  await launch('qt')
  const qt = page.frameLocator('iframe[title="Qt Robot Arm"]')
  await qt.locator('#loading[hidden]').waitFor({state:'attached'})
  await qt.locator('canvas').first().waitFor()
  timings.qtReadyMs = Math.round(performance.now() - start)
  const first = await page.locator('iframe[title="Qt Robot Arm"]').elementHandle()
  await launch('qt')
  assert.equal(await local.count(), 1)
  assert.ok(await first.evaluate(el => el.isConnected))
  await page.locator('#expand-deck').click()
  if (screenshot) await page.screenshot({path:screenshot})

  start = performance.now()
  assert.equal(await page.locator('#puzzle-launchers button').count(),39)
  await launch('fifteen')
  const puzzles = page.frameLocator('iframe[title="Fifteen"]')
  const canvas = puzzles.locator('#puzzlecanvas')
  await canvas.waitFor()
  timings.libraryReadyMs = Math.round(performance.now() - start)
  const game = page.locator('[data-local-app=fifteen]').first()
  const slider = game.getByRole('slider', {name:'Local history'})
  const status = puzzles.locator('#statusbar')
  const button = step => game.locator('[data-step="' + step + '"]:enabled')
  await button('fork').waitFor()
  const {width, height} = await canvas.boundingBox()
  const tile = (col,row) => canvas.click({position:{x:width*(col+.5)/4, y:height*(row+.5)/4}})
  assert.equal(await status.innerText(), 'Moves: 0')
  await tile(1,2)
  await puzzles.getByText('Moves: 1', {exact:true}).waitFor()
  await button('back').waitFor()
  await tile(3,0)
  assert.equal(await slider.getAttribute('max'), '1')
  await slider.evaluate(el => {el.value = '0'; el.dispatchEvent(new Event('change'))})
  await button('latest').waitFor()
  assert.equal(await status.innerText(), 'Moves: 0')
  await button('latest').click()
  await button('back').waitFor()
  assert.equal(await status.innerText(), 'Moves: 1')
  assert.ok(await first.evaluate(el => el.isConnected))
  assert.equal(await local.locator('[data-action="fork"]').count(), 0)
  while (await local.count()) await local.locator('[data-action="close"]:visible').first().click()
  assert.equal(await first.evaluate(el => el.isConnected), false)
  return timings
}

// Use a fresh browser context with no prior saves. Runs without the host.
export async function checkBuiltin(page, screenshot) {
  const games = page.locator('[data-local-app="fifteen"]')
  const original = games.first()
  const fork = games.nth(1)
  const button = (game, step) => game.locator('[data-step="' + step + '"]:enabled')
  const status = game => game.frameLocator('iframe').locator('#statusbar').innerText()
  async function move(game, col, row) {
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
  const pixels = game => game.frameLocator('iframe').locator('#puzzlecanvas').evaluate(el => el.toDataURL())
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
  await page.evaluate(async id => {
    const databases = await indexedDB.databases()
    const matches = databases.filter(db => db.name.startsWith('chronolog.desktop.checkpoints.v1.'))
    if (matches.length !== 1) throw Error('Run the check with a clean storage partition.')
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open(matches[0].name))
    const tx = db.transaction(['branches','frames'],'readwrite')
    const branch = await read(tx.objectStore('branches').get(id))
    const older = branch.entries[0]
    await read(tx.objectStore('frames').put(new Blob([new Uint8Array(older.size)]), older.id))
    db.close()
  }, id)
  await button(original, 'back').click()
  await original.locator('.local-detail.is-error').waitFor()
  assert.equal(await status(original), 'Moves: 1')
  assert.ok(await pixels(original) === two)
}

// Pass a Playwright Browser. Verify independent Wasm instances without a server.
export async function checkPuzzleCollection(browser) {
  const base = new URL('../../artifacts/desktop/puzzles/', import.meta.url)
  const context = await browser.newContext({offline: true, viewport: {width: 860, height: 660}})
  await context.addInitScript(() => {
    globalThis.changes = 0
    globalThis.chronologDesktop = {connected: true, register: hooks => {globalThis.testHooks = hooks}, changed() { globalThis.changes++ }}
  })
  const errors = [], outbound = []
  context.on('weberror', event => errors.push(event.error().stack))
  context.on('request', request => { if (!request.url().startsWith('file:')) outbound.push(request.url()) })
  const library = await context.newPage()
  function state(bytes) {
    const packed = Buffer.from(bytes)
    const offset = packed.indexOf(10) + 1
    const raw = inflateSync(packed.subarray(offset))
    const length = raw.readUInt32LE()
    const meta = JSON.parse(raw.subarray(4, 4 + length))
    const machine = raw.subarray(4 + length, 4 + length + meta.memory + meta.globals)
    const pixels = raw.subarray(4 + length + meta.memory + meta.globals)
    return {meta, machine, pixels}
  }
  try {
    await library.goto(new URL('index.html', base).href)
    const links = await library.locator('.puzzle-list a').evaluateAll(nodes => nodes.map(node => node.href))
    assert.equal(links.length, 40)
    const results = []
    const retained = await context.newPage()
    const fresh = await context.newPage()
    for (const link of links) {
      await retained.goto(link)
      await retained.waitForFunction(() => globalThis.testHooks)
      const saved = await retained.evaluate(async () => Array.from(await globalThis.testHooks.save()))
      const before = state(saved)
      await fresh.goto(link)
      await fresh.waitForFunction(() => globalThis.testHooks)
      const reopened = await fresh.evaluate(async bytes => {
        await globalThis.testHooks.restore(Uint8Array.from(bytes))
        return Array.from(await globalThis.testHooks.save())
      }, saved)
      const after = state(reopened)
      assert.ok(before.machine.equals(after.machine), new URL(link).pathname + ' machine state')
      assert.ok(before.pixels.equals(after.pixels), new URL(link).pathname + ' drawing state')
      assert.equal(before.meta.display.desc, after.meta.display.desc)
      assert.equal(await retained.evaluate(() => testHooks.observe()),await fresh.evaluate(() => testHooks.observe()),link)
      const action = await retained.evaluate(async () => {
        const previous = testHooks.observe()
        testHooks.perform(['menu','new'])
        await Promise.resolve()
        return {changed:previous !== testHooks.observe(), count:globalThis.changes, ...testHooks.describe()}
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
export async function checkActionHistory(page, screenshot) {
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
  const {planAction,reconstruct,tilePath} = await import(new URL('app-actions.mjs',directory))
  const {fingerprint} = await import(new URL('app-saves.mjs',directory))
  const encode = obj => new TextEncoder().encode(JSON.stringify(obj))
  const base = {active:0,version:1,documents:[{text:'A'.repeat(500),cursor:500,anchor:500,modified:true}]}
  const typed = structuredClone(base)
  typed.documents[0].text += '🌱'
  typed.documents[0].cursor++
  typed.documents[0].anchor++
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
  history[2].action.verdict = 'fallback'
  assert.equal(tilePath(history,2),null)
}

// Exercise the global observation timeline without modifying any shared topics.
export async function checkMachine(page, prefix) {
  const shot = async name => { if (prefix) await page.screenshot({path:prefix+'-'+name+'.png'}) }
  const stat = name => page.locator('#stat-'+name).innerText()
  const toggle = page.locator('#site-nav [data-theme-toggle]')
  await page.locator('#show-machine:enabled').waitFor()
  assert.match(await page.locator('.hero-copy h2').innerText(),/UNIX/)
  assert.ok(Number(await stat('peers')) >= 1)
  await page.emulateMedia({colorScheme:'light'})
  await shot('light')
  await toggle.click()
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark')
  await shot('dark')
  await page.reload()
  await page.locator('#show-machine:enabled').waitFor()
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark')
  await page.locator('#watch-history').click()
  const game = page.locator('[data-local-app=fifteen]').first()
  await game.locator('[data-verdict=matched]').nth(2).waitFor()
  assert.equal(await stat('saves'),'4')
  const board = game.frameLocator('iframe').locator('#puzzlecanvas')
  const raw = await board.evaluate(el=>el.toDataURL())
  const theme = game.frameLocator('iframe').locator('html')
  assert.equal(await theme.getAttribute('data-desktop-theme'),'dark')
  await shot('board')
  const count = await stat('moments')
  await page.locator('#topbar [data-theme-toggle]').click()
  await game.frameLocator('iframe').locator('html[data-desktop-theme=light]').waitFor()
  assert.equal(await stat('saves'),'4')
  assert.ok(await board.evaluate(el=>el.toDataURL()) === raw)
  await shot('board-light')
  await page.locator('#topbar [data-theme-toggle]').click()
  await page.locator('#open-machine').click()
  const dialog = page.locator('#machine-history')
  await dialog.waitFor()
  assert.ok(Number(count) >= 5)
  const historic = dialog.frameLocator('iframe[title="Historical board"]')
  await historic.getByText('Moves: 3',{exact:true}).waitFor()
  await page.locator('#machine-prev').click()
  await historic.getByText('Moves: 2',{exact:true}).waitFor()
  assert.equal(await game.frameLocator('iframe').locator('#statusbar').innerText(),'Moves: 3')
  await shot('history')
  await page.locator('#machine-fork').click()
  const fork = page.locator('[data-local-app=fifteen]').nth(1)
  await fork.locator('[data-step=fork]:enabled').waitFor()
  assert.equal(await fork.frameLocator('iframe').locator('#statusbar').innerText(),'Moves: 2')
  await page.locator('#open-machine').click()
  await historic.getByText('Moves: 2',{exact:true}).waitFor()
  await shot('fork')
  await page.locator('#machine-play').click()
  await page.locator('#machine-live').click()
  assert.equal(await page.locator('#machine-slider').inputValue(),await page.locator('#machine-slider').getAttribute('max'))
  await page.locator('#machine-close').click()
  await page.setViewportSize({width:390,height:840})
  await page.locator('#show-machine').click()
  await shot('mobile')
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true)
  await page.keyboard.press('Escape')
}

// Two independently signed-in pages in a clean room, with Shared selected.
export async function checkSharedGui(a,b,screenshot) {
  const game = page => page.locator('[data-shared-app=fifteen]').first()
  const board = win => win.frameLocator('iframe[title=Fifteen]')
  const expectMoves = (win,n) => board(win).getByText('Moves: '+n,{exact:true}).waitFor()
  const slide = async (page,col,row) => {
    const canvas = board(game(page)).locator('#puzzlecanvas')
    const {width,height} = await canvas.boundingBox()
    await canvas.click({position:{x:width*(col+.5)/4,y:height*(row+.5)/4}})
  }
  await a.locator('#open-fifteen').click()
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
