// SPDX-License-Identifier: MIT
//! When to author a write that was simulated first. Portable: no imports.

/** Chronolog's default settlement window (`DEFAULT_SETTLEMENT.slackMs`), for a log that names none. */
const DEFAULT_SLACK_MS = 600_000

/**
 * The settlement window of `domain` in `app`'s log, or Infinity when nothing settles it. A domain
 * record's `finality` binds its anchor policy (`{ verifier: 'anchor-quorum', policy }`).
 */
function slackMsOf(app, domain) {
  const domains = app.session?.domains ?? app.genesis?.domains ?? app.session?.genesis?.domains ?? null
  if (!domains) return Infinity
  const policy = domains.find(d => d.domain === domain)?.finality?.policy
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
