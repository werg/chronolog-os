// SPDX-License-Identifier: MIT
/**
 * Calls `run` in a later task, as soon as there is one, unless the returned function is called first.
 * A browser holds nested `setTimeout(…, 0)` back to 4 ms, which adds up over the steps of a process; a message is not held back.
 */
export function soon(run: () => void): () => void {
  if (typeof MessageChannel === 'undefined') {
    const timer = setTimeout(run, 0)
    return () => { clearTimeout(timer) }
  }
  const { port1, port2 } = new MessageChannel()
  let over = false
  const close = () => { over = true; port1.close(); port2.close() }
  port1.onmessage = () => {
    if (over) return
    close()
    run()
  }
  port2.postMessage(null)
  return close
}
