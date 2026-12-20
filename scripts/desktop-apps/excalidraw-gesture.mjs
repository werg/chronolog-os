// SPDX-License-Identifier: MIT
function isInteracting(appState) {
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

// A final scene change and pointer release can arrive in either order.
export function gestureGate(notify) {
  let pending = false
  let activity = false
  let restore = null
  function release(state) {
    if (isInteracting(state)) return
    const apply = restore
    restore = null
    const changed = pending
    pending = false
    if (apply) apply()
    else if (changed) notify()
  }
  return {
    waitForGesture(state, progress) {
      if (!isInteracting(state)) return null
      // Renew only while edits continue. One timer per wait, independent of stroke frequency.
      // Leave five seconds for the parent frame to process the reply before its 30 s timeout.
      activity = false
      return new Promise((resolve, reject) => {
        function check() {
          if (activity) {
            activity = false
            progress()
            timer = setTimeout(check, 25000)
            return
          }
          restore = null
          reject(Error('Finish the current interaction first.'))
        }
        let timer = setTimeout(check, 25000)
        restore = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    },
    change(state) {
      activity = true
      pending = true
      release(state)
    },
    release,
  }
}
