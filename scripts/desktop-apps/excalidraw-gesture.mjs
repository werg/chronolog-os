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
// Each pending restore owns its waiter, so overlapping restores neither clear nor consume
// each other's resume, renewal or timeout.
export function gestureGate(notify) {
  let pending = false
  let changes = 0
  const waiters = new Set()
  function release(state) {
    if (isInteracting(state)) return
    const resume = [...waiters]
    waiters.clear()
    const changed = pending
    pending = false
    if (resume.length) for (const waiter of resume) waiter.resume()
    else if (changed) notify()
  }
  return {
    waitForGesture(state, progress) {
      if (!isInteracting(state)) return null
      // Renew only while edits continue. One timer per wait, independent of stroke frequency.
      // Leave five seconds for the parent frame to process the reply before its 30 s timeout.
      return new Promise((resolve, reject) => {
        let seen = changes
        let timer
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
    change(state) {
      changes++
      pending = true
      release(state)
    },
    release,
  }
}
