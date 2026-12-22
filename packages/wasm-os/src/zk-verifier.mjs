// SPDX-License-Identifier: MIT
// Browser-safe: the process-proof verifier, loaded only when a derivation first needs it. A
// session passes `derive: { processProofs: { loadVerifier: zkVerifierLoader({ url, sha256 }) } }`;
// Chronolog calls the loader on a run's first `zk_verify` or to adopt a process proof, once per
// table, so a page that never verifies never downloads it. Answers and fuel are the same as with
// the bytes given at open.

const hex = (/** @type {ArrayBuffer} */ bytes) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')

/**
 * A `loadVerifier` that reads the pinned verifier from `url` and refuses any other bytes
 * (`ZK_VERIFIER_MISMATCH`). `sha256` is the pinned digest (zk.mjs `ZK_VERIFIER_SHA256` in Node,
 * the release's in a page). A failed load is not kept, so the next need tries again.
 * @param {{ url: string | URL, sha256: string, fetch?: typeof fetch }} options
 * @returns {() => Promise<Uint8Array>}
 */
export function zkVerifierLoader({ url, sha256, fetch: get = globalThis.fetch } = /** @type {{ url: string, sha256: string }} */ ({})) {
  if (typeof url !== 'string' && !(url instanceof URL)) throw new Error('ZK_VERIFIER_URL_REQUIRED')
  if (!/^[a-f0-9]{64}$/u.test(sha256 ?? '')) throw new Error('ZK_VERIFIER_SHA256_REQUIRED')
  /** @type {Promise<Uint8Array> | null} */
  let pending = null
  return () => (pending ??= (async () => {
    const response = await get(url)
    if (!response.ok) throw new Error(`ZK_VERIFIER_UNAVAILABLE:${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== sha256) throw new Error('ZK_VERIFIER_MISMATCH')
    return bytes
  })().catch(error => { pending = null; throw error }))
}
