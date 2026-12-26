// SPDX-License-Identifier: MIT
// Commutation profile driver for a packed Portable Puzzles document. Run it
// through profile.mjs from the OS checkout with a sibling Tendriller checkout:
//
//   desktop=../tendriller/docs/tutorial/templates/desktop
//   node scripts/desktop-apps/profile.mjs scripts/desktop-apps/profile-puzzle.mjs \
//     "$desktop/fifteen.json" ../tendriller --samples 24 --out "$desktop/fifteen-profile.json"
//
// Each instance is a fresh headless Chromium page of the packed document. The
// page's own checkpoint adapter restores, performs and saves, as it does in a
// Desktop frame. The observation is the SHA-256 of its settled canonical save,
// so the follow-ups Undo and Redo can expose a different move history.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { replayableProcess } from '../../packages/wasm-os/src/interaction.ts'

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

interface ProfileAdapter {
  save: () => Uint8Array | Promise<Uint8Array>
  restore: (bytes: Uint8Array) => unknown | Promise<unknown>
  observe: () => string | Promise<string>
  perform: (command: unknown) => unknown | Promise<unknown>
}
type ProfileWindow = Window & {
  chronologDesktop?: { connected: boolean, branchId: string, changed: () => void, register: (api: ProfileAdapter) => void }
  profileAdapter?: ProfileAdapter
}
interface PwProfilePage {
  addInitScript: (fn: () => void) => Promise<void>
  route: (url: string, handler: (route: { fulfill: (opts: { contentType: string, body: string }) => void }) => void) => Promise<void>
  goto: (url: string, opts: { waitUntil: string }) => Promise<void>
  waitForFunction: (fn: () => boolean, arg: null, opts: { timeout: number }) => Promise<void>
  evaluate: <R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A) => Promise<R>
  close: () => Promise<void>
}

// Input classes per game. Commands are the puzzle interpreter's own.
const games: Record<string, {
  classes: { name: string, when: (string | null)[], args?: string[] }[]
  generate: (index: number, rand: (n: number) => number) => (string | number)[]
}> = {
  Fifteen: {
    classes: [
      { name:'Slide', when:['slide', null], args:['tile'] },
      { name:'Undo', when:['menu', 'undo'] },
      { name:'Redo', when:['menu', 'redo'] },
      { name:'Restart', when:['menu', 'restart'] },
    ],
    generate: (index: number, rand: (n: number) => number) => index ? (index === 1 ? ['menu', 'undo'] : index === 2 ? ['menu', 'redo'] : ['menu', 'restart'])
      : ['slide', 1 + rand(15)],
  },
}

export async function driver([asset, tendriller = resolve(import.meta.dirname, '../../../tendriller'), game = 'Fifteen']: string[]) {
  const vocabulary = games[game]
  if (!asset || !vocabulary) throw Error('Expected a packed puzzle asset, a Tendriller checkout and one of ' + Object.keys(games))
  const pack = JSON.parse(await readFile(asset, 'utf8'))
  const parts = await Promise.all(Array.from({ length:pack.parts ?? 0 }, (_, i) =>
    readFile(join(dirname(asset), asset.replace(/^.*\//, '').replace(/\.json$/, '') + '-' + i + '.json'), 'utf8')
      .then(text => JSON.parse(text).data)))
  const html = gunzipSync(Buffer.from(pack.parts ? parts.join('') : pack.data, 'base64'))
  if (sha256(html) !== pack.digest) throw Error('The packed document failed its integrity check.')
  const { chromium } = await import(pathToFileURL(join(tendriller, 'node_modules/playwright/index.mjs')).href)
  const browser = await chromium.launch()
  const build = pack.digest
  const origin = 'https://profile.invalid/'
  const document = html.toString('utf8')
  // Wait for the adapter's observation to stop changing, as the Desktop bridge does.
  const settle = async (page: PwProfilePage) => sha256(await page.evaluate(async () => {
    let previous: string | undefined
    for (let i = 0; i < 16; i++) {
      const value = String(await (window as unknown as ProfileWindow).profileAdapter!.observe())
      if (value === previous) return value
      previous = value
      await new Promise(done => setTimeout(done, 55))
    }
    throw Error('The application is still changing.')
  }))
  const boundary = (cost: number) => ({ rest:true, effects:[], cost })
  // A fresh page of the document. A stand-in for the Desktop bridge receives
  // the adapter the document registers.
  async function load(): Promise<PwProfilePage> {
    const page: PwProfilePage = await browser.newPage()
    try {
      await page.addInitScript(() => {
        const w = window as unknown as ProfileWindow
        w.chronologDesktop = { connected:true, branchId:'profile', changed() {},
          register(api) { w.profileAdapter = api } }
      })
      // An https origin is a secure context, like the Desktop page.
      await page.route(origin, route => route.fulfill({ contentType:'text/html', body:document }))
      await page.goto(origin, { waitUntil:'load' })
      await page.waitForFunction(() => !!(window as unknown as ProfileWindow).profileAdapter, null, { timeout:60_000 })
      return page
    } catch (error) { await page.close(); throw error }
  }
  const save = async (page: PwProfilePage) => Uint8Array.from(await page.evaluate(async () => Array.from(await (window as unknown as ProfileWindow).profileAdapter!.save())))
  const process = replayableProcess({
    build, surface:'Application observation', discover:() => [['menu', 'undo'], ['menu', 'redo']],
    async open() {
      const page = await load()
      let observed!: string
      return {
        async restore(bytes: Uint8Array) {
          await page.evaluate(async (b: number[]) => (window as unknown as ProfileWindow).profileAdapter!.restore(Uint8Array.from(b)), Array.from(bytes))
          observed = await settle(page)
          return boundary(0)
        },
        async apply(command: unknown) {
          await page.evaluate((c: unknown) => (window as unknown as ProfileWindow).profileAdapter!.perform(c), command)
          observed = await settle(page)
          return boundary(1)
        },
        observe: () => observed,
        checkpoint: () => save(page),
        close: () => page.close(),
      }
    },
  })
  // The start checkpoint is the game the document opens with.
  const page = await load()
  let state!: Uint8Array
  try {
    await settle(page)
    state = await save(page)
  } finally { await page.close() }
  return {
    process, build, start:{ build, state }, ...vocabulary,
    close: () => browser.close(),
  }
}
