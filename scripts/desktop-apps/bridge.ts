// SPDX-License-Identifier: MIT
// Serialized into the child before application scripts run. Each document has a
// new MessagePort, including navigation within the upstream puzzle collection.
export interface DesktopBridgeAdapter {
  save: () => Uint8Array | Promise<Uint8Array>
  restore: (bytes: Uint8Array, onProgress?: () => void) => unknown | Promise<unknown>
  manual?: boolean
  mode?: string
  label?: () => string
  observe?: () => string | Promise<string>
  describe?: () => { summary?: unknown, scope?: unknown, command?: unknown } | null | undefined
  perform?: (command: unknown) => unknown | Promise<unknown>
  preview?: () => unknown | Promise<unknown>
  reveal?: (cell: string | number) => boolean | Promise<boolean>
  presence?: (viewers: unknown[]) => void
  history?: (entries: unknown[]) => void
  seats?: (seats: unknown[]) => void
  kernelStatus?: (status: Record<string, unknown>) => void
}

export interface DesktopBridgeApi {
  readonly connected: true
  readonly branchId: string
  readonly changed: () => void
  readonly announce: (text: unknown) => void
  readonly register: (api: DesktopBridgeAdapter) => void
  readonly link: (cell: string | number) => void
  readonly seat: (slot: unknown, join: unknown) => Promise<unknown>
  readonly kernel: (request: unknown, options?: { signal?: AbortSignal, onProgress?: (progress: unknown) => void }) => Promise<unknown>
}

export function installDesktopBridge() {
  let config: Record<string, unknown>
  try { config = JSON.parse(window.name) as Record<string, unknown> } catch { return }
  if (parent === window || config?.protocol !== 'chronolog-desktop/1' ||
      typeof config.branch !== 'string' || typeof config.origin !== 'string') return
  function appearance(theme: unknown) {
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.dataset.desktopTheme = theme
      document.documentElement.style.colorScheme = theme
    }
  }
  appearance(config.theme)
  const channel = new MessageChannel()
  const port = channel.port1
  const send = (message: unknown, transfer: Transferable[] = []) => port.postMessage(message, transfer)
  // The document labels itself for screen readers: a language, a title (the Desktop's name for
  // the app if it has none) and a main landmark. Its title names the window's frame on the
  // Desktop (app-frame.ts 'label'), kept in step when the app retitles itself.
  let labelled: string | null = null
  function label() {
    const root = document.documentElement, body = document.body
    if (!root.getAttribute('lang')) root.setAttribute('lang', 'en')
    if (!document.title.trim() && typeof config.title === 'string') document.title = config.title.slice(0, 100)
    if (body && !document.querySelector('main, [role="main"]')) {
      const parts = ([...body.children] as HTMLElement[]).filter(el => el !== speech && !/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(el.tagName) &&
        !el.hidden && el.getAttribute('aria-hidden') !== 'true')
      if (parts.length === 1 && parts[0] && !parts[0].getAttribute('role')) parts[0].setAttribute('role', 'main')
    }
    const title = document.title.trim().slice(0, 100)
    if (title !== labelled) { labelled = title; send({ type: 'label', title }) }
  }
  // Polite words from the app (chronologDesktop.announce), said calmly: a burst keeps only its
  // last words, spoken 600 ms after it settles. The region exists before anything is said in it.
  let speech: HTMLDivElement | null = null, speechTimer: ReturnType<typeof setTimeout> | undefined
  function announce(text: unknown) {
    const words = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!words) return
    clearTimeout(speechTimer)
    speechTimer = setTimeout(() => {
      const region = speech
      if (!region) return
      // Cleared first, so the same words for a new move are read again
      region.textContent = ''
      setTimeout(() => { region.textContent = words }, 60)
    }, 600)
  }
  function watchTitle() {
    label()
    if (document.body && !speech) {
      const region = document.createElement('div')
      region.setAttribute('role', 'status')
      region.setAttribute('aria-live', 'polite')
      region.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap'
      document.body.append(region)
      speech = region
    }
    if (typeof MutationObserver === 'function' && document.head)
      new MutationObserver(label).observe(document.head, { childList: true, subtree: true, characterData: true })
  }
  let adapter: DesktopBridgeAdapter | undefined, running = false, dirty = false, restoring = false
  // What the Desktop last told the app (delivered again when it registers): the other viewers in
  // the window ({ key, label, color, cell, at, ... }) and who signed each saved step
  // ({ command, by, at }, names only). Each reaches `adapter.presence(viewers)` / `adapter.history(entries)`.
  // and, in a turn-based window (Chess), its seats ([{ held, mine, by }], `adapter.seats(seats)`).
  const told: { presence: unknown[] | null, history: unknown[] | null, seats: unknown[] | null, kernelStatus: Record<string, unknown> | null } = { presence: null, history: null, seats: null, kernelStatus: null }
  const seatCalls: { slot: unknown, join: unknown, resolve: (value?: unknown) => void, reject: (reason?: unknown) => void }[] = []
  const tell = (kind: keyof typeof told) => {
    try {
      if (kind === 'kernelStatus') { if (told.kernelStatus) adapter?.kernelStatus?.(told.kernelStatus) }
      else if (told[kind]) adapter?.[kind]?.(told[kind])
    } catch {}
  }
  let timer: ReturnType<typeof setTimeout> | undefined, revision = 0, settledRevision = -1, composing = false
  let lastPreviewAt = 0, lastPreviewKey = '', lastPreviewValue: { bytes: Uint8Array, mediaType: string } | null = null
  const pointers = new Set<number>()
  // Runs an app sends to its window's kernel process (a notebook), by request id.
  const kernelCalls = new Map<string, { resolve: (value: unknown) => void, reject: (reason?: unknown) => void, onProgress?: (progress: unknown) => void }>()
  let kernelSequence = 0
  // Framework signals delimit possible edits. The adapter decides which
  // observable facts matter, so blinking cursors need not prevent a rest.
  async function rest(alreadySettled = false) {
    if (!adapter?.observe) return null
    if (alreadySettled && !pointers.size && !composing) {
      const value = await adapter.observe()
      if (typeof value !== 'string') throw Error('The app did not supply a stable observation.')
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
      return Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('')
    }
    let previous: string | undefined
    for (let i = 0; i < 16; i++) {
      if (pointers.size || composing) throw Error('Finish the current interaction first.')
      const value = await adapter.observe()
      if (typeof value !== 'string') throw Error('The app did not supply a stable observation.')
      if (value === previous) {
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
        return Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('')
      }
      previous = value
      await new Promise(resolve => setTimeout(resolve, 55))
    }
    throw Error('The application is still changing.')
  }
  function description() {
    const info = adapter?.describe?.() || {}
    const command = JSON.stringify(info.command ?? null)
    return {
      summary: String(info.summary || '').slice(0,120),
      scope: String(info.scope || '').slice(0,160),
      command: command.length <= 2048 ? JSON.parse(command) : null,
      executable: Array.isArray(info.command) && !!adapter?.perform && !!adapter?.observe,
    }
  }
  // A small picture of the app for others' summaries: what `adapter.preview()` returns (a canvas,
  // or `{ bytes, mediaType }`), as WebP within 16 KiB. Optional; a failure only drops the picture.
  async function preview(observedKey: string | null = null) {
    if (typeof adapter?.preview !== 'function') return null
    const now = Date.now()
    if (observedKey && observedKey === lastPreviewKey && lastPreviewValue) {
      return { bytes: new Uint8Array(lastPreviewValue.bytes), mediaType: lastPreviewValue.mediaType }
    }
    if (lastPreviewValue && now - lastPreviewAt < 1200) {
      return { bytes: new Uint8Array(lastPreviewValue.bytes), mediaType: lastPreviewValue.mediaType }
    }
    try {
      const value = await adapter.preview()
      if (value && typeof value === 'object' && 'bytes' in value && 'mediaType' in value) {
        const v = value as { bytes: unknown, mediaType: unknown }
        if (v.bytes instanceof Uint8Array && v.bytes.length <= 16384 && typeof v.mediaType === 'string' && /^image\//.test(v.mediaType)) {
          lastPreviewAt = now; lastPreviewKey = observedKey ?? ''
          lastPreviewValue = { bytes: new Uint8Array(v.bytes), mediaType: v.mediaType }
          return { bytes: new Uint8Array(v.bytes), mediaType: v.mediaType }
        }
      }
      if (!(value instanceof HTMLCanvasElement) || !value.width || !value.height) return null
      for (const width of [192, 144, 96]) {
        const small = document.createElement('canvas')
        small.width = Math.min(width, value.width)
        small.height = Math.max(1, Math.round(value.height * small.width / value.width))
        const context = (small.getContext('2d') as CanvasRenderingContext2D)
        context.drawImage(value, 0, 0, small.width, small.height)
        const blob = await new Promise<Blob | null>(resolve => small.toBlob(resolve, 'image/webp', 0.6))
        if (blob && blob.size <= 16384) {
          const bytes = new Uint8Array(await blob.arrayBuffer()), mediaType = blob.type || 'image/webp'
          lastPreviewAt = now; lastPreviewKey = observedKey ?? ''
          lastPreviewValue = { bytes: new Uint8Array(bytes), mediaType }
          return { bytes, mediaType }
        }
      }
    } catch {}
    return null
  }
  // A link names a part of the app: a 0-based index or a short id.
  const validPart = (cell: unknown): cell is string | number => (Number.isSafeInteger(cell) && (cell as number) >= 0) || (typeof cell === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(cell))
  // The Desktop opened a link to a part of the app: the app scrolls to it and marks it
  // (`adapter.reveal(cell)` -> found). A reveal before the app registers waits for it.
  let pendingReveal: string | number | undefined
  async function reveal(cell: string | number) {
    if (!adapter) { pendingReveal = cell; return }
    let found = false
    try { found = typeof adapter.reveal === 'function' && (await adapter.reveal(cell)) === true } catch {}
    send({ type: 'revealed', cell, found })
  }
  function changed() {
    if (!adapter || adapter.manual || restoring) return
    revision++
    dirty = true
    clearTimeout(timer)
    const rev = revision
    timer = setTimeout(() => {
      if (dirty && !running) {
        if (revision === rev) settledRevision = rev
        send({ type: 'changed' })
      }
    }, 150)
  }
  const bridge: DesktopBridgeApi = Object.freeze({
    connected: true as const,
    branchId: config.branch,
    changed,
    announce,
    register(api: DesktopBridgeAdapter) {
      if (adapter || typeof api.save !== 'function' || typeof api.restore !== 'function')
        throw Error('Invalid or duplicate checkpoint adapter')
      adapter = api
      send({ type: 'ready', manual: !!api.manual, mode: api.mode || 'state' })
      if (pendingReveal !== undefined) { const cell = pendingReveal; pendingReveal = undefined; void reveal(cell) }
      tell('presence')
      tell('history')
      tell('seats')
      tell('kernelStatus')
    },
    // One request to the window's kernel process. The Desktop runs it as an
    // operation of that process and answers with the result or a refusal.
    // Aborting `signal` (Interrupt) abandons the run unless it is already signed. `onProgress`
    // hears what the running cell reports (pip's downloads) before the result.
    // Ask the Desktop for a link to a part of the app (a notebook cell: its id or 0-based index);
    // the Desktop builds the link and copies it.
    link(cell: string | number) {
      if (!validPart(cell)) throw Error('Invalid link target')
      send({ type: 'link', cell })
    },
    // Take (join) or leave a seat of a turn-based window; the Desktop writes it to the log.
    // Resolves when it is written, rejects with the refusal (a seat someone else holds).
    seat(slot: unknown, join: unknown) {
      return new Promise((resolve, reject) => {
        seatCalls.push({ slot, join, resolve, reject })
        send({ type: 'seat', slot, join })
      })
    },
    kernel(request: unknown, { signal, onProgress }: { signal?: AbortSignal, onProgress?: (progress: unknown) => void } = {}) {
      const id = 'kernel-' + ++kernelSequence
      return new Promise((resolve, reject) => {
        kernelCalls.set(id, { resolve, reject, onProgress })
        signal?.addEventListener('abort', () => send({ type: 'kernel-abort', id }), { once: true })
        try { send({ type: 'kernel', id, request }) } catch (error) {
          kernelCalls.delete(id)
          reject(error)
        }
      })
    },
  })
  ;(window as unknown as { chronologDesktop?: DesktopBridgeApi }).chronologDesktop = bridge
  port.onmessage = async ({ data }: MessageEvent<Record<string, unknown>>) => {
    const { id, type, bytes } = data
    if (type === 'appearance') return appearance(data.theme)
    if (type === 'seat-done') {
      const i = seatCalls.findIndex(call => call.slot === data.slot && call.join === data.join)
      if (i < 0) return
      const [call] = seatCalls.splice(i, 1)
      if (!call) return
      return typeof data.error === 'string' ? call.reject(Error(data.error)) : call.resolve()
    }
    if (type === 'presence' || type === 'history' || type === 'seats') {
      const list = type === 'presence' ? data.viewers : type === 'seats' ? data.seats : data.entries
      if (Array.isArray(list)) { told[type] = list; tell(type) }
      return
    }
    if (type === 'kernel-status') {
      if (data.status && typeof data.status === 'object') { told.kernelStatus = data.status as Record<string, unknown>; tell('kernelStatus') }
      return
    }
    if (type === 'reveal') {
      if (validPart(data.cell)) await reveal(data.cell)
      else send({ type: 'revealed', cell: null, found: false })
      return
    }
    if (type === 'kernel-progress') {
      try { kernelCalls.get(id as string)?.onProgress?.(data.progress) } catch {}
      return
    }
    if (type === 'kernel-reply') {
      const call = kernelCalls.get(id as string)
      kernelCalls.delete(id as string)
      if (!call) return
      if (typeof data.error !== 'string') return call.resolve(data.result)
      return call.reject(Object.assign(Error(data.error), { code: String(data.code ?? 'kernel:error'), ...(data.head ? { head: data.head } : {}) }))
    }
    if (!adapter || running || !['save', 'restore', 'perform'].includes(type as string)) {
      send({ id, error: 'The application is busy.' })
      return
    }
    running = true
    clearTimeout(timer)
    dirty = false
    try {
      if (type !== 'save') {
        restoring = true
        if (type === 'restore') {
          // A gesture completed during restore. Its normal change echo was suppressed.
          const result = await adapter.restore(bytes as Uint8Array, () => send({ type: 'restore-progress', id }))
          if (result && typeof result === 'object' && (result as { localChanges?: unknown }).localChanges === true) dirty = true
        } else {
          if (!adapter.perform || !adapter.observe) throw Error('No action interpreter.')
          await adapter.perform(data.command)
        }
        const observed = await rest()
        if (data.expected && data.expected !== observed) throw Error('Replay produced a different result.')
        send({ id, restored: true, ...(observed && {observed}) })
      } else {
        const before = revision
        const observed = await rest(settledRevision === before)
        const value = await adapter.save()
        if (adapter.observe && before !== revision) throw Error('Waiting for the next settled change.')
        if (!(value instanceof Uint8Array) || !value.length || value.length > 32 * 1024 * 1024)
          throw Error('Expected a nonempty checkpoint of at most 32 MiB.')
        // Never detach a guest heap or transfer memory outside the returned view.
        const payload = new Uint8Array(value)
        const label = String(adapter.label?.() || document.title).slice(0, 100)
        const picture = await preview(observed)
        send({ id, label, bytes: payload, ...((adapter.describe || observed) && {action: {...description(), observed}}), ...(picture && { preview: picture }) },
          [payload.buffer, ...(picture ? [picture.bytes.buffer] : [])])
      }
    } catch (error) {
      send({ id, error: String((error as Error).message || error).slice(0, 180) })
    } finally {
      running = restoring = false
      if (dirty) changed()
    }
  }
  parent.postMessage({
    protocol: config.protocol, token: config.token, path: location.pathname,
  }, config.origin as string, [channel.port2])
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', watchTitle, { once: true })
  else watchTitle()
  addEventListener('pointerdown', e => { pointers.add(e.pointerId); send({type: 'focus'}) }, true)
  for (const event of (['pointerup','pointercancel','lostpointercapture'] as const)) {
    addEventListener(event, (e: PointerEvent) => pointers.delete(e.pointerId), true)
  }
  addEventListener('compositionstart', () => { composing = true }, true)
  addEventListener('compositionend', () => { composing = false }, true)
  addEventListener('blur', () => { pointers.clear(); composing = false })
  addEventListener('pagehide', () => {
    clearTimeout(timer)
    for (const call of kernelCalls.values()) call.reject(Error('The window closed.'))
    kernelCalls.clear()
    port.close()
  }, { once: true })
}
