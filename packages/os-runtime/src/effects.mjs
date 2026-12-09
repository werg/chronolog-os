//! Guest effects: how a program inside a machine asks for an outside effect (a webhook, a deploy, a
//! payment) and how a member holding the release capability releases it, on Chronolog's effect model.
//!
//! - The `fx` topic runs `GUEST_EFFECTS_SOURCE`. Each `intend` command records one intention
//!   `{ id, topic, payload }`, named by `ctx.effectId`, so a request retried under the same
//!   operation id names the same effect.
//! - The `effects` topic runs Chronolog's sealed `chronolog/effects` program (`bindLogEffects`). Its
//!   config fixes the destinations and the capability that may release: `administrator`, that is
//!   the log's creator or an admin, by default.
//! - `submitGuestEffect` is the host half of the guest's `/chronolog/effects/submit`: it records the
//!   intention, requests its release as the session's identity (which must hold the capability), and returns the verified release
//!   once the release is in the log's final prefix.

import { utf8 } from './bytes.mjs'
import { bindLogEffects, effectPayloadDigest } from '@chronolog/peer-session/effects'

export const GUEST_EFFECTS_TOPIC = 'fx'
export const EFFECTS_TOPIC = 'effects'

/** The `fx` program: one intention per request, found by its effect id or its operation id. */
export const GUEST_EFFECTS_SOURCE = `export default {
  reduce(state, tx, ctx) {
    const s = state && state.intentions ? state : { intentions: {}, destinations: {}, requests: {} };
    if (tx.intent !== 'intend') return { ok: false, code: 'fx:unknown_command', detail: String(tx.intent) };
    const input = tx.payload;
    if (!input || typeof input !== 'object' || typeof input.destination !== 'string' || input.destination.length < 1 || input.destination.length > 256)
      return { ok: false, code: 'fx:invalid', detail: 'intend takes { destination, payload }' };
    const id = ctx.effectId('guest');
    if (s.intentions[id]) return { ok: true, state: s };
    const payload = input.payload === undefined ? null : input.payload;
    return { ok: true, state: {
      intentions: { ...s.intentions, [id]: { id, topic: ${JSON.stringify(GUEST_EFFECTS_TOPIC)}, payload } },
      destinations: { ...s.destinations, [id]: input.destination },
      requests: tx.operationId ? { ...s.requests, [tx.operationId]: id } : s.requests,
    } };
  },
  query(state, input) {
    const s = state && state.intentions ? state : { intentions: {}, destinations: {}, requests: {} };
    const args = (input && input.arguments) || {};
    if (input && input.query === 'intention') return s.intentions[args.effectId] || null;
    if (input && input.query === 'request') {
      const id = s.requests[args.operationId];
      return id ? { effectId: id, destination: s.destinations[id], intention: s.intentions[id] } : null;
    }
    return s;
  },
};`

export class GuestEffectError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'GuestEffectError'
    this.code = code
  }
}

/**
 * Bind the `fx` source topic and the sealed `effects` topic into the machine's log (needs `bind`
 * and `admin`: the log's creator). `destinations` are the only places effects may go; they are fixed
 * here, in the sealed program's config.
 */
export async function bindGuestEffects(app, { destinations, domain = 'os', capability = 'administrator' } = {}) {
  if (!Array.isArray(destinations) || destinations.length === 0) throw new GuestEffectError('fx:no_destinations', 'bindGuestEffects needs at least one destination')
  const module = `cas:sha256-${await app.cas.put(utf8(GUEST_EFFECTS_SOURCE), [], 'public')}`
  const bound = await app.session.bindTopic({ domain, topic: GUEST_EFFECTS_TOPIC, module, initialState: { intentions: {}, destinations: {}, requests: {} } })
  if (!bound.ok) throw new GuestEffectError('fx:bind_refused', `binding ${GUEST_EFFECTS_TOPIC}: ${bound.code ?? 'refused'}`)
  await bindLogEffects(app, {
    format: 'chronolog-effect-program/v1',
    source: { topic: GUEST_EFFECTS_TOPIC, query: 'intention' },
    capability,
    destinations: [...new Set(destinations.map(String))].sort(),
  }, EFFECTS_TOPIC)
  await app.sync()
}

/** Whether this log has guest effects bound. */
export async function guestEffectsBound(app) {
  try {
    await app.query(GUEST_EFFECTS_TOPIC, null)
    return true
  } catch (e) {
    if (String(e?.message ?? e).includes('UNKNOWN_TOPIC')) return false
    throw e
  }
}

const rejection = outcome => outcome?.rejectionCode ?? outcome?.code ?? outcome?.outcome ?? 'rejected'

/**
 * Record a guest's effect, request its release as this session's identity, and wait (up to
 * `attempts` syncs) for the release to be final. `operationId` names the request: the same one
 * retried names the same effect, and its release is recorded once.
 */
export async function submitGuestEffect(app, { operationId, destination, payload = null, attempts = 8 }) {
  const intended = await app.write(GUEST_EFFECTS_TOPIC, 'intend', { destination, payload }, { operationId })
  const intendedOutcome = await intended.materialized()
  if (intendedOutcome?.outcome !== 'accepted') throw new GuestEffectError('fx:intention_rejected', rejection(intendedOutcome))
  const found = await app.query(GUEST_EFFECTS_TOPIC, { query: 'request', arguments: { operationId } })
  if (!found) throw new GuestEffectError('fx:intention_missing', `no intention recorded for ${operationId}`)
  const { effectId, intention } = found

  const effects = app.effects({ topic: EFFECTS_TOPIC })
  const requested = await effects.request(
    { effectId, payloadDigest: effectPayloadDigest(intention.payload), destination: found.destination },
    { operationId: `${operationId}:release` },
  )
  const requestOutcome = await requested.finalized()
  if (requestOutcome?.outcome !== 'accepted') throw new GuestEffectError('fx:release_refused', rejection(requestOutcome))

  // A release is handed out only from the log's final prefix: pull it first
  let result
  for (let i = 0; i <= attempts; i++) {
    await app.sync()
    result = await effects.release(effectId)
    if (result.kind !== 'pending') break
  }
  return { effectId, result }
}
