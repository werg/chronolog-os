// SPDX-License-Identifier: MIT
// node:test, with Node's spec report. Tests of a file run one after another, after it has loaded.
const process = globalThis.process
const counts = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 }
const failures = []
const started = internal.now()
let suite = { children: [], hooks: { before: [], after: [], beforeEach: [], afterEach: [] }, parent: null }
const root = suite
let scheduled = false

const parse = (name, options, fn) => {
  if (typeof name === 'function') { fn = name; name = fn.name || '<anonymous>'; options = {} }
  else if (typeof options === 'function') { fn = options; options = {} }
  if (typeof name === 'object' && name !== null) { fn = options; options = name; name = fn?.name || '<anonymous>' }
  return { name: name ?? fn?.name ?? '<anonymous>', options: options ?? {}, fn: fn ?? (() => {}) }
}
const write = text => { native.write(1, text) }
const ms = since => `(${(internal.now() - since).toFixed(6).replace(/\.?0+$/, '')}ms)`

function call(fn, context, timeout) {
  return new Promise((resolve, reject) => {
    let done = (error) => error ? reject(error) : resolve()
    // A function that takes a second argument is told how to finish.
    let out
    if (fn.length >= 2) out = fn.call(context, context, done)
    else {
      out = fn.call(context, context)
      Promise.resolve(out).then(resolve, reject)
    }
    if (timeout > 0 && timeout < Infinity) setTimeout(() => reject(new Error(`test timed out after ${timeout}ms`)), timeout).unref()
  })
}
async function hooks(list) { for (const hook of list) await call(hook, {}) }
const each = (node, kind) => { const out = []; for (let s = node; s; s = s.parent) out[kind === 'beforeEach' ? 'unshift' : 'push'](...s.hooks[kind]); return out }

function report(mark, name, since, depth, note = '') {
  write(`${'  '.repeat(depth)}${mark} ${name} ${ms(since)}${note}\n`)
}
async function runTest(node, depth, parent) {
  const since = internal.now()
  const skip = node.options.skip, todo = node.options.todo
  if (skip) { counts.tests++; counts.skipped++; report('﹣', node.name, since, depth, ' # ' + (typeof skip === 'string' ? skip : 'SKIP')); return true }
  let error = null, note = ''
  const subtests = { failed: 0, header: false, chain: Promise.resolve() }
  const context = {
    name: node.name, signal: undefined,
    diagnostic: message => { write(`${'  '.repeat(depth)}ℹ ${message}\n`) },
    skip: message => { note = message ? ' # ' + message : ' # SKIP' },
    todo: message => { note = message ? ' # ' + message : ' # TODO' },
    get assert() { return load('assert') },
    after: fn => cleanup.push(fn),
    beforeEach: fn => mine.before.push(fn),
    afterEach: fn => mine.after.push(fn),
    test(name, options, fn) {
      const child = parse(name, options, fn)
      if (!subtests.header) { subtests.header = true; write(`${'  '.repeat(depth)}▶ ${node.name}\n`) }
      subtests.chain = subtests.chain.then(async () => {
        for (const hook of mine.before) await call(hook, {})
        if (!await runTest(child, depth + 1, parent)) subtests.failed++
        for (const hook of mine.after) await call(hook, {})
      })
      return subtests.chain
    },
  }
  const cleanup = [], mine = { before: [], after: [] }
  try {
    await hooks(each(parent, 'beforeEach'))
    await call(node.fn, context, node.options.timeout)
    await subtests.chain
  } catch (thrown) { error = thrown ?? new Error('test failed') }
  try {
    await subtests.chain
    for (const fn of cleanup) await call(fn, context)
    await hooks(each(parent, 'afterEach'))
  } catch (thrown) { error ??= thrown }
  if (!error && subtests.failed) error = new Error(`${subtests.failed} subtest${subtests.failed > 1 ? 's' : ''} failed`)
  counts.tests++
  if (note.startsWith(' # ') && !error && !todo) counts[note.includes('TODO') ? 'todo' : 'skipped']++
  else if (todo) { counts.todo++; note = ' # ' + (typeof todo === 'string' ? todo : 'TODO') }
  else if (error) { counts.fail++; failures.push({ name: node.name, error, since }) }
  else counts.pass++
  report(error ? '✖' : '✔', node.name, since, depth, note)
  if (error && !todo) write(indented(error, depth + 1))
  return !error || !!todo
}
const indented = (error, depth) => {
  const text = load('inspect').inspect(error)
  return text.split('\n').map(line => '  '.repeat(depth) + line).join('\n') + '\n'
}
async function runSuite(node, depth) {
  const since = internal.now()
  counts.suites++
  if (node.options.skip) { report('﹣', node.name, since, depth, ' # SKIP'); return true }
  write(`${'  '.repeat(depth)}▶ ${node.name}\n`)
  let ok = true
  try {
    await node.collected
    await hooks(node.hooks.before)
    for (const child of node.children) ok = await runNode(child, depth + 1, node) && ok
    await hooks(node.hooks.after)
  } catch (error) {
    ok = false
    counts.fail++
    failures.push({ name: node.name, error, since })
    write(indented(error, depth + 1))
  }
  report(ok ? '✔' : '✖', node.name, since, depth)
  return ok
}
const runNode = (node, depth, parent) => node.children ? runSuite(node, depth) : runTest(node, depth, parent)

async function runAll() {
  await hooks(root.hooks.before)
  const only = root.children.some(c => c.options.only)
  while (root.children.length) {
    const node = root.children.shift()
    if (!only || node.options.only) await runNode(node, 0, root)
  }
  await hooks(root.hooks.after)
  scheduled = false
}
let summed = false
function schedule() {
  if (!summed) {
    summed = true
    process.once('beforeExit', summary)
  }
  if (scheduled || importing) return
  scheduled = true
  setImmediate(() => runAll())
}
function summary() {
  for (const [name, value] of Object.entries(counts)) write(`ℹ ${name} ${value}\n`)
  write(`ℹ duration_ms ${(internal.now() - started).toFixed(6).replace(/\.?0+$/, '')}\n`)
  if (failures.length) {
    write('\n✖ failing tests:\n')
    for (const { name, error, since } of failures) write(`\n✖ ${name} ${ms(since)}\n${indented(error, 1)}`)
    process.exitCode = 1
  }
}

function register(node) {
  suite.children.push(node)
  if (suite === root) schedule()
}
const test = (name, options, fn) => {
  const node = parse(name, options, fn)
  register(node)
  return Promise.resolve()
}
function describe(name, options, fn) {
  const node = { ...parse(name, options, fn), children: [], hooks: { before: [], after: [], beforeEach: [], afterEach: [] }, parent: suite }
  register(node)
  const outer = suite
  suite = node
  try { node.collected = Promise.resolve(node.fn({ name: node.name })) } finally { suite = outer }
  node.collected.catch(() => {})
}
const flag = (fn, key) => (name, options, body) => {
  const node = parse(name, options, body)
  return fn(node.name, { ...node.options, [key]: node.options[key] ?? true }, node.fn)
}
for (const fn of [test, describe]) Object.assign(fn, { skip: flag(fn, 'skip'), todo: flag(fn, 'todo'), only: flag(fn, 'only') })
const hook = kind => fn => { suite.hooks[kind].push(fn) }

let importing = false
/** `node --test`: each file is loaded and its tests run before the next. */
function runFiles(files) {
  importing = true
  summed = true
  const run = async () => {
    for (const file of files) {
      const since = internal.now()
      try {
        await native.compile('(f) => import(f)', '/')(file)
        await runAll()
      } catch (error) {
        counts.tests++
        counts.fail++
        failures.push({ name: file, error, since })
        report('✖', file, since, 0)
        write(indented(error, 1))
      }
    }
    summary()
  }
  run()
}

Object.assign(test, { test, it: test, describe, suite: describe, before: hook('before'), after: hook('after'), beforeEach: hook('beforeEach'), afterEach: hook('afterEach'), runFiles,
  mock: { fn(impl = () => {}) {
    const calls = []
    const spy = function (...args) {
      const record = { arguments: args, this: this }
      calls.push(record)
      try { record.result = impl.apply(this, args) } catch (error) { record.error = error; throw error }
      return record.result
    }
    spy.mock = { calls, callCount: () => calls.length, resetCalls: () => { calls.length = 0 }, mockImplementation: next => { impl = next } }
    return spy
  }, method(object, name, impl) {
    const original = object[name]
    const spy = test.mock.fn(impl ?? original)
    object[name] = spy
    spy.mock.restore = () => { object[name] = original }
    return spy
  } } })
module.exports = test
