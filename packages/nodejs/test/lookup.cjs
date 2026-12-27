'use strict'
// Methods of strings and arrays, fields of objects as they are made, and new functions: each has a short way in the engine, and what doesn't fit it takes the long one
const assert = require('node:assert')
const S = String.prototype, A = Array.prototype, O = Object.prototype
const put = (on, name, how) => { Object.defineProperty(on, name, { configurable: true, ...how }); return () => delete on[name] }

// Strings: their own characters and length, then String.prototype, then Object.prototype
assert.equal('abc'.charCodeAt(1), 98)
assert.equal('abc'.length, 3)
assert.equal('abc'[1], 'b')
assert.equal('abc'['2'], 'c')
assert.equal('abc'[3], undefined)
assert.equal('abc'.nothing, undefined)
assert.equal('abc'.hasOwnProperty('length'), true)
let rope = ''; for (let i = 0; i < 9000; i++) rope += 'xy'
assert.equal(rope.length, 18000); assert.equal(rope.charAt(17999), 'y'); assert.equal(rope.nothing, undefined)
for (const on of [S, O]) {
  let undo = put(on, 'own', { get () { return typeof this + this.length } })
  assert.equal('abc'.own, 'string3')
  undo(); undo = put(on, 'own', { get () { 'use strict'; throw new RangeError('no') } })
  assert.throws(() => 'abc'.own, RangeError)
  undo(); undo = put(on, 'own', { value (x) { return this + x } })
  assert.equal('abc'.own('d'), 'abcd')
  undo(); assert.equal('abc'.own, undefined)
}
// On the prototype a number is a name as any other
let undo = put(S, 5, { value: 'five' }); assert.equal('abc'[5], 'five'); assert.equal('abcdef'[5], 'f'); undo()
undo = put(O, 'length', { value: 77 }); assert.equal('ab'.length, 2); assert.equal((5).length, 77); undo()
assert.throws(() => null.trim(), { message: "Cannot read properties of null (reading 'trim')" })
assert.throws(() => undefined.trim(), { message: "Cannot read properties of undefined (reading 'trim')" })
const text = new String('abc'); text.more = 1
assert.deepEqual([text.more, text.length, text[1], text[7], text.charAt(0), text.none], [1, 3, 'b', undefined, 'a', undefined])

// Arrays, also with holes, of a class of their own and as a prototype
class List extends Array { last () { return this[this.length - 1] } }
assert.equal(List.from([1, 2]).last(), 2)
const holes = [1, , 3]; undo = put(A, 1, { value: 'hole' }); assert.equal(holes[1], 'hole'); undo()
undo = put(O, 'later', { get () { return this.length } }); assert.equal([1, 2, 3].later, 3); undo()
const child = Object.create([7, 8]); assert.deepEqual([child[1], child.length, child.map(x => x + 1), child.none], [8, 2, [8, 9], undefined])
// Names that are numbers for typed arrays, and objects that answer themselves
undo = put(O, 'NaN', { value: 1 }); const up = put(O, 'Infinity', { value: 2 })
assert.deepEqual([new Uint8Array(2).NaN, new Uint8Array(2).Infinity, [].NaN, ''.Infinity], [undefined, undefined, 1, 2]); undo(); up()
const asks = new Proxy([], { get: (_, name) => `asked ${String(name)}` })
assert.equal(asks.map, 'asked map'); assert.equal(Object.create(asks).some, 'asked some')

// Fields: new ones, one twice, on an object that isn't plain, frozen or a proxy
const twice = { a: 1, b: 2, a: 3 }; assert.deepEqual(Object.entries(twice), [['a', 3], ['b', 2]])
assert.deepEqual(Object.getOwnPropertyDescriptor({ a: 1 }, 'a'), { value: 1, writable: true, enumerable: true, configurable: true })
assert.deepEqual(Object.keys({ b: 1, 2: 1, a: 1, 1: 1 }), ['1', '2', 'b', 'a'])
const over = { get a () { return 1 }, a: 2 }; assert.equal(Object.getOwnPropertyDescriptor(over, 'a').value, 2)
assert.equal({ __proto__: null, toString: 1 }.toString, 1)
class Base { constructor (o) { return o } }
class Field extends Base { x = 1 }
assert.throws(() => new Field(Object.freeze({})), TypeError)
assert.deepEqual({ ...new Field({ y: 2 }) }, { y: 2, x: 1 })
assert.deepEqual({ ...new Field(put(O, 'x', { set () { throw new Error('a field is defined, not set') } }) && {}) }, { x: 1 }); delete O.x
const seen = []; new Field(new Proxy({}, { defineProperty: (t, k, d) => { seen.push(k, d.value); return Reflect.defineProperty(t, k, d) } })); assert.deepEqual(seen, ['x', 1])
assert.equal(new Field([1]).x, 1)
assert.throws(() => new Field(new Proxy({}, { defineProperty: () => false })), TypeError)

// New functions
const own = f => Object.getOwnPropertyNames(f)
assert.deepEqual(own(() => 0), ['length', 'name']); assert.deepEqual(own({ m () {} }.m), ['length', 'name']); assert.deepEqual(own(async () => 0), ['length', 'name'])
assert.deepEqual(own(function f (a, b) {}).filter(n => n !== 'arguments' && n !== 'caller'), ['length', 'name', 'prototype'])
assert.deepEqual(own(function * g () {}), ['length', 'name', 'prototype'])
const f = function (a, b = 1, c) {}; assert.deepEqual([f.length, f.name, (() => 0).name, (function () {}).name], [1, 'f', '', ''])
assert.deepEqual(Object.getOwnPropertyDescriptor(f, 'length'), { value: 1, writable: false, enumerable: false, configurable: true })
assert.deepEqual(Object.getOwnPropertyDescriptor(f, 'name'), { value: 'f', writable: false, enumerable: false, configurable: true })
const made = []; for (let i = 0; i < 3000; i++) made.push(function () { return i }); assert.equal(made.reduce((n, g) => n + g(), 0), 4498500)
assert.equal(new made[5]().constructor, made[5])
console.log('lookup ok')
