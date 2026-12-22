import assert from 'node:assert/strict'

/**
 * `value`, which the test needs to exist.
 * @template T
 * @param {T} value
 * @param {string} [message]
 * @returns {NonNullable<T>}
 */
export function present(value, message = 'expected a value') {
  assert.ok(value !== null && value !== undefined, message)
  return value
}
