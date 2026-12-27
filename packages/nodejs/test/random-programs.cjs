'use strict'
// random-programs.cjs <seed> <count>: makes programs of blocks, loops, closures, classes, generators, patterns and methods, runs each and prints what it did.
// Real Node and ours must print the same for the same seed:
//   diff <(node random-programs.cjs 1 4000) <(<ours> random-programs.cjs 1 4000)
// `random-programs.cjs <seed> <count> <n>` prints program <n> instead. What only V8 allows (`for (f() of …)`) isn't made, and of an error only the name counts.
let seed = Number(process.argv[2] ?? 1)
const count = Number(process.argv[3] ?? 4000), only = process.argv[4] === undefined ? -1 : Number(process.argv[4])
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
const pick = from => from[rnd(from.length)], maybe = (n, text) => rnd(n) === 0 ? text : ''
const names = ['a', 'b', 'c', 'd']
let depth = 0, budget = 0, loop = false, label = 0, inside = '', around = [], returns = true

const text = () => pick([`String(${pick(names)})`, `\`<\${${pick(names)}}>\``, "'xyz'", "'a,b,c'"])
const list = () => pick([`[${value()}, 1, 2]`, `[...'abc']`, `[3, ${value()}]`, `Array.from({ length: 3 }, (_, i) => i)`])
function value () {
  const v = pick(names)
  if (depth > 6) return v
  depth++
  const made = pick([
    () => String(rnd(9)), () => String(rnd(9)), () => v, () => v, () => v, () => v, () => `(${v} + ${rnd(5)})`, () => `(typeof ${v})`, () => `(() => ${v})()`,
    () => `${text()}.${pick(['length', 'charCodeAt(1)', "indexOf('b')", 'slice(1)', 'toUpperCase()', "split(',').length", 'at(-1)', 'nothing', "replace('b', x => x + x)", "padStart(5, '-')"])}`,
    () => `${list()}.${pick(['length', 'map(x => x + 1).join()', "join('-')", 'filter(x => x).length', `reduce((x, y) => x + y, ${v})`, 'nothing', 'indexOf(1)', 'concat(4).length', `includes(${v})`])}`,
    () => `({ a: ${value()}, ${pick(names)}: ${value()}, ...{ e: 1 } }).${pick(['a', 'b', 'e'])}`, () => `Object.keys({ x: 1, 2: 2, ${maybe(2, 'x: 3, ')}[${text()}]: ${v} }).join()`,
    () => `({ get g () { return ${value()} }, set g (x) {} }).g`, () => `((x, y = ${value()}, ...z) => [x, y, z.length].join())(${value()}${maybe(2, `, ${value()}, 1`)})`,
    () => `${v}?.length`, () => `(${v} ?? ${value()})`, () => `(${v} ? ${value()} : ${value()})`, () => `(function () { return arguments.length + ${v} })(1, 2)`,
    () => `[...(function * () { yield ${value()}; ${maybe(2, 'return; ')}yield ${v} })()].join()`, () => `new (class { #p = ${value()}; get () { return this.#p } })().get()`,
  ])()
  depth--
  return made
}
function declaration (mine) {
  const free = names.filter(name => !mine.has(name))
  if (!free.length) return `t(${value()})`
  const n = pick(free); mine.add(n)
  return pick([
    () => `let ${n}`, () => `let ${n} = ${value()}`, () => `let ${n} = ${value()}`, () => `const ${n} = ${value()}`, () => `const ${n} = ${value()}`,
    () => `let [${n} = ${value()}] = [${maybe(2, value())}]`, () => `let [[${n} = ${value()}] = [${value()}]] = [${maybe(2, `[${value()}]`)}]`,
    () => `const { ${pick(['x', 'y'])}: ${n} = ${value()}, ...rest${n} } = { x: ${value()} }`, () => `class ${n} { static v = ${value()} }`, () => `function ${n} () { return ${value()} }`,
  ])()
}
const block = () => { const mine = new Set(), out = []; for (let i = 0, n = 1 + rnd(4); i < n; i++) out.push(statement(mine)); return out.join('; ') }
/** The body of a loop: one that `break` and `continue` may leave. */
const turns = head => {
  const was = loop, name = rnd(3) ? '' : `L${++label}`
  loop = true
  if (name) around.push(name)
  const made = `${name && `${name}: `}${head} { if (n++ > 60) throw 0; ${block()} }`
  if (name) around.pop()
  loop = was
  return made
}
function choice () {
  const mine = new Set(), was = loop, cases = []
  loop ||= 'switch'
  for (let i = 0, n = 2 + rnd(3); i < n; i++) cases.push(`${i === 1 && !rnd(5) ? 'default' : `case ${i}`}: ${statement(mine)}; ${statement(mine)}${maybe(2, '; break')}`)
  loop = was
  return `switch (${pick(['n % 3', 'n++ % 4', String(rnd(4))])}) { ${cases.join('; ')} }`
}
/** A function's body: it can't leave the loop around the function. */
const body = (kind = '') => {
  const was = [loop, inside, around, returns]
  loop = false; inside = kind; around = []; returns = kind !== 'static'
  const made = block();
  [loop, inside, around, returns] = was
  return made
}
function statement (mine) {
  if (--budget < 0 || depth > 5) return `t(${value()})`
  depth++
  const v = pick(names)
  const made = pick([
    ...Array(7).fill(() => declaration(mine)), ...Array(3).fill(() => `t(${value()})`), () => `${v} = ${value()}`,
    () => pick([`${v}++`, `${v} += ${value()}`, `t(--${v})`, `[${v}] = [${value()}]`, `({ x: ${v} = ${value()} } = {})`, `${v} ??= ${value()}`]), () => `{ ${block()} }`,
    () => turns(`for (let ${v} = 0; ${v} < 3; ${v}++)`), () => turns(`for (let ${v} = 0; ${v}++ < 3;)`), () => turns(`for (${pick(['let', 'const'])} ${pick([`${v} of ${list()}`, `[${v} = ${value()}] of [[], [${value()}]]`])})`),
    () => turns(`for (const ${v} in { x: ${value()}, y: 1 })`), () => turns(`while (n++ % ${2 + rnd(3)})`),
    () => turns(`for (let ${v} = 0, g = () => ${v}; ${v} < 3; ${pick([`${v}++`, `f.push(() => ${v}), ${v}++`])})`).replace('if (n++ > 60) throw 0;', 'if (n++ > 60) throw 0; f.push(g);'),
    () => inside === 'async' ? turns(`for await (const ${v} of [${value()}, 1])`) : turns(`do`) + ` while (n++ % 3)`,
    () => around.length ? `if (n++ & 1) ${pick(['continue', 'break'])} ${pick(around)}` : `t(${value()})`, () => `if (n++ & 1) ${returns ? pick(['return', 'throw']) : 'throw'} ${value()}`,
    () => `try { ${block()} } finally { ${block()} }`, choice, choice,
    () => `try { ${block()} } catch (e) { t(e.name); ${block()} }${maybe(2, ` finally { ${block()} }`)}`, () => `if (${pick(['n & 1', 'n++ & 1', value()])}) { ${block()} } else { ${block()} }`,
    () => `f.push(() => { ${maybe(2, `${v} = ${value()}; `)}return ${v} })`, () => `if (f.length && n++ < 99) t(f[${pick(['f.length - 1', '0'])}]())`,
    () => loop === true ? `if (n++ & 1) ${pick(['continue', 'break'])}` : (at => `${at}: { ${block()}; if (n++ & 1) break ${at}; ${block()} }`)(`L${++label}`),
    () => `eval(${JSON.stringify(`t(${value()})`)})`, () => `(() => { ${body()}${maybe(2, `; return t(${value()})`)} })()`,
    () => `for (const x of (function * () { ${body('generator')} })()) { if (n++ > 60) throw 0; t(x) }`, () => inside === 'generator' ? `${maybe(2, 't(')}yield ${value()}`.replace(/^t\((.*)$/su, 't($1)') : `t(${value()})`,
    () => `later.push(async () => { ${body('async')} })`, () => inside === 'async' ? pick([`await ${value()}`, `t(await ${value()})`]) : `t(${value()})`,
    () => (at => `const ${at} = class { static m () { ${body()} } ${maybe(2, `static { ${body('static')} } `)}get x () { return ${value()} } }; t(new ${at}().x); ${at}.m()`)(`K${++label}`),
  ])()
  depth--
  return made
}

const show = of => typeof of === 'function' ? 'fn' : typeof of === 'string' ? of.replace(/class[^]*|function[^]*|\(?\(\) =>[^]*/u, 'fn').slice(0, 60) : typeof of === 'object' && of ? 'object' : String(of)
const named = error => error instanceof Error ? error.name : show(error)
;(async () => {
  for (let i = 0; i < count; i++) {
    depth = 0; budget = 6 + rnd(30); loop = false; label = 0; inside = ''; around = []; returns = true
    // One in four is strict and doesn't have the names as parameters
    const strict = !(i & 3), program = `${strict ? '"use strict"; ' : ''}let n = 0; { ${block()} } { ${block()} }`
    if (only >= 0) { if (i === only) console.log(program); continue }
    const seen = [], f = [], later = []
    let end
    const t = of => { if (seen.length > 200) throw 1; seen.push(show(of)) }
    try { end = show(new Function('t', 'f', 'later', ...(strict ? [] : names), program)(t, f, later, 1, 2, 'x', 4)) } catch (error) { end = named(error) }
    for (const run of later.slice(0, 5)) await run().catch(error => seen.push(named(error)))
    console.log(`${i} ${end} ${seen.join()}`)
  }
})()
