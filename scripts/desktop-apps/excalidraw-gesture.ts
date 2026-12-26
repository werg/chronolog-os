// SPDX-License-Identifier: MIT
export interface ExcalidrawInteractionState {
  cursorButton?: string
  newElement?: unknown
  draggingElement?: unknown
  resizingElement?: unknown
  editingTextElement?: unknown
  editingLinearElement?: unknown
  selectionElement?: unknown
  viewBackgroundColor?: unknown
  gridModeEnabled?: unknown
}
export type GestureGate = ReturnType<typeof gestureGate>

function isInteracting(appState: ExcalidrawInteractionState | null | undefined) {
  return Boolean(
    appState?.cursorButton === 'down'
    || appState?.newElement
    || appState?.draggingElement
    || appState?.resizingElement
    || appState?.editingTextElement
    || appState?.editingLinearElement
    || appState?.selectionElement,
  )
}

// A press on an unfocused window focuses it, after its pointerdown. Excalidraw takes a window
// focus for a release it missed and ends the gesture, so the first stroke in a window was lost.
// The focus such a press causes is kept from it. Call this before Excalidraw adds its listeners.
export function keepPressThroughFocus(win: Window, hasFocus: () => boolean) {
  let focusing = false
  win.addEventListener('pointerdown', () => { focusing = !hasFocus() }, true)
  for (const type of ['pointerup', 'pointercancel']) win.addEventListener(type, () => { focusing = false }, true)
  win.addEventListener('focus', event => {
    if (!focusing || event.target !== win) return
    focusing = false
    event.stopImmediatePropagation()
  }, true)
}

// A final scene change and pointer release can arrive in either order.
// Each pending restore owns its waiter, so overlapping restores neither clear nor consume
// each other's resume, renewal or timeout.
export function gestureGate(notify: () => void) {
  let pending = false
  let changes = 0
  const waiters = new Set<{ resume: () => void }>()
  function release(state: ExcalidrawInteractionState | null | undefined) {
    if (isInteracting(state)) return
    const resume = [...waiters]
    waiters.clear()
    const changed = pending
    pending = false
    if (resume.length) for (const waiter of resume) waiter.resume()
    else if (changed) notify()
  }
  return {
    waitForGesture(state: ExcalidrawInteractionState | null | undefined, progress?: () => void) {
      if (!isInteracting(state)) return null
      // Renew only while edits continue. One timer per wait, independent of stroke frequency.
      // Leave five seconds for the parent frame to process the reply before its 30 s timeout.
      return new Promise((resolve: (value?: unknown) => void, reject) => {
        let seen = changes
        let timer: ReturnType<typeof setTimeout>
        const waiter = {
          resume() {
            clearTimeout(timer)
            resolve()
          },
        }
        function check() {
          if (changes !== seen) {
            seen = changes
            progress?.()
            timer = setTimeout(check, 25000)
            return
          }
          waiters.delete(waiter)
          reject(Error('Finish the current interaction first.'))
        }
        timer = setTimeout(check, 25000)
        waiters.add(waiter)
      })
    },
    change(state: ExcalidrawInteractionState | null | undefined) {
      changes++
      pending = true
      release(state)
    },
    release,
  }
}
