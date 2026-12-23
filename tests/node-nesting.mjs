// SPDX-License-Identifier: MIT
// How programs nest calls: each takes the depth. JSON and source text first, they need the most memory for
// the stack they use. For the runs of node (node-depth.test.mjs) and its prompt (node-prompt.test.mjs).
export const nest = 'const nest = n => { let o = 0; for (let i = 0; i < n; i++) o = [o]; return o };'

/** Thousands of levels in a run. @type {Record<string, string>} */
export const KINDS = {
  'JSON.parse': "n => JSON.parse('['.repeat(n) + ']'.repeat(n))",
  'JSON.parse with a reviver': "n => JSON.parse('['.repeat(n) + ']'.repeat(n), (k, v) => v)",
  'JSON.stringify': 'n => JSON.stringify(nest(n))',
  'brackets in source': "n => eval('('.repeat(n) + '1' + ')'.repeat(n))",
  'arrays in source': "n => eval('['.repeat(n) + ']'.repeat(n))",
  'objects in source': "n => new Function('return ' + '{a:'.repeat(n) + '1' + '}'.repeat(n))",
  'blocks in source': "n => new Function('{'.repeat(n) + '}'.repeat(n))",
  'flat': 'n => nest(n).flat(Infinity)',
  'structuredClone': 'n => structuredClone(nest(n))',
  'calls': 'n => { const f = k => k ? 1 + f(k - 1) : 0; return f(n) }',
  'callbacks': 'n => { const f = k => k ? [0].map(() => f(k - 1))[0] : 0; return f(n) }',
  'getters': 'n => { let o = { v: 0 }; for (let i = 0; i < n; i++) { const p = o; o = { get v() { return p.v } } } return o.v }',
}

/** Other ways through the engine. @type {Record<string, string>} */
export const MORE_KINDS = {
  'functions in source': "n => new Function('(function(){'.repeat(n) + '})'.repeat(n))",
  'arrows in source': "n => new Function('return ' + '()=>'.repeat(n) + '1')",
  'arguments in source': "n => new Function('return ' + 'f('.repeat(n) + '1' + ')'.repeat(n))",
  'conditionals in source': "n => new Function('return ' + '0?1:'.repeat(n) + '1')",
  'assignments in source': "n => new Function('a='.repeat(n) + '1')",
  'negations in source': "n => new Function('return ' + '!'.repeat(n) + '1')",
  'else if in source': "n => new Function('if(0);else '.repeat(n) + ';')",
  'templates in source': "n => new Function('return ' + '`${'.repeat(n) + '1' + '}`'.repeat(n))",
  'powers in source': "n => new Function('return ' + '1**'.repeat(n) + '1')",
  'patterns in source': "n => new Function('var ' + '['.repeat(n) + 'a' + ']'.repeat(n) + '=1')",
  'new in source': "n => new Function('return ' + 'new '.repeat(n) + 'x')",
  'classes in source': "n => new Function('class A{static{'.repeat(n) + '}}'.repeat(n))",
  'groups in a pattern': "n => new RegExp('('.repeat(n) + ')'.repeat(n))",
  'lookaheads run': "n => new RegExp('(?='.repeat(n) + 'a' + ')'.repeat(n)).test('a')",
  'sort': "n => { const f = k => k ? [2, 1].sort(() => (f(k - 1), 0))[0] : 0; return f(n) }",
  'replace': "n => { const f = k => k ? 'a'.replace(/a/, () => f(k - 1)) : 0; return f(n) }",
  'toString': "n => { const f = k => k ? String({ toString: () => f(k - 1) }) : '0'; return f(n) }",
  'proxies': "n => { let o = { v: 1 }; for (let i = 0; i < n; i++) o = new Proxy(o, {}); return o.v }",
  'traps': "n => { let o = { v: 1 }; for (let i = 0; i < n; i++) o = new Proxy(o, { get: (t, k) => t[k] }); return o.v }",
  'constructors': "n => { class A { constructor(k) { this.a = k ? new A(k - 1) : 0 } } return new A(n) }",
  'generators': "n => { function* f(k) { if (k) yield* f(k - 1); yield 1 } return [...f(n)] }",
  'async': "n => { let e; const f = async k => { try { if (k) await f(k - 1) } catch (x) { e = x; throw x } }; f(n).catch(() => {}); if (e) throw e }",
  'eval in eval': "n => { globalThis.g = k => k ? eval('g(' + (k - 1) + ')') : 0; return g(n) }",
  'reduce': "n => { const f = k => k ? [1, 2].reduce(() => f(k - 1)) : 0; return f(n) }",
  'reflect': "n => { const f = k => k ? Reflect.apply(f, null, [k - 1]) : 0; return f(n) }",
  'inspect': "n => require('util').inspect(nest(n), { depth: Infinity })",
  'joined': "n => String(nest(n))",
  'instanceof': "n => { let c = class {}; for (let i = 0; i < n; i++) { const p = c; c = { [Symbol.hasInstance]: x => x instanceof p } } return ({}) instanceof c }",
  'long calls': "n => { const f = (k, a, b, c, d, e, g, h) => { const x = [a, b, c].map(v => v); return k ? f(k - 1, ...x, d, e, g, h) + 1 : 0 }; return f(n, 1, 2, 3, 4, 5, 6, 7) }",
  'spread': "n => { const f = (...a) => a[0] ? f(a[0] - 1, ...a.slice(1)) : 0; return f(n, ...new Array(500).fill(1)) }",
}
