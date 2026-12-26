import assert from 'node:assert/strict'

/** `value`, which the test needs to exist. */
export function present<T>(value: T, message: string = 'expected a value'): NonNullable<T> {
  assert.ok(value !== null && value !== undefined, message)
  return value
}
