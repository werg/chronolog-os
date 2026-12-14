// SPDX-License-Identifier: MIT
//! When to author a write that was simulated first. Portable: no imports.

/** Chronolog's default finality window (`DEFAULT_SETTLEMENT.slackMs`), for a log that names none. */
const DEFAULT_SLACK_MS = 600_000

/**
 * The finality window of `domain` in `app`'s log, or Infinity when nothing anchors it. A domain
 * record's `finality` binds its anchor policy (`{ verifier: 'anchor-quorum', policy }`); a domain
 * that binds none follows the authority domain's (`genesis.authorityFinality`).
 */
function slackMsOf(app, domain) {
  const genesis = app.genesis ?? app.session?.genesis ?? null
  const domains = app.session?.domains ?? genesis?.domains ?? null
  if (!domains) return Infinity
  const binding = domains.find(d => d.domain === domain)?.finality ?? genesis?.authorityFinality
  const policy = binding?.policy ?? binding
  if (policy === 'none') return Infinity
  return policy?.slackMs ?? DEFAULT_SLACK_MS
}

/**
 * The author time to submit a simulated write at. A write's signers measure their window from its
 * author time, so a write must be queued well inside the window after it. Reusing the
 * simulation's time lets the submit reuse the simulated run; after a long simulation (half the
 * domain's window or more) the write takes a fresh time instead, and its command runs again.
 */
export function submitAuthorTime(app, domain, simulatedAtMs) {
  const now = app.session?.nextAuthorTime?.(domain) ?? Date.now()
  return now - simulatedAtMs < slackMsOf(app, domain) / 2 ? simulatedAtMs : now
}
