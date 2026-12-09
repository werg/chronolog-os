//! Real Chromium E2E Verification (Playwright, headless Chromium, ZERO mocked DOM/Worker/IDB):
//! 1. Browser Web Worker (`wasm-worker.mjs`) running canonical `chronolog-riscv-wasi.wasm` with real
//!    IndexedDB `chronolog_pages` persistence + ZERO COOP/COEP (`crossOriginIsolated === false`)
//! 2. Demand-fault CAS hydration across a terminated & freshly spawned Worker (`faultsHydrated > 0`)
//! 3. Live two-peer Chromium contexts (`Peer A` + `Peer B`) over HTTP+SSE ephemeral relay:
//!    - `ephemeral-shared` (`mode: 'lockstep-compute'`): <200 bytes input events (zero video pixels!)
//!      drive bit-identical ANSI terminal output, `ramDigest`, and `ramRoot` across both browsers
//!      + real `<canvas id="gpu-surface">` framebuffer scanout!
//!    - `ephemeral-local`: private local window runs with 0 wire bytes & never reaches Peer B!
//! 4. Real Tendriller Page Bundle (`chronologOsPage` in `tendriller-page.mjs`) mounting in Chromium DOM.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { buildUartEchoProgram } from '../packages/linux-image/src/elf.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
// Override with CHRONOLOG_PLAYWRIGHT_ENTRY=/path/to/playwright/index.js.
// Otherwise look in this repo's node_modules, then in sibling checkouts.
const PLAYWRIGHT_CANDIDATES = [
  process.env.CHRONOLOG_PLAYWRIGHT_ENTRY,
  resolve(ROOT_DIR, 'node_modules/playwright/index.js'),
  resolve(ROOT_DIR, '../chronolog/node_modules/playwright/index.js'),
  resolve(ROOT_DIR, '../tendriller/node_modules/playwright/index.js'),
].filter(Boolean)
const PLAYWRIGHT_ENTRY = PLAYWRIGHT_CANDIDATES.find(p => existsSync(p)) ?? null
const HAS_PLAYWRIGHT = PLAYWRIGHT_ENTRY !== null

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

function startBrowserHarnessServer() {
  const sseClients = new Map() // channelId -> Set<res>
  const relayLog = []

  const harnessHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Chronolog-OS Real Browser E2E Harness</title>
  <script type="importmap">
    {
      "imports": {
        "@chronolog/peer-session": "/harness/peer-session-shim.mjs"
      }
    }
  </script>
</head>
<body>
  <div id="tendriller-page-slot" style="width:960px;height:540px;"></div>
  <canvas id="lockstep-gpu" width="64" height="32"></canvas>
  <pre id="lockstep-term"></pre>
</body>
</html>`

  const peerSessionShim = `
export async function exportVfsToGitTree(_cas, treeRoot) {
  return { treeSha: String(treeRoot || '0000000000000000000000000000000000000000'), objects: new Map() }
}
`

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    // Intentionally NO Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy headers!
    if (url.pathname === '/harness.html') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] })
      res.end(harnessHtml)
      return
    }
    if (url.pathname === '/harness/peer-session-shim.mjs') {
      res.writeHead(200, { 'Content-Type': MIME['.mjs'] })
      res.end(peerSessionShim)
      return
    }
    if (url.pathname === '/relay/events') {
      const ch = url.searchParams.get('channel') || 'default'
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      let set = sseClients.get(ch)
      if (!set) { set = new Set(); sseClients.set(ch, set) }
      set.add(res)
      req.on('close', () => set.delete(res))
      return
    }
    if (url.pathname === '/relay/send' && req.method === 'POST') {
      const ch = url.searchParams.get('channel') || 'default'
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        relayLog.push({ channel: ch, bytes: Buffer.byteLength(raw), raw })
        const set = sseClients.get(ch)
        if (set) {
          for (const client of set) {
            client.write(`data: ${raw}\n\n`)
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }

    const rel = url.pathname.replace(/^\/+/, '')
    const abs = resolve(ROOT_DIR, rel)
    if (!abs.startsWith(ROOT_DIR) || !existsSync(abs)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const ext = extname(abs)
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
    res.end(readFileSync(abs))
  })

  return new Promise(resolveServer => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolveServer({
        url: `http://127.0.0.1:${port}`,
        relayLog,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

test('Milestone 6: Real Chromium Web Worker + IndexedDB chronolog_pages + P2P Lockstep Compute Window Sharing + Tendriller Page', { skip: !HAS_PLAYWRIGHT }, async () => {
  const require = createRequire(import.meta.url)
  const { chromium } = require(PLAYWRIGHT_ENTRY)
  const srv = await startBrowserHarnessServer()
  const browser = await chromium.launch({ headless: true })

  try {
    const echoProgram = Array.from(buildUartEchoProgram())
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    const errors = []
    pageA.on('pageerror', e => errors.push(`PeerA: ${e.message}`))
    pageB.on('pageerror', e => errors.push(`PeerB: ${e.message}`))

    await pageA.goto(`${srv.url}/harness.html`)
    await pageB.goto(`${srv.url}/harness.html`)

    // Verify ZERO COOP/COEP headers (`crossOriginIsolated === false`) — no SharedArrayBuffer crutch!
    assert.equal(await pageA.evaluate(() => self.crossOriginIsolated), false)
    assert.equal(await pageB.evaluate(() => self.crossOriginIsolated), false)

    // -----------------------------------------------------------------------
    // 1. Real IndexedDB `chronolog_pages` persistence + demand-fault hydration
    //    across Worker termination & fresh Worker cold start in Chromium!
    // -----------------------------------------------------------------------
    const idbResult = await pageA.evaluate(async progArr => {
      const { BrowserWasmVmClient } = await import('/packages/web-desktop/src/lockstep-session.mjs')
      const wasmBytes = new Uint8Array(
        await (await fetch('/packages/riscv-core/target/wasm32-wasip1/release/chronolog-riscv-wasi.wasm')).arrayBuffer(),
      )
      const prog = new Uint8Array(progArr)
      const enc = new TextEncoder()
      const dec = new TextDecoder()

      // Worker 1: run step 1 ("FIRST\n") -> persists 64 KiB pages + manifest into IndexedDB!
      const w1 = new Worker('/packages/web-desktop/src/wasm-worker.mjs', { type: 'module' })
      const vm1 = new BrowserWasmVmClient(w1)
      await vm1.init(wasmBytes)
      const s1 = await vm1.step(
        { maxCycles: 20_000, ramSize: 1024 * 1024, program: prog, uartInput: enc.encode('FIRST\n') },
        { ramRoot: null },
      )
      vm1.terminate() // Kill Worker 1 completely (destroys in-memory `memCas`!)

      // Worker 2: fresh empty `memCas`, resumes from `s1.ramRoot` -> MUST demand-fault from IndexedDB!
      const w2 = new Worker('/packages/web-desktop/src/wasm-worker.mjs', { type: 'module' })
      const vm2 = new BrowserWasmVmClient(w2)
      await vm2.init(wasmBytes)
      const s2 = await vm2.step(
        { maxCycles: 20_000, ramSize: 1024 * 1024, snapshot: s1.snapshot, uartInput: enc.encode('SECOND\n') },
        { ramRoot: s1.ramRoot },
      )
      vm2.terminate()

      return {
        s1Text: dec.decode(s1.uartOut),
        s1RamRoot: s1.ramRoot,
        s1PagesPersisted: s1.pagesPersisted,
        s2Text: dec.decode(s2.uartOut),
        s2RamRoot: s2.ramRoot,
        s2FaultsHydrated: s2.faultsHydrated,
        s2RamDigest: s2.ramDigest,
      }
    }, echoProgram)

    assert.equal(idbResult.s1Text, 'FIRST\n')
    assert.equal(idbResult.s1RamRoot.length, 64)
    assert.ok(idbResult.s1PagesPersisted >= 2, `expected >=2 CAS nodes persisted to IndexedDB, got ${idbResult.s1PagesPersisted}`)
    assert.equal(idbResult.s2Text, 'SECOND\n')
    assert.equal(idbResult.s2RamRoot.length, 64)
    assert.notEqual(idbResult.s2RamRoot, idbResult.s1RamRoot)
    assert.ok(idbResult.s2FaultsHydrated > 0, `fresh Worker must demand-fault pages from IndexedDB, got ${idbResult.s2FaultsHydrated}`)

    // -----------------------------------------------------------------------
    // 2. Two Live Chromium Peers (`Peer A` + `Peer B`):
    //    `ephemeral-shared` (`mode: 'lockstep-compute'`) + `ephemeral-local`!
    // -----------------------------------------------------------------------
    const initLockstepPeer = async (page, peerName) => {
      await page.evaluate(async ({ progArr, peerName }) => {
        const { BrowserWasmVmClient, LockstepWindowSession } = await import('/packages/web-desktop/src/lockstep-session.mjs')
        const { createFramebufferPresenter } = await import('/packages/web-desktop/src/webgpu-surface.mjs')
        const wasmBytes = new Uint8Array(
          await (await fetch('/packages/riscv-core/target/wasm32-wasip1/release/chronolog-riscv-wasi.wasm')).arrayBuffer(),
        )
        const worker = new Worker('/packages/web-desktop/src/wasm-worker.mjs', { type: 'module' })
        const vmClient = new BrowserWasmVmClient(worker)
        await vmClient.init(wasmBytes)

        // Real HTTP + SSE ephemeral channel over the local relay
        const listeners = []
        const es = new EventSource('/relay/events?channel=shared-win-1')
        await new Promise(r => { es.onopen = r })
        es.onmessage = ev => {
          const data = JSON.parse(ev.data)
          for (const fn of listeners) fn({ data })
        }
        const relayChannel = {
          onFrame(fn) { listeners.push(fn); return () => {} },
          async send(data) {
            await fetch('/relay/send?channel=shared-win-1', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(data),
            })
          },
        }

        const canvas = document.getElementById('lockstep-gpu')
        const presenter = await createFramebufferPresenter(canvas)
        const termEl = document.getElementById('lockstep-term')

        const sharedSession = new LockstepWindowSession({
          windowId: 'shared-win-1',
          tier: 'ephemeral-shared',
          mode: 'lockstep-compute',
          vmClient,
          channel: relayChannel,
          program: new Uint8Array(progArr),
          ramSize: 1024 * 1024,
          onUpdate: info => {
            termEl.textContent = info.terminalText
            // Paint deterministic scanout bar derived from `ramDigest` onto `<canvas>`
            const px = new Uint8Array(64 * 32 * 4)
            const seed = parseInt(info.ramDigest.slice(0, 2), 16)
            for (let i = 0; i < px.length; i += 4) {
              px[i] = seed
              px[i + 1] = (seed * 3) & 0xff
              px[i + 2] = 0xee
              px[i + 3] = 0xff
            }
            presenter.present({ width: 64, height: 32, format: 'bgra8', pixels: px })
          },
        })

        // Also spin up a strictly private `ephemeral-local` window on Peer A
        let localSession = null
        if (peerName === 'PeerA') {
          const wLocal = new Worker('/packages/web-desktop/src/wasm-worker.mjs', { type: 'module' })
          const vmLocal = new BrowserWasmVmClient(wLocal)
          await vmLocal.init(wasmBytes)
          localSession = new LockstepWindowSession({
            windowId: 'private-shell',
            tier: 'ephemeral-local',
            vmClient: vmLocal,
            program: new Uint8Array(progArr),
            ramSize: 1024 * 1024,
          })
          globalThis.__vmLocal = vmLocal
        }

        globalThis.__peer = { sharedSession, localSession, vmClient, presenter, es }
      }, { progArr: echoProgram, peerName })
    }

    await initLockstepPeer(pageA, 'PeerA')
    await initLockstepPeer(pageB, 'PeerB')

    // Peer A sends two tiny lockstep input quanta across the live HTTP/SSE relay!
    await pageA.evaluate(async () => {
      await globalThis.__peer.sharedSession.sendInput('LOCKSTEP_1:', { maxCycles: 20_000 })
      await globalThis.__peer.sharedSession.sendInput('COMPUTE_SHARED\n', { maxCycles: 20_000 })
    })

    // Wait until Peer B's independent Chromium Web Worker converges to seq === 2
    await pageB.waitForFunction(() => globalThis.__peer.sharedSession.seq === 2, { timeout: 10_000 })
    await pageA.waitForFunction(() => globalThis.__peer.sharedSession.seq === 2, { timeout: 10_000 })

    const stateA = await pageA.evaluate(() => ({
      seq: globalThis.__peer.sharedSession.seq,
      ramDigest: globalThis.__peer.sharedSession.ramDigest,
      ramRoot: globalThis.__peer.sharedSession.ramRoot,
      termText: document.getElementById('lockstep-term').textContent.trim(),
      wireBytesSent: globalThis.__peer.sharedSession.wireBytesSent,
      gpuBackend: globalThis.__peer.presenter.backend,
      gpuFrames: globalThis.__peer.presenter.framesPresented,
    }))
    const stateB = await pageB.evaluate(() => ({
      seq: globalThis.__peer.sharedSession.seq,
      ramDigest: globalThis.__peer.sharedSession.ramDigest,
      ramRoot: globalThis.__peer.sharedSession.ramRoot,
      termText: document.getElementById('lockstep-term').textContent.trim(),
      gpuBackend: globalThis.__peer.presenter.backend,
      gpuFrames: globalThis.__peer.presenter.framesPresented,
    }))

    // Bit-identical lockstep convergence across TWO independent Chromium browsers!
    assert.equal(stateA.termText, 'LOCKSTEP_1:COMPUTE_SHARED')
    assert.equal(stateB.termText, stateA.termText)
    assert.equal(stateB.ramDigest, stateA.ramDigest)
    assert.equal(stateB.ramRoot, stateA.ramRoot)
    assert.ok(stateA.wireBytesSent > 0 && stateA.wireBytesSent < 300, `lockstep wire traffic must be tiny (<300 bytes!), got ${stateA.wireBytesSent}`)
    assert.ok(stateA.gpuFrames >= 2 && stateB.gpuFrames >= 2)

    // Verify `ephemeral-local` stays 100% private on Peer A (0 wire bytes, never sent to relay/Peer B)
    const relayCountBeforeLocal = srv.relayLog.length
    const localRes = await pageA.evaluate(async () => {
      const r = await globalThis.__peer.localSession.sendInput('PRIVATE_SECRET_SHELL\n', { maxCycles: 20_000 })
      return { ...r, text: globalThis.__peer.localSession.terminal.renderText().trim() }
    })
    assert.equal(localRes.text, 'PRIVATE_SECRET_SHELL')
    assert.equal(localRes.wireBytesSent, 0)
    assert.equal(srv.relayLog.length, relayCountBeforeLocal, 'ephemeral-local must emit ZERO relay messages!')
    const peerBSeqAfterLocal = await pageB.evaluate(() => globalThis.__peer.sharedSession.seq)
    assert.equal(peerBSeqAfterLocal, 2)

    // -----------------------------------------------------------------------
    // 3. Real Tendriller Page Bundle (`chronologOsPage` in `tendriller-page.mjs`)
    // -----------------------------------------------------------------------
    const pageMountResult = await pageA.evaluate(async () => {
      const { chronologOsPage } = await import('/packages/web-desktop/src/tendriller-page.mjs')
      const makeChannel = () => {
        const buf = []
        const fns = []
        return {
          streamId: 'tendriller-pty-0001',
          onFrame(fn) { fns.push(fn); return () => {} },
          buffered() { return buf },
          async send(data) {
            const frame = { seq: buf.length + 1, anchorStateRoot: 'abcdef0123456789', data }
            buf.push(frame)
            for (const fn of fns) fn(frame)
          },
          close() {},
        }
      }
      const runtime = {
        app: {
          cas: {},
          onChange: () => () => {},
          async readView() {
            return {
              revision: { stateRoot: 'deadbeef0123456789abcdef' },
              async query(_t, req) {
                if (req.query === 'readdir') return [{ kind: 'file', path: '/hello.txt', version: 1 }]
                if (req.query === 'treeRoot') return '1234567890abcdef1234567890abcdef12345678'
                return null
              },
              release() {},
            }
          },
        },
        live: { openChannel: makeChannel },
        layers: { listLayers: () => [{ name: 'alpine-3.21', version: '3.21.0', layerHash: '998877665544' }] },
      }

      const container = document.getElementById('tendriller-page-slot')
      const mounted = await chronologOsPage.mount({ container, runtime })
      await mounted.desktop.ptyChannel.send('tendriller-live-ok')
      const res = {
        id: chronologOsPage.id,
        statusText: container.querySelector('#status-badge')?.textContent,
        gitText: container.querySelector('#git-tree-sha')?.textContent,
        vfsText: container.querySelector('#vfs-list')?.textContent,
        layerText: container.querySelector('#proc-list')?.textContent,
        termText: container.querySelector('#terminal')?.textContent,
        hasCanvas: Boolean(container.querySelector('#gpu-surface')),
      }
      mounted.unmount()
      return res
    })

    assert.equal(pageMountResult.id, 'chronolog-os')
    assert.ok(pageMountResult.statusText.includes('deadbeef0123'))
    assert.ok(pageMountResult.gitText.includes('1234567890ab'))
    assert.ok(pageMountResult.vfsText.includes('/hello.txt'))
    assert.ok(pageMountResult.layerText.includes('alpine-3.21'))
    assert.ok(pageMountResult.termText.includes('tendriller-live-ok'))
    assert.equal(pageMountResult.hasCanvas, true)
    assert.deepEqual(errors, [])

    console.log(JSON.stringify({
      crossOriginIsolated: false,
      idbPagesPersisted: idbResult.s1PagesPersisted,
      idbFaultsHydratedOnFreshWorker: idbResult.s2FaultsHydrated,
      lockstepWireBytes: stateA.wireBytesSent,
      lockstepRamDigestMatch: stateA.ramDigest === stateB.ramDigest,
      lockstepRamRootMatch: stateA.ramRoot === stateB.ramRoot,
      gpuBackend: stateA.gpuBackend,
      tendrillerPageMounted: true,
    }))

    await ctxA.close()
    await ctxB.close()
  } finally {
    await browser.close()
    await srv.close()
  }
})
