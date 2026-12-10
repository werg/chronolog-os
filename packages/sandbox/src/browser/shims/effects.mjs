//! `os-runtime/src/effects.mjs` for a browser machine: no host effects are released from a browser.
export class GuestEffectError extends Error {
  constructor(code, message = code) { super(message); this.code = code }
}
export const guestEffectsBound = async () => false
export async function submitGuestEffect() { throw new GuestEffectError('EFFECTS_UNAVAILABLE', 'host effects are not available in a browser machine') }
