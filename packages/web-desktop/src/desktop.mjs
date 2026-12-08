//! Browser / Tendriller Web Desktop controller over `LogApplicationSession` + `createLiveRuntime`.
//! Consumes ONLY public `@chronolog/peer-session` APIs (zero internal coupling).

export function mountChronologDesktop({ runtime, documentObj = globalThis.document }) {
  const termEl = documentObj?.getElementById?.('terminal')
  const vfsEl = documentObj?.getElementById?.('vfs-list')
  const procEl = documentObj?.getElementById?.('proc-list')
  const statusEl = documentObj?.getElementById?.('status-badge')
  const inputEl = documentObj?.getElementById?.('cmd-input')
  const sendBtn = documentObj?.getElementById?.('send-btn')
  const promoteBtn = documentObj?.getElementById?.('promote-btn')

  const ptyChannel = runtime.live.openChannel({
    channelId: 'desktop/tty0',
    kind: 'pty',
    tier: 'ephemeral-shared',
  })

  const appendLine = text => {
    if (termEl) {
      termEl.textContent += `\n${text}`
      termEl.scrollTop = termEl.scrollHeight
    }
  }

  ptyChannel.onFrame(frame => {
    appendLine(`[seq=${frame.seq} root=${frame.anchorStateRoot.slice(0, 8)}] ${typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data)}`)
  }, { replayBuffer: true })

  const refresh = async () => {
    const snap = await runtime.app.readView()
    try {
      if (statusEl) statusEl.textContent = `root ${snap.revision.stateRoot.slice(0, 12)}`
      if (vfsEl) {
        const entries = (await snap.query('vfs', { query: 'readdir', arguments: { path: '/' } })) ?? []
        vfsEl.innerHTML = entries.map(e => `<li>${e.kind === 'dir' ? '📁' : '📄'} ${e.path} (v${e.version})</li>`).join('')
      }
      if (procEl) {
        const layers = runtime.layers.listLayers()
        procEl.innerHTML = layers.map(l => `<li>📦 ${l.name}@${l.version} (${l.layerHash.slice(0, 8)})</li>`).join('')
      }
    } finally {
      snap.release()
    }
  }

  sendBtn?.addEventListener?.('click', async () => {
    const val = inputEl?.value?.trim()
    if (!val) return
    await ptyChannel.send(val)
    if (inputEl) inputEl.value = ''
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
  void refresh()

  return {
    ptyChannel,
    refresh,
    unmount() {
      stopChanges()
      ptyChannel.close()
    },
  }
}
