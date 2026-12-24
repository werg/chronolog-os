// SPDX-License-Identifier: MIT
// One run through the native engine and through the canonical one, compared whole: exit, output,
// drive writes, reads and fuel. The programs are the image's own (real uses, commands of the shell)
// and small ones generated from a seed. tests/jet-differential.test.mjs runs a few of them,
// scripts/jet-difftest.mjs as many as asked.
import binaryen from 'binaryen'
import * as k from '@chronolog/peer-session/kernel'
import { REAL_USES } from '../../packages/nix-autoport/real-uses.mjs'
import { commandsOf, scriptFor } from '../../packages/nix-autoport/run-real-uses.mjs'
import { registerJets } from '../../packages/wasi-jet/index.mjs'
import { openJobOs, osDevConfig } from '../job-helpers.mjs'

/** @typedef {Parameters<typeof k.executeWasiProcV3>[0]} RunOptions */
/** @typedef {{ name: string, engine: 'native' | 'canonical', difference: string | null, outcome: string }} Compared `engine`: which one answered the native run */

/** The first place where two JSON values differ. @returns {string | null} */
export function firstDifference(/** @type {any} */ a, /** @type {any} */ b, path = '') {
  if (Object.is(a, b)) return null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return `${path || 'result'}: native ${JSON.stringify(a)?.slice(0, 200)}, canonical ${JSON.stringify(b)?.slice(0, 200)}`
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const found = firstDifference(a[key], b[key], path ? `${path}.${key}` : key)
    if (found) return found
  }
  return null
}

/** What a run gave, a failure of the device included: that is no outcome, so both engines must fail alike or neither. */
const outcomeOf = (/** @type {RunOptions} */ options) => k.executeWasiProcV3(options).then(
  ({ output, reads }) => JSON.parse(JSON.stringify({ output, reads })), error => ({ threw: String(error?.message ?? error) }))

/** @param {string} name @param {RunOptions} options @returns {Promise<Compared>} */
export async function compareEngines(name, options) {
  const jetRegistry = new k.JetRegistry()
  const [jet] = registerJets(jetRegistry, { programHashes: [k.parseCasRef(options.descriptor.program)] })
  let answered = false
  jetRegistry.register(/** @type {any} */ ({ ...jet, async invoke(/** @type {any} */ input) {
    const outcome = await jet.invoke(input)
    answered = true
    return outcome
  } }))
  const native = await outcomeOf({ ...options, jetRegistry })
  const canonical = await outcomeOf(options)
  return { name, engine: answered && jet.stats().instances > 0 ? 'native' : 'canonical', difference: firstDifference(native, canonical),
    outcome: canonical.threw ?? canonical.output.rejected ?? `exit ${canonical.output.exitCode}` }
}

/** The descriptor of an OS with the whole image, as its commands run on a host. @param {Parameters<typeof openJobOs>[0]} t */
export async function imageOs(t) {
  const { app } = await openJobOs(t, () => ({}), { os: { exceptions: 'wasm-eh-v1' } })
  const ref = osDevConfig(app).derive.descriptors[0]
  const descriptor = JSON.parse(new TextDecoder().decode((await app.cas.get(k.parseCasRef(ref.ref ?? ref), 'public'))?.bytes))
  const commands = new Set(Object.keys(await k.wasiProcV3Packages(app.cas, descriptor, 'public')))
  return { cas: app.cas, descriptor, commands }
}

/** @param {Awaited<ReturnType<typeof imageOs>>} os @param {string} script @returns {RunOptions} */
export const shellRun = (os, script) => ({
  cas: os.cas, descriptor: os.descriptor, context: {}, partition: 'public',
  inputs: { args: ['sh', '-c', script], cwd: '/mnt', env: { HOME: '/mnt' }, timeMs: 1_765_000_000_000, intentId: '5'.repeat(64), packageInodes: 'path-v1' },
})

/** Scripts whose programs are all in the image: every real use, and commands of the tools that have none written. */
export function imageScripts(/** @type {ReadonlySet<string>} */ commands) {
  /** @type {[string, string][]} */
  const scripts = []
  for (const [attr, uses] of Object.entries(REAL_USES)) {
    for (const [i, use] of uses.entries()) {
      if ('sh' in use && commandsOf(use).every(name => commands.has(name))) scripts.push([`${attr}#${i}`, `mkdir -p /mnt/w; cd /mnt/w\n${scriptFor(use.sh, '/bin/')}`])
    }
  }
  return [...scripts, ...Object.entries(TOOL_SCRIPTS)]
}

/** @type {Record<string, string>} */
const TOOL_SCRIPTS = {
  'shell text': 'seq 1 500 | sort -rn | head -20 | tr "\\n" " "; echo; for i in 1 2 3; do echo $((i * 7919 % 13)); done; printf "%s\\n" b a c | sort | uniq -c',
  'shell files': 'mkdir -p a/b; for i in 1 2 3 4 5; do echo $i > a/b/$i; done; cp -r a c; rm a/b/3; diff -r a c; find . -type f | sort; cat c/b/*; wc -c c/b/1',
  'jq floats': 'echo "[1e308,-0.0,0.1,3,1e-320]" | jq -c "map([., .*10, (.|sqrt), (.|sin), (.|exp), -(.)])"; jq -n "[nan, infinite, -infinite] | map(isnan)"; jq -n "nan < 1, ([nan]|sort), (0/1)"',
  'jq rows': 'seq 1 3000 | jq -s "map(select(. % 3 == 0) | . * 1.1) | add"',
  'js numbers': 'js -e "console.log([0.1+0.2, 1/0, -1/0, 0/0, -0, Math.pow(2,0.5), Math.sin(1e22), Math.tan(1.5), 5e-324/2, 2**1023*2].map(String).join()); const f = new Float64Array([NaN, -NaN, 0/0]); console.log(Array.from(new Uint8Array(f.buffer)).join())"',
  'js memory': 'js -e "const a = []; for (let i = 0; i < 200000; i++) a.push({ i, s: String(i) }); console.log(a.length, a[199999].s, JSON.stringify(a).length)"',
  'js recursion': 'js -e "let n = 0; function f() { n++; f() } try { f() } catch (e) { console.log(e.name, n) }"',
  'sqlite': `sqlite3 :memory: "create table t(a, b); with recursive c(x) as (select 1 union all select x + 1 from c where x < 5000) insert into t select x, x * 0.1 from c; select count(*), sum(b), avg(a), max(b) from t; select 1e400, -1e400, 0.0/0, round(2.5), 1.0/3;"`,
  'rg and fd': 'mkdir -p s; for i in 1 2 3 4 5 6 7 8; do seq $i 40 > s/f$i.txt; done; rg -c 7 s | sort; rg -n "^3[0-4]$" s | sort | head -20; fd txt s | sort',
  'python numbers': `python3 -c "import math, struct, json; x = [0.1 + 0.2, math.inf - math.inf, -math.nan, math.sin(1e22), 5e-324 / 2, math.gamma(5.5), 1e308 * 10]; print(x, [struct.pack('<d', v).hex() for v in x]); print(sum(i * i for i in range(100000)), json.dumps({'a': [1.5, None]}))"`,
  'python recursion': `python3 -c "
def f(n): return 0 if n == 0 else 1 + f(n - 1)
print(f(900))
try: f(100000)
except RecursionError as e: print('RecursionError')
"`,
  'tree-sitter': 'printf "export function f(x: number): number { return x + 1 }\\nlet y = ;\\n" > a.ts; tree-sitter check --lang typescript a.ts; echo rc=$?',
  'zstd levels': 'seq 1 20000 > n; for l in 1 9 19; do zstd -q -$l -c n | sha256sum; done; xz -c n | sha256sum; gzip -nc n | sha256sum',
  'memory over 256 MiB': 'python3 -c "b = bytearray(300 << 20); b[-1] = 7; print(len(b), sum(b[-4:]))"; echo rc=$?',
  'failures': 'sh -c "exit 7"; echo $?; cat /none; echo $?; nosuch; echo $?; ls -la /mnt | wc -l; false | true; echo $?',
}

/** xorshift32: the same numbers for a seed on every machine. */
export function random(/** @type {number} */ seed) {
  let x = (seed | 0) || 1
  const next = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0 }
  return { below: (/** @type {number} */ n) => next() % n, chance: (/** @type {number} */ p) => next() / 2 ** 32 < p,
    pick: (/** @type {readonly string[]} */ list) => list[next() % list.length] }
}

/** Commands of the shell put together from a seed: pipes, arithmetic, files, failures. */
export function generatedScript(/** @type {number} */ seed) {
  const r = random(seed)
  const n = () => String(r.pick(['0', '1', '-1', '7', '255', '4096', '65537', '2147483647', '-2147483648', '4294967296', '9223372036854775807', String(r.below(1e6))]))
  const f = () => r.pick(['0.1', '1e308', '-1e308', '5e-324', '1e-10', '3.5', '-2.5', '0', '1e22', String(r.below(1000) / 7)])
  const sources = [() => `seq ${r.below(20)} ${20 + r.below(300)}`, () => `printf '%s\\n' ${n()} ${n()} ${f()} ${n()}`, () => `head -c ${r.below(9000)} /dev/urandom`, () => 'cat log 2>/dev/null', () => 'env | sort']
  const filters = [() => `sort ${r.pick(['-n', '-r', '-u', '-rn', ''])}`, () => `head -${1 + r.below(50)}`, () => `tail -${1 + r.below(50)}`, () => 'sha256sum', () => 'base64', () => 'wc', () => `tr '0-9' 'a-j'`,
    () => `awk '{ s += $1 * ${f()}; n++ } END { printf "%.17g %d %s\\n", s, n, s / (n + 1) }'`, () => `sed 's/${r.below(10)}/x/g'`, () => `jq -R -c '[., (tonumber? // null | if . then . * ${f()} else . end)]'`,
    () => `grep -c ${r.below(10)}`, () => 'gzip -nc', () => 'zstd -qc', () => 'xxd', () => `cut -c${1 + r.below(4)}-`]
  const lines = Array.from({ length: 3 + r.below(6) }, () => {
    if (r.chance(0.15)) return `echo $(( (${n()} ${r.pick(['+', '-', '*', '/', '%', '<<', '>>', '&', '^'])} ${n()}) ))`
    if (r.chance(0.1)) return `awk 'BEGIN { printf "%.17g %.17g %g\\n", ${f()} * ${f()}, sin(${f()}), exp(${f()}) }'`
    const pipe = [r.pick(['', '']) + sources[r.below(sources.length)](), ...Array.from({ length: r.below(4) }, () => filters[r.below(filters.length)]())].join(' | ')
    return r.chance(0.3) ? `${pipe} >> log; echo rc=$?` : `${pipe} | base64 | head -40; echo rc=$?`
  })
  return lines.join('\n')
}

/** Binaryen only writes the bytes: whether the runtime takes the program is its own to say. */
function assemble(/** @type {string} */ wat) {
  const module = binaryen.parseText(wat)
  try { return new Uint8Array(module.emitBinary()) } finally { module.dispose() }
}

/** Calls itself `frames` deep, starts itself there with one argument less, and prints what the start answered. */
const nested = (/** @type {number} */ frames) => assemble(`(module
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args_sizes_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args_get (param i32 i32) (result i32)))
  (import "wasi_ext" "posix_spawn" (func $posix_spawn (param i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1 1)
  (data (i32.const 32) "/bin/self")
  (func $down (param i32) (result i32)
    (if (result i32) (local.get 0) (then (i32.add (call $down (i32.sub (local.get 0) (i32.const 1))) (i32.const 0)))
      (else (call $posix_spawn (i32.const 32) (i32.const 9) (i32.const 1024) (i32.sub (i32.load (i32.const 4)) (i32.const 2)) (i32.const 0) (i32.const 0) (i32.const 8)))))
  (func (export "_start")
    (drop (call $args_sizes_get (i32.const 0) (i32.const 4)))
    (if (i32.le_u (i32.load (i32.const 0)) (i32.const 1)) (then (return)))
    (drop (call $args_get (i32.const 512) (i32.const 1024)))
    (i32.store8 (i32.const 64) (i32.add (i32.const 48) (call $down (i32.const ${frames})))) (i32.store8 (i32.const 65) (i32.const 10))
    (i32.store (i32.const 16) (i32.const 64)) (i32.store (i32.const 20) (i32.const 2))
    (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))))`)

/** Grows its memory by `pages` and exits with 1, or with 2 if it did not get them. */
const growing = (/** @type {number} */ pages, /** @type {number} */ maximum) => assemble(`(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (memory (export "memory") 1 ${maximum})
  (func (export "_start") (call $proc_exit (i32.add (i32.const 1) (i32.shr_u (memory.grow (i32.const ${pages})) (i32.const 31))))))`)

/** Programs at the limits of what the host does for one. @returns {Promise<[string, RunOptions][]>} */
export async function limitRuns(/** @type {k.ContentAddressedStore} */ cas) {
  const run = async (/** @type {Uint8Array} */ program, levels = 0) => {
    const ref = k.casRef((await k.putBlobDag(cas, program, 'public')).hash)
    return /** @type {RunOptions} */ ({ cas, context: {}, partition: 'public', inputs: { args: Array(levels + 1).fill('x') },
      descriptor: { format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', processes: 'posix-processes-v1', packages: { self: ref }, program: ref, maxMemoryBytes: 1 << 30, maxFuel: 1e10 } })
  }
  return [
    ['processes with few calls below them', await run(nested(10), 5)],
    ['processes with many calls below them', await run(nested(300), 6)],
    ['processes at the deepest calls', await run(nested(900), 40)],
    ['memory grown past 256 MiB', await run(growing(5000, 16384))],
    ['memory grown past its maximum', await run(growing(5000, 4999))],
  ]
}

const I32 = ['i32.add', 'i32.sub', 'i32.mul', 'i32.and', 'i32.or', 'i32.xor', 'i32.shl', 'i32.shr_s', 'i32.shr_u', 'i32.rotl', 'i32.rotr', 'i32.eq', 'i32.lt_s', 'i32.gt_u']
const F = ['add', 'sub', 'mul', 'div', 'min', 'max', 'copysign']
const F1 = ['neg', 'abs', 'sqrt', 'ceil', 'floor', 'trunc', 'nearest']
const EDGES = { i32: ['0', '1', '-1', '0x7fffffff', '0x80000000', '31', '65535'], i64: ['0', '1', '-1', '0x7fffffffffffffff', '0x8000000000000000', '63'],
  f32: ['0', '-0', 'nan', '-nan', 'nan:0x200000', '-nan:0x123456', 'inf', '-inf', '0x1p-149', '0x1.fffffep127', '1.5', '-2.5', '4294967296'],
  f64: ['0', '-0', 'nan', '-nan', 'nan:0x4000000000000', '-nan:0x123456789abcd', 'inf', '-inf', '0x1p-1074', '0x1.fffffffffffffp1023', '0.5', '-1.5', '9223372036854775808'] }
const TYPES = /** @type {const} */ (['i32', 'i64', 'f32', 'f64'])
/** @typedef {typeof TYPES[number]} Type */

/**
 * A program from a seed: arithmetic on the edges of each type (NaN bits too), memory in and out of
 * bounds, growth, indirect calls, recursion, loops and the traps they can end in. It prints a digest
 * of its memory and globals, and exits with a number of its own.
 */
export function generatedProgram(/** @type {number} */ seed) {
  const r = random(seed)
  const functions = 2 + r.below(4)
  /** Rarely a trap is likely: a program that always traps shows little. */
  const reckless = r.chance(0.12)
  /** @returns {string} */
  const constant = (/** @type {Type} */ t) => `(${t}.const ${r.chance(0.6) ? r.pick(EDGES[t]) : r.below(100_000)})`
  /** @returns {string} */
  const address = (/** @type {number} */ d) => reckless && r.chance(0.2) ? expr('i32', d) : `(i32.and ${expr('i32', d)} (i32.const 0xfff0))`
  /** @returns {string} */
  const expr = (/** @type {Type} */ t, /** @type {number} */ d) => {
    if (d <= 0) return r.chance(0.5) ? constant(t) : r.chance(0.7) ? `(local.get $${t}${r.below(2)})` : `(global.get $g_${t})`
    const e = (/** @type {Type} */ of) => expr(of, d - 1 - r.below(2))
    switch (r.below(10)) {
      case 0: return `(select ${e(t)} ${e(t)} ${e('i32')})`
      case 1: return `(${t}.load offset=${r.below(64)} align=1 ${address(d - 2)})`
      case 2: return `(if (result ${t}) ${e('i32')} (then ${e(t)}) (else ${e(t)}))`
    }
    if (t === 'i32') switch (r.below(9)) {
      case 0: return `(i32.reinterpret_f32 ${e('f32')})`
      case 1: return `(i32.wrap_i64 ${e('i64')})`
      case 2: return `(i32.${r.pick(['clz', 'ctz', 'popcnt', 'eqz', 'extend8_s', 'extend16_s'])} ${e('i32')})`
      case 3: return `(${r.pick(['f32', 'f64']) === 'f32' ? `f32.${r.pick(['lt', 'eq', 'ne', 'ge'])} ${e('f32')} ${e('f32')}` : `f64.${r.pick(['gt', 'eq', 'ne', 'le'])} ${e('f64')} ${e('f64')}`})`
      case 4: return `(i32.trunc${reckless ? '' : '_sat'}_f64_${r.pick(['s', 'u'])} ${e('f64')})`
      case 5: return `(i32.${r.pick(['div_s', 'div_u', 'rem_s', 'rem_u'])} ${e('i32')} ${reckless ? e('i32') : `(i32.or (i32.and ${e('i32')} (i32.const 0xffff)) (i32.const 1))`})`
      case 6: return `(memory.grow (i32.and ${e('i32')} (i32.const ${r.pick(['1', '3', '7'])})))`
      default: return `(${r.pick(I32)} ${e('i32')} ${e('i32')})`
    }
    if (t === 'i64') switch (r.below(6)) {
      case 0: return `(i64.reinterpret_f64 ${e('f64')})`
      case 1: return `(i64.extend_i32_${r.pick(['s', 'u'])} ${e('i32')})`
      case 2: return `(i64.trunc_sat_f${r.pick(['32', '64'])}_u ${constant('f64')})`.replace(/_f32_u \(f64\.const [^)]*\)/u, `_f32_u ${constant('f32')}`)
      case 3: return `(i64.${r.pick(['div_u', 'rem_s'])} ${e('i64')} (i64.or ${e('i64')} (i64.const 1)))`.replace('(i64.or', reckless ? '(i64.and' : '(i64.or')
      default: return `(${r.pick(I32).replace('i32', 'i64').replace(/\.(eq|lt_s|gt_u)$/u, '.xor')} ${e('i64')} ${e('i64')})`
    }
    const other = t === 'f32' ? 'f64' : 'f32'
    switch (r.below(7)) {
      case 0: return t === 'f32' ? `(f32.demote_f64 ${e(other)})` : `(f64.promote_f32 ${e(other)})`
      case 1: return `(${t}.reinterpret_i${t.slice(1)} ${e(t === 'f32' ? 'i32' : 'i64')})`
      case 2: return `(${t}.convert_i${r.pick(['32', '64']) === '32' ? `32_u ${e('i32')}` : `64_s ${e('i64')}`})`
      case 3: case 4: return `(${t}.${r.pick(F1)} ${e(t)})`
      default: return `(${t}.${r.pick(F)} ${e(t)} ${e(t)})`
    }
  }
  /** @returns {string} */
  const statement = (/** @type {number} */ self, /** @type {number} */ d) => {
    const t = TYPES[r.below(4)]
    switch (r.below(11)) {
      case 0: case 1: return `(local.set $${t}${r.below(2)} ${expr(t, 3)})`
      case 2: return `(global.set $g_${t} ${expr(t, 3)})`
      case 3: case 4: return `(${t}.store offset=${r.below(64)} align=1 ${address(2)} ${expr(t, 3)})`
      case 5: return d <= 0 ? '(nop)' : `(if ${expr('i32', 2)} (then ${block(self, d - 1)}) (else ${block(self, d - 1)}))`
      case 6: return d <= 0 ? '(nop)' : `(local.set $n${d} (i32.const ${1 + r.below(r.chance(0.1) ? 3000 : 12)})) (loop $l${d} ${block(self, d - 1)} (br_if $l${d} (local.tee $n${d} (i32.sub (local.get $n${d}) (i32.const 1)))))`
      case 7: return r.chance(0.5) ? `(memory.fill ${address(1)} ${expr('i32', 1)} (i32.const ${r.below(5000)}))` : `(memory.copy ${address(1)} ${address(1)} (i32.const ${r.below(5000)}))`
      case 8: return self + 1 >= functions ? '(nop)' : `(global.set $g_i32 (call $f${self + 1 + r.below(functions - self - 1)} ${expr('i32', 1)} ${expr('i64', 1)} ${expr('f32', 1)} ${expr('f64', 1)}))`
      case 9: return `(global.set $g_i32 (call_indirect (type $small) ${expr('i32', 1)} (i32.${reckless ? 'and' : 'rem_u'} ${expr('i32', 2)} (i32.const ${reckless ? 3 : 2}))))`
      default: return `(block $b (block $a (br_table $a $b ${expr('i32', 2)})) (global.set $g_i64 ${expr('i64', 2)}))`
    }
  }
  /** @returns {string} */
  const block = (/** @type {number} */ self, /** @type {number} */ d) => Array.from({ length: 1 + r.below(4) }, () => statement(self, d)).join('\n')
  const locals = '(local $i320 i32) (local $i640 i64) (local $f320 f32) (local $f640 f64) (local $n1 i32) (local $n2 i32) (local $n3 i32)'
  const recursion = r.pick(['3', '100', '900', '1100', '5000'])
  return assemble(`(module
    (type $small (func (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "random_get" (func $random_get (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 2 ${r.pick(['2', '5', '40'])})
    (table 3 3 funcref) (elem (i32.const 0) $inc $deep $start)
    (global $g_i32 (mut i32) (i32.const 0)) (global $g_i64 (mut i64) (i64.const 0)) (global $g_f32 (mut f32) (f32.const 0)) (global $g_f64 (mut f64) (f64.const 0))
    (func $inc (type $small) (i32.add (local.get 0) (i32.const 1)))
    (func $deep (type $small) (if (result i32) (i32.gt_u (local.get 0) (i32.const 6000)) (then (i32.const 9)) (else (if (result i32) (local.get 0) (then (i32.add (call $deep (i32.sub (local.get 0) (i32.const 1))) (i32.const 1))) (else (i32.const 0))))))
    ${Array.from({ length: functions }, (_, i) => `(func $f${i} (param $i321 i32) (param $i641 i64) (param $f321 f32) (param $f641 f64) (result i32) ${locals}\n${block(i, 3)}\n${expr('i32', 3)})`).join('\n')}
    (func $write (param $at i32) (param $value i64) (local $i i32)
      (loop $l (i32.store8 (i32.add (local.get $at) (local.get $i)) (i32.add (i32.const 97) (i32.wrap_i64 (i64.and (local.get $value) (i64.const 15)))))
        (local.set $value (i64.shr_u (local.get $value) (i64.const 4)))
        (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 16)))))
    (func $start (export "_start") (local $h i64) (local $at i32)
      (drop (call $random_get (i32.const 256) (i32.const 512)))
      (global.set $g_i32 (call $f0 ${constant('i32')} ${constant('i64')} ${constant('f32')} ${constant('f64')}))
      ${r.chance(0.3) ? `(global.set $g_i32 (i32.xor (global.get $g_i32) (call $deep (i32.const ${recursion}))))` : ''}
      (loop $l (local.set $h (i64.add (i64.mul (local.get $h) (i64.const 1099511628211)) (i64.load (local.get $at))))
        (br_if $l (i32.lt_u (local.tee $at (i32.add (local.get $at) (i32.const 8))) (i32.const 66000))))
      (local.set $h (i64.xor (i64.xor (local.get $h) (global.get $g_i64)) (i64.xor (i64.reinterpret_f64 (global.get $g_f64)) (i64.extend_i32_u (i32.xor (memory.size) (i32.reinterpret_f32 (global.get $g_f32)))))))
      (call $write (i32.const 16) (local.get $h))
      (i32.store8 (i32.const 32) (i32.const 10)) (i32.store (i32.const 0) (i32.const 16)) (i32.store (i32.const 4) (i32.const 17))
      (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (call $proc_exit (i32.and (global.get $g_i32) (i32.const 63)))))`)
}

/**
 * A generated program, compared with all the fuel it wants and then at the edges of what it needs:
 * one unit too little, just enough, and seeded points on the way.
 * @returns {Promise<Compared[]>}
 */
export async function compareProgram(/** @type {k.ContentAddressedStore} */ cas, /** @type {number} */ seed) {
  const { hash } = await k.putBlobDag(cas, generatedProgram(seed), 'public')
  /** @returns {RunOptions} */
  const run = (/** @type {number} */ maxFuel) => ({ cas, context: {}, partition: 'public', inputs: { args: ['p'], intentId: '7'.repeat(64) },
    descriptor: { format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash), maxMemoryBytes: 4 << 20, maxFuel } })
  const enough = 200_000_000
  const results = [await compareEngines(`program ${seed}`, run(enough))]
  const exhausts = async (/** @type {number} */ fuel) => /** @type {any} */ ((await k.executeWasiProcV3(run(fuel))).output).rejected === 'wasi:fuel_exhausted'
  if (await exhausts(enough)) return results
  let low = 0, high = enough
  while (high - low > 1) {
    const mid = low + high >>> 1
    if (await exhausts(mid)) low = mid
    else high = mid
  }
  const r = random(seed ^ 0x5bd1e995)
  for (const fuel of new Set([low, high, high + 1, 1 + r.below(high), 1 + r.below(high)])) if (fuel > 0) results.push(await compareEngines(`program ${seed} with ${fuel} fuel`, run(fuel)))
  return results
}
