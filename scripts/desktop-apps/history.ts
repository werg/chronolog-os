// SPDX-License-Identifier: MIT
// Used by standalone puzzles. Desktop-connected puzzles register their
// Wasm checkpoint adapter directly and leave history to the Desktop.
export interface MountHistoryOptions {
  container: Element
  save: () => string
  restore: (state: string) => void
  identity: (state: string) => string | number
  ready: () => boolean
}
export function mountHistory({ container, save, restore, identity, ready }: MountHistoryOptions) {
  const bar = document.createElement('div')
  bar.style.cssText = 'display:flex;align-items:center;gap:.65em;padding:.35em;max-width:38em;margin:auto'
  const output = document.createElement('output')
  const slider = document.createElement('input')
  slider.type = 'range'
  slider.min = '0'
  slider.setAttribute('aria-label', 'Local history')
  slider.style.cssText = 'flex:1;min-width:3em'
  const latest = document.createElement('button')
  latest.type = 'button'
  latest.textContent = 'Latest'
  bar.title = 'Local history for this window. Play from any position to append a new continuation.'
  bar.append(output, slider, latest)
  container.after(bar)

  const entries: string[] = []
  let index = -1
  let size = 0
  let restoring = false
  let queued = false
  function render() {
    slider.max = String(entries.length - 1)
    slider.value = String(index)
    latest.disabled = index === entries.length - 1
    output.textContent = 'History ' + (index + 1) + ' / ' + entries.length
  }
  function capture() {
    if (restoring || queued) return
    queued = true
    // Allow the caller to return to the Wasm event loop before serializing.
    queueMicrotask(() => {
      queued = false
      if (!ready()) return
      const value = save()
      const current = entries[index]
      if (index >= 0 && current !== undefined && identity(value) === identity(current)) return
      if (value.length > 1048576) {
        output.textContent = 'History paused · save too large'
        return
      }
      entries.push(value)
      size += value.length
      while (entries.length > 64 || size > 1048576) size -= (entries.shift() ?? '').length
      index = entries.length - 1
      render()
    })
  }
  function seek(target: number) {
    if (!ready() || target === index || !entries[target]) return render()
    restoring = true
    try {
      restore(entries[target])
      if (identity(save()) === identity(entries[target])) index = target
    } finally {
      restoring = false
      render()
    }
  }
  slider.oninput = () => seek(Number(slider.value))
  latest.onclick = () => seek(entries.length - 1)
  capture()
  return capture
}
