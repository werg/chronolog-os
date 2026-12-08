//! Tendriller Page Bundle for Linux-on-Chronolog (`chronolog-os`).
//! Mounts a full deterministic RV64GC Linux workstation (ANSI PTY, WebGPU scanout,
//! Prolly VFS + Git SHA-1 inspector, private `ephemeral-local` or P2P `ephemeral-shared`
//! lockstep compute window sharing) directly inside a Tendriller page container!

import { mountChronologDesktop } from './desktop.mjs'
import { BrowserWasmVmClient, LockstepWindowSession } from './lockstep-session.mjs'

const PAGE_TEMPLATE = `
<div class="chronolog-os-root" style="display:grid;grid-template-rows:44px 1fr;height:100%;background:#0d1117;color:#e6edf3;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
  <header style="display:flex;align-items:center;justify-content:space-between;padding:0 14px;background:#161b22;border-bottom:1px solid #30363d;">
    <strong>Linux-on-Chronolog</strong>
    <div style="display:flex;gap:8px;align-items:center;font-size:12px;">
      <span id="git-tree-sha" style="border:1px solid #3fb950;color:#3fb950;border-radius:999px;padding:2px 8px;">git tree —</span>
      <span id="gpu-badge" style="border:1px solid #a371f7;color:#a371f7;border-radius:999px;padding:2px 8px;">WebGPU</span>
      <span id="lockstep-badge" style="border:1px solid #58a6ff;color:#58a6ff;border-radius:999px;padding:2px 8px;">Lockstep</span>
      <span id="status-badge" style="border:1px solid #3fb950;color:#3fb950;border-radius:999px;padding:2px 8px;">Anchored</span>
    </div>
  </header>
  <main style="display:grid;grid-template-columns:240px 1fr 320px;overflow:hidden;">
    <section style="border-right:1px solid #30363d;padding:10px;overflow:auto;">
      <h2 style="font-size:11px;text-transform:uppercase;color:#58a6ff;margin:0 0 8px;">Prolly VFS</h2>
      <ul id="vfs-list" style="list-style:none;padding:0;margin:0;font-size:12px;"></ul>
    </section>
    <section style="border-right:1px solid #30363d;padding:10px;display:flex;flex-direction:column;overflow:hidden;">
      <h2 style="font-size:11px;text-transform:uppercase;color:#58a6ff;margin:0 0 8px;">Deterministic Terminal</h2>
      <div id="terminal" style="flex:1;background:#010409;border:1px solid #30363d;border-radius:6px;padding:10px;overflow:auto;white-space:pre-wrap;font-size:13px;"></div>
      <div style="display:flex;gap:8px;margin-top:8px;">
        <input id="cmd-input" style="flex:1;background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:6px 10px;" placeholder="Type command or keystroke…" />
        <button id="send-btn" style="background:#1f6feb;color:#fff;border:none;border-radius:6px;padding:6px 12px;cursor:pointer;">Send</button>
        <button id="promote-btn" style="background:#238636;color:#fff;border:none;border-radius:6px;padding:6px 12px;cursor:pointer;">Promote</button>
      </div>
    </section>
    <section style="padding:10px;overflow:auto;">
      <h2 style="font-size:11px;text-transform:uppercase;color:#58a6ff;margin:0 0 8px;">WebGPU Scanout</h2>
      <canvas id="gpu-surface" width="320" height="240" style="width:100%;aspect-ratio:4/3;background:#010409;border:1px solid #30363d;border-radius:6px;image-rendering:pixelated;"></canvas>
      <h2 style="font-size:11px;text-transform:uppercase;color:#58a6ff;margin:12px 0 8px;">Layers</h2>
      <ul id="proc-list" style="list-style:none;padding:0;margin:0;font-size:12px;"></ul>
    </section>
  </main>
</div>
`

export const chronologOsPage = {
  id: 'chronolog-os',
  title: 'Linux-on-Chronolog',
  version: '0.1.0',
  /**
   * Mount inside a Tendriller page container (`container`, `runtime`, optional `wasmBytes` + `workerUrl`).
   */
  async mount({ container, runtime, wasmBytes = null, workerUrl = null, shareTier = 'ephemeral-local' }) {
    if (container) container.innerHTML = PAGE_TEMPLATE
    const desktop = await mountChronologDesktop({ runtime, documentObj: container?.ownerDocument ?? globalThis.document })
    let vmClient = null
    let lockstep = null
    if (wasmBytes && workerUrl && typeof Worker !== 'undefined') {
      const worker = new Worker(workerUrl, { type: 'module' })
      vmClient = new BrowserWasmVmClient(worker)
      await vmClient.init(wasmBytes)
      lockstep = new LockstepWindowSession({
        windowId: 'main-shell',
        tier: shareTier,
        mode: 'lockstep-compute',
        vmClient,
        channel: shareTier === 'ephemeral-shared' ? desktop.ptyChannel : null,
      })
    }
    return {
      desktop,
      vmClient,
      lockstep,
      unmount() {
        lockstep?.close()
        vmClient?.terminate()
        desktop.unmount()
      },
    }
  },
}

export default chronologOsPage
