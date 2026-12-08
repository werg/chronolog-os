//! Browser / Tendriller Web Desktop controller over `LogApplicationSession` + `createLiveRuntime`.
//! Consumes ONLY public `@chronolog/peer-session` APIs (zero internal coupling):
//! - Anchored `ephemeral-shared` PTY channel -> ANSI/VT100 terminal buffer (`SIGWINCH`, Ctrl-C/D)
//! - Anchored `ephemeral-shared` `framebuffer` channel -> WebGPU scanout surface (Canvas2D fallback)
//! - Prolly-backed `chronolog/vfs` + pure-JS Git tree SHA-1 projection (`exportVfsToGitTree`)

import { exportVfsToGitTree } from '@chronolog/peer-session'
import { AnsiTerminalBuffer, encodeKeystroke } from './ansi-terminal.mjs'
import { createFramebufferPresenter, detectWebGpuCapability } from './webgpu-surface.mjs'

export async function mountChronologDesktop({
  runtime,
  documentObj = globalThis.document,
  navigatorObj = globalThis.navigator,
}) {
  const termEl = documentObj?.getElementById?.('terminal')
  const canvasEl = documentObj?.getElementById?.('gpu-surface')
  const gpuBadgeEl = documentObj?.getElementById?.('gpu-badge')
  const vfsEl = documentObj?.getElementById?.('vfs-list')
  const procEl = documentObj?.getElementById?.('proc-list')
  const statusEl = documentObj?.getElementById?.('status-badge')
  const inputEl = documentObj?.getElementById?.('cmd-input')
  const sendBtn = documentObj?.getElementById?.('send-btn')
  const promoteBtn = documentObj?.getElementById?.('promote-btn')
  const gitShaEl = documentObj?.getElementById?.('git-tree-sha')

  const terminal = new AnsiTerminalBuffer({ cols: 96, rows: 28 })
  const presenter = await createFramebufferPresenter(canvasEl, { navigatorObj })
  if (gpuBadgeEl) {
    gpuBadgeEl.textContent = presenter.backend === 'webgpu'
      ? `WebGPU (${presenter.capability.adapterName ?? 'active'})`
      : `Surface (${presenter.backend})`
  }

  const ptyChannel = runtime.live.openChannel({
    channelId: 'desktop/tty0',
    kind: 'pty',
    tier: 'ephemeral-shared',
  })

  const fbChannel = runtime.live.openChannel({
    channelId: 'desktop/gpu0',
    kind: 'framebuffer',
    tier: 'ephemeral-shared',
  })

  const renderTerminal = () => {
    if (termEl) {
      termEl.textContent = terminal.renderText()
      termEl.scrollTop = termEl.scrollHeight
    }
  }

  ptyChannel.onFrame(frame => {
    const line = typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data)
    terminal.write(`[seq=${frame.seq} root=${frame.anchorStateRoot.slice(0, 8)}] ${line}\r\n`)
    renderTerminal()
  }, { replayBuffer: true })

  fbChannel.onFrame(frame => {
    const payload = frame.data
    if (payload && typeof payload === 'object' && payload.width && payload.height && payload.pixels) {
      const pixels = payload.pixels instanceof Uint8Array
        ? payload.pixels
        : Uint8Array.from(payload.pixels)
      presenter.present({
        width: payload.width,
        height: payload.height,
        format: payload.format ?? 'bgra8',
        pixels,
      })
    }
  }, { replayBuffer: true })

  const refresh = async () => {
    const snap = await runtime.app.readView()
    try {
      if (statusEl) statusEl.textContent = `root ${snap.revision.stateRoot.slice(0, 12)}`
      if (vfsEl) {
        const entries = (await snap.query('vfs', { query: 'readdir', arguments: { path: '/' } })) ?? []
        vfsEl.innerHTML = entries.map(e => `<li>${e.kind === 'dir' ? '📁' : '📄'} ${e.path} (v${e.version})</li>`).join('')
      }
      if (gitShaEl) {
        const treeRoot = await snap.query('vfs', { query: 'treeRoot', arguments: {} })
        if (typeof treeRoot === 'string') {
          const exported = await exportVfsToGitTree(runtime.app.cas, treeRoot)
          gitShaEl.textContent = `git tree ${exported.treeSha.slice(0, 12)}`
        }
      }
      if (procEl) {
        const layers = runtime.layers.listLayers()
        procEl.innerHTML = layers.map(l => `<li>📦 ${l.name}@${l.version} (${l.layerHash.slice(0, 8)})</li>`).join('')
      }
    } finally {
      snap.release()
    }
  }

  const sendLine = async text => {
    await ptyChannel.send(text)
  }

  sendBtn?.addEventListener?.('click', async () => {
    const val = inputEl?.value?.trim()
    if (!val) return
    await sendLine(val)
    if (inputEl) inputEl.value = ''
  })

  inputEl?.addEventListener?.('keydown', async ev => {
    if (ev.ctrlKey && (ev.key === 'c' || ev.key === 'd')) {
      ev.preventDefault?.()
      await ptyChannel.send(encodeKeystroke(ev.key, { ctrl: true }))
    }
  })

  promoteBtn?.addEventListener?.('click', async () => {
    const transcript = ptyChannel.buffered().map(f => String(f.data)).join('\n')
    await ptyChannel.promote('vfs', {
      command: 'writeFile',
      arguments: { path: `/tmp/pty-${ptyChannel.streamId.slice(0, 8)}.log`, text: transcript },
    })
    await refresh()
  })

  const stopChanges = runtime.app.onChange(() => { void refresh() })
  await refresh()

  return {
    ptyChannel,
    fbChannel,
    terminal,
    presenter,
    refresh,
    resizeTerminal(cols, rows) {
      terminal.resize(cols, rows)
      renderTerminal()
    },
    unmount() {
      stopChanges()
      ptyChannel.close()
      fbChannel.close()
      presenter.destroy()
    },
  }
}

export { AnsiTerminalBuffer, createFramebufferPresenter, detectWebGpuCapability, encodeKeystroke }
