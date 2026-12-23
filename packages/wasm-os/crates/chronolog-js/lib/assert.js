// SPDX-License-Identifier: MIT
// node:assert and node:assert/strict.
const { deep } = load('equal')
const show = v => load('inspect').inspect(v, { depth: 1000, maxArrayLength: null, sorted: true })

class AssertionError extends Error {
  constructor({ message, actual, expected, operator }) {
    const generated = message === undefined
    if (generated) {
      message = operator === 'ok' ? `The expression evaluated to a falsy value: ${show(actual)}`
        : operator === 'strictEqual' ? `Expected values to be strictly equal:\n\n${show(actual)} !== ${show(expected)}\n`
        : operator === 'deepStrictEqual' ? `Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ ${show(actual).replaceAll('\n', '\n+ ')}\n- ${show(expected).replaceAll('\n', '\n- ')}\n`
        : `${show(actual)} ${operator} ${show(expected)}`
    }
    super(message)
    Object.assign(this, { generatedMessage: generated, code: 'ERR_ASSERTION', actual, expected, operator })
  }
  get name() { return 'AssertionError' }
  set name(value) { Object.defineProperty(this, 'name', { value, writable: true, configurable: true }) }
}
const check = (pass, actual, expected, operator, message) => {
  if (pass) return
  if (message instanceof Error) throw message
  throw new AssertionError({ message, actual, expected, operator })
}
function matches(error, expected, message, operator) {
  if (expected === undefined || typeof expected === 'string') return
  if (expected instanceof RegExp) {
    check(expected.test(String(error)), error, expected, operator, message ?? `The input did not match the regular expression ${expected}. Input:\n\n${show(String(error))}\n`)
  } else if (typeof expected === 'function') {
    if (expected.prototype !== undefined && error instanceof expected) return
    if (Error.isPrototypeOf(expected) || expected === Error) throw error
    check(expected.call({}, error) === true, error, expected, operator, message)
  } else {
    for (const key of Object.keys(expected)) {
      const pass = expected[key] instanceof RegExp && typeof error?.[key] === 'string' ? expected[key].test(error[key]) : deep(error?.[key], expected[key], true)
      check(pass, error, expected, operator, message)
    }
  }
}
const ok = (...args) => check(!!args[0], args[0], true, 'ok', args.length ? args[1] : 'No value argument passed to `assert.ok()`')
function throws(fn, expected, message) {
  try { fn() } catch (error) { return matches(error, expected, typeof expected === 'string' ? expected : message, 'throws') }
  check(false, undefined, expected, 'throws', 'Missing expected exception' + (typeof expected === 'string' ? `: ${expected}` : message ? `: ${message}` : '.'))
}
async function rejects(input, expected, message) {
  try { await (typeof input === 'function' ? input() : input) } catch (error) { return matches(error, expected, typeof expected === 'string' ? expected : message, 'rejects') }
  check(false, undefined, expected, 'rejects', 'Missing expected rejection' + (typeof expected === 'string' ? `: ${expected}` : message ? `: ${message}` : '.'))
}
function doesNotThrow(fn, expected, message) {
  try { fn() } catch (error) { check(false, error, expected, 'doesNotThrow', `Got unwanted exception${message ? ': ' + message : '.'}\nActual message: "${error?.message}"`) }
}
async function doesNotReject(input, expected, message) {
  try { await (typeof input === 'function' ? input() : input) } catch (error) { check(false, error, expected, 'doesNotReject', `Got unwanted rejection${message ? ': ' + message : '.'}\nActual message: "${error?.message}"`) }
}
const fail = (message = 'Failed') => { throw message instanceof Error ? message : new AssertionError({ message, operator: 'fail' }) }
const match = (text, pattern, message) => check(pattern.test(text), text, pattern, 'match', message ?? `The input did not match the regular expression ${pattern}. Input:\n\n${show(text)}\n`)
const doesNotMatch = (text, pattern, message) => check(!pattern.test(text), text, pattern, 'doesNotMatch', message)
const ifError = value => { if (value !== null && value !== undefined) throw value instanceof Error ? value : new AssertionError({ message: `ifError got unwanted exception: ${value}`, operator: 'ifError' }) }
const strictEqual = (a, b, message) => check(Object.is(a, b), a, b, 'strictEqual', message)
const notStrictEqual = (a, b, message) => check(!Object.is(a, b), a, b, 'notStrictEqual', message)
const deepStrictEqual = (a, b, message) => check(deep(a, b, true), a, b, 'deepStrictEqual', message)
const notDeepStrictEqual = (a, b, message) => check(!deep(a, b, true), a, b, 'notDeepStrictEqual', message)
const common = { ok, throws, rejects, doesNotThrow, doesNotReject, fail, match, doesNotMatch, ifError, strictEqual, notStrictEqual, deepStrictEqual, notDeepStrictEqual, AssertionError }
const loose = Object.assign((...args) => ok(...args), common, {
  equal: (a, b, message) => check(a == b || Number.isNaN(a) && Number.isNaN(b), a, b, '==', message),
  notEqual: (a, b, message) => check(!(a == b || Number.isNaN(a) && Number.isNaN(b)), a, b, '!=', message),
  deepEqual: (a, b, message) => check(deep(a, b, false), a, b, 'deepEqual', message),
  notDeepEqual: (a, b, message) => check(!deep(a, b, false), a, b, 'notDeepEqual', message),
})
const strict = Object.assign((...args) => ok(...args), common, { equal: strictEqual, notEqual: notStrictEqual, deepEqual: deepStrictEqual, notDeepEqual: notDeepStrictEqual })
strict.strict = strict
loose.strict = strict
module.exports = loose
