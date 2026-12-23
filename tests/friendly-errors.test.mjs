// SPDX-License-Identifier: MIT
// Every code the OS can surface reads as plain words with a next step (packages/wasm-os/src/
// friendly-errors.mjs). The scan reads this package's sources and the Chronolog bundles the OS
// runs on, so a new code without an entry fails here instead of reaching a person as a bare code.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  COMMON_COMMAND_HINTS, CPU_LIMIT_STATUS, ERROR_MESSAGES, explainFailure, explainLimit, explainMissingCommand,
  explainMissingModule, failureCodes, hasOwnMessage, MISSING_COMMAND_FALLBACK, TIME_LIMIT, wheelhouseNames,
} from '../packages/wasm-os/src/friendly-errors.mjs'
import { present } from './present.mjs'

const ROOT = join(import.meta.dirname, '..')
const SRC = join(ROOT, 'packages/wasm-os/src')
const CHRONOLOG = join(ROOT, 'node_modules/@chronolog')
const read = path => readFileSync(path, 'utf8')
const files = (dir, re) => readdirSync(dir).filter(name => re.test(name)).map(name => join(dir, name))

// Strings shaped like codes that are not failures: environment variables, import specifiers,
// export names and constants. A new entry here needs a reason as good as these.
const NOT_CODES = new Set([
  'CHRONOLOG_ACCOUNTS', 'CHRONOLOG_IDENTITY', 'CHRONOLOG_JET_MODULES', 'CHRONOLOG_OS_TOPIC', 'CHRONOLOG_PACKAGES', 'CHRONOLOG_PACKAGE_NEEDS', 'CHRONOLOG_NIX_CATALOGUE',
  'CHRONOLOG_PRINCIPAL', 'CHRONOLOG_WASI_PROVER', 'CHRONOLOG_JS_MODULES', 'CHRONOLOG_KERNEL_IPYTHON',
  'PIP_DISABLE_PIP_VERSION_CHECK', 'PIP_NO_CACHE_DIR', 'PIP_COMPILE', 'PIP_ONLY_BINARY', 'PIP_PROGRESS_BAR', 'SUDO_UID', 'SUDO_USER', 'NO_COLOR', 'PIP_FIND_LINKS',
  'PIP_PREFER_BINARY', 'CHRONOLOG_PYTHON_LIBDIRS', 'SOURCE_DATE_EPOCH', 'CHRONOLOG_JETS', 'CHRONOLOG_WASI_JET', 'CHRONOLOG_IMAGE_CACHE', 'CHRONOLOG_IMAGE_CACHE_MAX_BYTES', 'STARTER_PACKAGES',
  // Chronolog's restart signals: a run that meets one is run again from the start, never refused
  'HOST_READ_PENDING', 'PENDING_WASM_COMPILE',
  'DEFAULT_SETTLEMENT', 'OWNER_SETTLEMENT', 'RESULTS_KEPT', 'WASM_CONTINUATION_SIGNAL_EXPORT', 'ERR_MODULE_NOT_FOUND',
  'chronolog:crypto', 'chronolog:derive', 'chronolog:prolly', 'chronolog:pages', 'chronolog:blob', 'chronolog:sqlite',
  'chronolog:cas', 'chronolog:machine', 'chronolog:wasm', 'chronolog:presence', 'chronolog:evidence', 'chronolog:visibility',
])
const UPPER = /['"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)/gu
const NAMESPACED = /['"`]((?:os|wasi|vm|proc|vfs|sql|http|derive|chronolog|kernel):[a-z][a-z0-9_]*(?::[a-z][a-z0-9_]*)?)['"`:]/gu

/** The codes in this package's sources (JS and the Python helpers the guest runs). */
export function localCodes() {
  const codes = new Set()
  for (const path of files(SRC, /\.(?:mjs|py)$/u)) {
    if (path.endsWith('friendly-errors.mjs')) continue
    const text = read(path)
    for (const [, code] of text.matchAll(UPPER)) codes.add(code)
    for (const [, code] of text.matchAll(NAMESPACED)) codes.add(code)
    // The notebook kernel's refusals carry `kernel:<code>`.
    for (const [, code] of text.matchAll(/refusal\('([a-z_]+)'/gu)) codes.add('kernel:' + code)
  }
  return [...codes].filter(code => !NOT_CODES.has(code)).sort()
}

/** The codes Chronolog's runtime can put in an outcome the OS passes on. */
export function upstreamCodes() {
  const codes = new Set()
  const bundles = [...files(join(CHRONOLOG, 'materializer/dist'), /\.mjs$/u), ...files(join(CHRONOLOG, 'peer-session/chunks'), /\.mjs$/u)]
  assert.ok(bundles.length > 1, 'Chronolog bundles are missing: run npm ci --ignore-scripts')
  for (const path of bundles) {
    for (const [, code] of read(path).matchAll(/["']((?:wasi|vm|proc|vfs|sql|http|derive|chronolog):[a-z][a-z0-9_]*(?::[a-z][a-z0-9_]*)?)["']/gu)) codes.add(code)
  }
  // Errors whose class declares its code (FUEL_EXHAUSTED, WASM_MODULE_REJECTED, ...).
  const types = join(CHRONOLOG, 'materializer/types/packages/materializer/src')
  for (const path of files(types, /\.d\.ts$/u)) for (const [, code] of read(path).matchAll(/readonly code: "([A-Z_]+)"/gu)) codes.add(code)
  return [...codes].filter(code => !NOT_CODES.has(code)).sort()
}

test('the scan finds the codes it must (a scanner that reads nothing proves nothing)', () => {
  const local = localCodes(), upstream = upstreamCodes()
  for (const code of ['OS_EXEC_REFUSED', 'os:write_denied', 'kernel:budget', 'http:too_large', 'REGISTRY_PACKAGE_NOT_FOUND']) assert.ok(local.includes(code), code)
  for (const code of ['wasi:fuel_exhausted', 'proc:compute_denied', 'vfs:path_locked', 'chronolog:unauthorized', 'WASM_MODULE_REJECTED', 'FUEL_EXHAUSTED']) assert.ok(upstream.includes(code), code)
  assert.ok(local.length > 150 && upstream.length > 100, `${local.length} local, ${upstream.length} upstream`)
})

test('every code the OS can surface has plain words and a next step', () => {
  const unexplained = []
  for (const code of [...localCodes(), ...upstreamCodes()]) {
    const explained = explainFailure(code)
    // `vm:missing_method:query` reads as its first two parts.
    if (!explained?.title || !explained.next || !code.startsWith(explained.code)) unexplained.push(code)
  }
  assert.deepEqual(unexplained, [])
})

// The codes a Desktop visitor meets in a terminal, job, notebook, pip or a file window each have
// words of their own, not only their family's.
test('codes a visitor meets have an entry of their own', () => {
  const reachable = [...localCodes(), ...upstreamCodes()].filter(code =>
    /^(?:os|wasi|proc|vfs|http|kernel|chronolog):/u.test(code) || /^(?:OS_EXEC_|HTTP_|PYPI_|REGISTRY_PACKAGE_|PROC_NOT|WASM_MODULE|FUEL_|STACK_)/u.test(code))
  const family = reachable.filter(code => !hasOwnMessage(code) && !/^proc:invalid_(?:capabilities|checkpoint_selector|initial_\w+|packages)$|^proc:program_ref_required$|^vfs:(?:invalid_(?:policy|ref|strategy)|page_size_mismatch|unknown_action)$|^HTTP_(?:BODY_REF_INVALID|INVALID|OWNER_REQUIRED|PROJECTION_INVALID)$|^wasi:(?:invalid_\w+|unknown_entry|trap)$|^chronolog:invalid_answer$|^(?:os|proc):wasi$/u.test(code))
  assert.deepEqual(family, [])
})

test('a fold waiting for an older private key reads as a friendly wait; another interruption does not', () => {
  const wait = /^Waiting for access to older content from another member/u
  // The structured interruption (`interruptedFolds`), and its message as an error carries it
  const folded = present(explainFailure({ domain: 'notes', reason: 'key-missing', missing: [], key: { group: 'g', epoch: 2 },
    message: 'FOLD_INTERRUPTED: waiting for the key of group g epoch 2 (PRIVATE_CONTENT_GET:CONTENT_KEY_MISSING)' }))
  assert.equal(folded.kind, 'pending')
  assert.match(folded.title, wait)
  assert.equal(folded.code, 'CONTENT_KEY_MISSING')
  assert.equal(present(explainFailure(new Error('FOLD_INTERRUPTED: host fault: PRIVATE_CONTENT_SEAL:CONTENT_KEY_MISSING (before fact ab)'))).kind, 'pending')
  assert.equal(present(explainFailure({ reason: 'key-missing', missing: [] })).kind, 'pending')
  // Nearest other: a host fault is still an interruption, not a wait for a member
  const fault = present(explainFailure({ reason: 'host-fault', missing: [], message: 'FOLD_INTERRUPTED: host fault: PRIVATE_CONTENT_GET:CONTENT_CLOSED' }))
  assert.equal(fault.code, 'FOLD_INTERRUPTED')
  assert.equal(fault.kind, 'unavailable')
  // Only what passes says that it continues by itself: a fault of the run itself stays
  const [passing, stays] = [fault, present(explainFailure({ reason: 'host-fault', missing: [], message: 'FOLD_INTERRUPTED: host fault: the runner failed (before fact ab)' }))]
  assert.match(passing.next, /by itself/u)
  assert.match(present(explainFailure({ reason: 'missing-content', missing: ['ab'], message: 'FOLD_INTERRUPTED: missing content ab' })).next, /by itself/u)
  assert.equal(stays.code, 'FOLD_STOPPED')
  assert.doesNotMatch(stays.title + stays.next, /by itself/u)
})

test('a concurrent edit and a malformed check give different guidance', () => {
  assert.equal(present(explainFailure('OS_EXEC_REFUSED:proc:state_moved')).kind, 'conflict')
  assert.equal(present(explainFailure('proc:wrong_tree')).kind, 'conflict')
  for (const code of ['proc:invalid_process_expectation', 'vfs:invalid_read_set']) {
    assert.equal(present(explainFailure(code)).kind, 'internal')
    assert.ok(hasOwnMessage(code))
  }
})

test('the innermost known code explains a nested failure, and the whole text stays in details', () => {
  const nested = present(explainFailure('OS_EXEC_REFUSED:proc:compute_denied'))
  assert.equal(nested.code, 'proc:compute_denied', 'the innermost code explains a nested failure')
  assert.deepEqual(nested.codes, ['OS_EXEC_REFUSED', 'proc:compute_denied'])
  assert.equal(nested.kind, 'denied')
  assert.equal(nested.details, 'OS_EXEC_REFUSED:proc:compute_denied')
  // An unknown inner reason falls back to the outer code's own words.
  assert.equal(present(explainFailure('OS_EXEC_REFUSED:refused')).code, 'OS_EXEC_REFUSED')
  // The OS topic's prefix on a runner code.
  const fuel = present(explainFailure({ outcome: 'rejected', rejectionCode: 'os:wasi:fuel_exhausted' }))
  assert.equal(fuel.title, ERROR_MESSAGES['wasi:fuel_exhausted'].title, 'the os: topic prefix on a runner code')
  assert.equal(fuel.kind, 'limit-time')
  assert.equal(present(explainFailure({ reason: 'vfs:path_locked' })).kind, 'denied')
  assert.equal(present(explainFailure(Object.assign(new Error('Interrupted.'), { code: 'kernel:interrupted' }))).code, 'kernel:interrupted')
  assert.deepEqual(failureCodes('REGISTRY_PACKAGE_NOT_FOUND:foo then os:unknown_package'), ['REGISTRY_PACKAGE_NOT_FOUND', 'os:unknown_package'])
  assert.equal(present(explainFailure('IMPORT_HTTP_404')).kind, 'network')
  // A program the continuation compiler cannot transform is refused in words, whatever the expression.
  assert.equal(present(explainFailure(new Error('WASM_CONTINUATION_UNSUPPORTED:expression_7'))).code, 'WASM_CONTINUATION_UNSUPPORTED')
  assert.equal(present(explainFailure(new Error('WASM_CONTINUATION_UNSUPPORTED:expression_7'))).kind, 'denied')
  // Chronolog's compile budget, as a recorded refusal and as the error a build or a host throws:
  // its own words, not the generic module refusal.
  const tooComplex = present(explainFailure({ outcome: 'rejected', rejectionCode: 'os:wasi:module_too_complex:function_3014:locals_39246:blocks_18509' }))
  assert.equal(tooComplex.code, 'os:wasi:module_too_complex')
  assert.match(tooComplex.title, /too complex to compile safely/u)
  assert.match(tooComplex.next, /-O2, or wasm-opt --coalesce-locals/u)
  const thrown = Object.assign(new Error('WASM_MODULE_REJECTED:compile_cost: function 3014 has 39246 locals and 18509 blocks'),
    { code: 'WASM_MODULE_REJECTED', rejection: 'wasi:module_too_complex:function_3014:locals_39246:blocks_18509' })
  assert.equal(present(explainFailure(thrown)).code, 'wasi:module_too_complex', "a module refusal's recorded rejection")
  // Nearest rejected: another module refusal keeps the generic words.
  assert.equal(present(explainFailure(Object.assign(new Error('WASM_MODULE_REJECTED:import'), { code: 'WASM_MODULE_REJECTED' }))).code, 'WASM_MODULE_REJECTED')
})

test('engine text never becomes the explanation: the same failure reads the same in every engine', () => {
  // V8, SpiderMonkey and JavaScriptCore word a stack overflow differently.
  const engines = ['RangeError: Maximum call stack size exceeded', 'InternalError: too much recursion', 'RangeError: Maximum call stack size exceeded.']
  for (const text of engines) assert.equal(explainFailure(new Error(text)), null)
  const coded = engines.map(text => explainFailure(Object.assign(new Error(text), { code: 'vm:stack_exhausted' })))
  assert.equal(new Set(coded.map(e => JSON.stringify([present(e).code, present(e).title, present(e).next]))).size, 1)
  assert.ok(!coded.some(e => /recursion|call stack/u.test(present(present(e).details))), 'details hold the code, not the message')
  // Nothing to explain: no code, no limit.
  assert.equal(explainFailure('ls: cannot access'), null)
  assert.equal(explainFailure(null), null)
})

test('the time limit: SIGXCPU status 152 or the shell line, in DX19 words', () => {
  const line = present(explainLimit({ stderr: 'partial output\nsh: python3: CPU time limit exceeded\n' }))
  assert.deepEqual([line.kind, line.command, line.title, line.next], ['limit-time', 'python3', 'This program reached its time limit.',
    'Press Ctrl-C to stop a running job; very long work may need a higher limit set by its package.'])
  assert.equal(explainFailure({ status: CPU_LIMIT_STATUS, stderr: '' })?.code, 'SIGXCPU', 'status 152 is the time limit')
  // Nearest rejected: another signal's status and an ordinary failure are not a time limit.
  assert.equal(explainLimit({ status: 130, stderr: '' }), null)
  assert.equal(explainLimit({ status: 1, stderr: 'sh: cat: x: No such file' }), null)
  assert.equal(present(explainFailure('wasi:memory_limit')).kind, 'limit-memory')
  // A run over the page's limit says who raises it
  assert.match(ERROR_MESSAGES['wasi:fuel_exhausted'].next, /owner of the page can raise the limit .*policy\.maxFuel/u)
  for (const code of ['vm:fuel_exhausted', 'FUEL_EXHAUSTED', 'proc:fuel_budget', 'kernel:budget']) {
    assert.equal(ERROR_MESSAGES[code].title, TIME_LIMIT.title, code)
  }
})

const WHEELHOUSE = { format: 'chronolog-wheelhouse/v1', wheels: [
  { file: 'numpy-2.3.1-cp313-cp313-wasi_0_0_0_wasm32.whl' }, { file: 'pandas-2.3.0-cp313-cp313-wasi_0_0_0_wasm32.whl' },
  { file: 'pillow-11.2.1-cp313-cp313-wasi_0_0_0_wasm32.whl' }, { file: 'asciichartpy-1.5.25-py3-none-any.whl' },
] }

test('command not found: a close installed command, a wheel or a registry package; nothing invented', () => {
  const wheels = wheelhouseNames(WHEELHOUSE)
  assert.deepEqual(wheels, ['asciichartpy', 'numpy', 'pandas', 'pillow'])
  const commands = ['ls', 'cat', 'python', 'python3', 'py', 'sqlite3', 'jq', 'rg']
  const typo = present(explainMissingCommand('sh: pyhton: command not found\n', { commands, wheels }))
  assert.equal(typo.title, 'There is no command called pyhton.')
  assert.deepEqual(typo.suggestions.map(s => s.run), ['python', 'python3'])
  const wheel = present(explainMissingCommand('sh: numpy: command not found', { commands, wheels }))
  assert.deepEqual(wheel.suggestions, [{ kind: 'pip', run: 'pip install numpy',
    text: 'numpy is a Python package. Install it with pip install numpy, then use it from python3.' }])
  const pkg = present(explainMissingCommand('sh: duckdb: command not found', { commands, wheels, installable: { duckdb: 'pkg install duckdb' } }))
  assert.deepEqual(pkg.suggestions.map(s => s.run), ['pkg install duckdb'])
  const guest = present(explainMissingCommand('sh: duckdb: command not found', { commands, installable: { duckdb: 'pkg install duckdb' }, canInstall: false }))
  assert.equal(guest.suggestions[0].run, undefined)
  assert.match(guest.suggestions[0].text, /Ask the owner or an admin to install it\./u)
  // Nearest rejected: an unknown name gets no suggestion at all, only the clean fallback hint, and other lines are not this.
  const unknown = present(explainMissingCommand('sh: frobnicate: command not found', { commands, wheels }))
  assert.deepEqual(unknown.suggestions, [])
  assert.equal(unknown.fallback, MISSING_COMMAND_FALLBACK)
  assert.equal(explainMissingCommand('sh: cat: x: No such file or directory', { commands }), null)

  // Semantic UNIX-to-sandbox hints are filtered against installed commands.
  assert.ok(Object.hasOwn(COMMON_COMMAND_HINTS, 'vim'))
  const vimWithNano = present(explainMissingCommand('sh: vim: command not found', { commands: ['ls', 'nano'] }))
  assert.equal(vimWithNano.suggestions[0].kind, 'hint')
  assert.equal(vimWithNano.suggestions[0].run, 'nano')
  assert.match(vimWithNano.suggestions[0].text, /nano.*File Explorer/u)
  const vimWithoutNano = present(explainMissingCommand('sh: vim: command not found', { commands: ['ls'] }))
  assert.equal(vimWithoutNano.suggestions[0].run, undefined)
  assert.doesNotMatch(vimWithoutNano.suggestions[0].text, /\bnano\b/u)
  assert.match(vimWithoutNano.suggestions[0].text, /File Explorer/u)

  const aptHint = present(explainMissingCommand('sh: apt: command not found', { commands: ['npm', 'pip', 'cargo'] }))
  assert.match(aptHint.suggestions[0].text, /npm install.*pip install.*cargo add/u)
  const aptMinimal = present(explainMissingCommand('sh: brew: command not found', { commands: ['ls'] }))
  assert.doesNotMatch(aptMinimal.suggestions[0].text, /npm install|pip install|cargo add/u)
  assert.match(aptMinimal.suggestions[0].text, /ls \/pkg/u)

  assert.match(present(explainMissingCommand('sh: htop: command not found', { commands })).suggestions[0].text, /Process Manager/u)
  assert.match(present(explainMissingCommand('sh: sudo: command not found', { commands })).suggestions[0].text, /without sudo/u)
  assert.match(present(explainMissingCommand('sh: man: command not found', { commands: ['help'] })).suggestions[0].text, /--help.*help/u)
  assert.equal(present(explainMissingCommand('sh: ll: command not found', { commands: ['ls', 'ln'] })).suggestions[0].run, 'ls -la')

  // Authority & session codes translate cleanly even inside multi-word errors.
  assert.equal(present(explainFailure('AUTHORITY_UNAUTHORIZED: defining a role needs govern')).kind, 'denied')
  assert.equal(present(explainFailure('GUEST_RATE_LIMITED: slow down')).kind, 'unavailable')
  assert.equal(present(explainFailure('LOG_OWNER_UNREACHABLE: timed out')).kind, 'network')
})

test('a missing Python module suggests pip only for a wheel the image has', () => {
  const wheels = wheelhouseNames(WHEELHOUSE)
  assert.deepEqual(present(explainMissingModule("ModuleNotFoundError: No module named 'PIL'", { wheels, notebook: true })).suggestions,
    [{ kind: 'pip', text: 'Install it: %pip install pillow', run: '%pip install pillow' }])
  assert.equal(present(explainMissingModule("ModuleNotFoundError: No module named 'pandas.core'", { wheels })).dist, 'pandas')
  assert.equal(explainMissingModule("ModuleNotFoundError: No module named 'sklearn'", { wheels }), null, 'pip is suggested only for a wheel the image has')
})

test('moderation refusals read as who may do what, not as a window conflict', () => {
  const said = code => { const e = explainFailure(code); return e && [e.kind, e.title] }
  assert.deepEqual(said('sudo:voter_not_allowed'), ['denied', 'Only members of this page ask for root or vote on it.'])
  assert.deepEqual(said('rejected: wm:guest_read_only'), ['denied', 'An administrator made this window watch-only for guests.'])
  assert.deepEqual(said('wm:room_full'), ['denied', 'The shared desktop is full.'])
  // Nearest case: another window code keeps the window family's words
  assert.deepEqual(said('wm:pinned_window'), ['conflict', 'The window could not be changed.'])
  // And a sudo-shaped word inside prose is not a code
  assert.equal(explainFailure('pseudo:voter_not_allowed'), null)
})

test('a refused process step says which limit it was, also through the notebook kernel', () => {
  for (const [code, limit] of [['proc:wasi:output_too_large', 'wasi:output_too_large'], ['proc:wasi:trapped', 'wasi:trapped']]) {
    assert.equal(present(explainFailure(code)).title, present(explainFailure(limit)).title)
    assert.equal(present(explainFailure({ code: 'kernel:refused', reason: code })).title, present(explainFailure(limit)).title)
  }
  assert.equal(present(explainFailure({ code: 'kernel:refused' })).code, 'kernel:refused')
  assert.equal(present(explainFailure('proc:wasi:something_new')).title, 'A program stopped unexpectedly.')
})
