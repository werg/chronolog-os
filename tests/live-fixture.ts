// SPDX-License-Identifier: MIT
// The smallest program that speaks the live protocol (packages/wasm-os/src/live-lines.ts): a tick folds every seat's first digit (0 for any other input) into a
// number, which is its digest. It reads whole lines only, and ends with 2 at a line that doesn't begin at its own tick.
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'

const WAT = String.raw`(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "wasi_ext" "tty_get" (func $tty_get (param i32 i32) (result i32)))
  (import "wasi_ext" "tty_set" (func $tty_set (param i32 i32 i32) (result i32)))
  (memory (export "memory") 4)
  ;; 0: iovec, 8: count, 16: terminal, 128..: texts, 256..: answers, 65536..: input
  (data (i32.const 128) "{\"tick\":")
  (data (i32.const 144) ",\"digest\":\"")
  (data (i32.const 160) "\"}\n")
  (global $at (mut i32) (i32.const 0))
  (global $out (mut i32) (i32.const 256))
  (global $tick (mut i32) (i32.const 0))
  (global $sum (mut i32) (i32.const 7))
  (func $here (result i32) (i32.load8_u (global.get $at)))
  (func $next (global.set $at (i32.add (global.get $at) (i32.const 1))))
  (func $number (result i32) (local $n i32)
    (block $done (loop $digit
      (br_if $done (i32.lt_u (call $here) (i32.const 48)))
      (local.set $n (i32.add (i32.mul (local.get $n) (i32.const 10)) (i32.sub (call $here) (i32.const 48))))
      (call $next) (br $digit)))
    (call $next) (local.get $n))
  (func $put (param $c i32)
    (i32.store8 (global.get $out) (local.get $c)) (global.set $out (i32.add (global.get $out) (i32.const 1))))
  (func $text (param $from i32) (param $length i32)
    (loop $more
      (call $put (i32.load8_u (local.get $from)))
      (local.set $from (i32.add (local.get $from) (i32.const 1)))
      (br_if $more (local.tee $length (i32.sub (local.get $length) (i32.const 1))))))
  (func $decimal (param $n i32)
    (if (i32.ge_u (local.get $n) (i32.const 10)) (then (call $decimal (i32.div_u (local.get $n) (i32.const 10)))))
    (call $put (i32.add (i32.const 48) (i32.rem_u (local.get $n) (i32.const 10)))))
  (func $hex (param $n i32) (local $i i32) (local $d i32)
    (local.set $i (i32.const 32))
    (loop $more
      (local.set $i (i32.sub (local.get $i) (i32.const 4)))
      (local.set $d (i32.and (i32.shr_u (local.get $n) (local.get $i)) (i32.const 15)))
      (call $put (i32.add (local.get $d) (select (i32.const 48) (i32.const 87) (i32.lt_u (local.get $d) (i32.const 10)))))
      (br_if $more (local.get $i))))
  (func $row (local $c i32)
    (loop $seat
      (local.set $c (i32.sub (call $here) (i32.const 48)))
      (if (i32.gt_u (local.get $c) (i32.const 9)) (then (local.set $c (i32.const 0))))
      (global.set $sum (i32.add (i32.mul (global.get $sum) (i32.const 31)) (local.get $c)))
      (block $end (loop $skip (br_if $end (i32.le_u (call $here) (i32.const 32))) (call $next) (br $skip)))
      (if (i32.eq (call $here) (i32.const 32)) (then (call $next) (br $seat)))))
  (func $line (local $count i32) (local $ask i32) (local $row i32)
    (if (i32.ne (call $number) (global.get $tick)) (then (call $proc_exit (i32.const 2))))
    (local.set $count (call $number))
    (local.set $ask (i32.ne (call $here) (i32.const 45)))
    (block $end (loop $skip (br_if $end (i32.le_u (call $here) (i32.const 32))) (call $next) (br $skip)))
    (call $next)
    (local.set $row (global.get $at))
    (block $ran (loop $tick
      (br_if $ran (i32.eqz (local.get $count)))
      (global.set $at (local.get $row)) (call $row)
      (global.set $tick (i32.add (global.get $tick) (i32.const 1)))
      (local.set $count (i32.sub (local.get $count) (i32.const 1))) (br $tick)))
    (block $end (loop $skip (br_if $end (i32.eq (call $here) (i32.const 10))) (call $next) (br $skip)))
    (call $next)
    (if (local.get $ask) (then
      (call $text (i32.const 128) (i32.const 8)) (call $decimal (global.get $tick))
      (call $text (i32.const 144) (i32.const 11)) (call $hex (global.get $sum)) (call $text (i32.const 160) (i32.const 3)))))
  (func (export "_start") (local $end i32)
    (if (i32.eqz (call $tty_get (i32.const 0) (i32.const 16))) (then
      (i32.store (i32.const 28) (i32.and (i32.load (i32.const 28)) (i32.const -75)))
      (i32.store (i32.const 20) (i32.and (i32.load (i32.const 20)) (i32.const -2)))
      (drop (call $tty_set (i32.const 0) (i32.const 0) (i32.const 16)))))
    (loop $read
      (i32.store (i32.const 0) (i32.const 65536)) (i32.store (i32.const 4) (i32.const 131072))
      (drop (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
      (if (i32.eqz (i32.load (i32.const 8))) (then (call $proc_exit (i32.const 0))))
      (global.set $at (i32.const 65536))
      (local.set $end (i32.add (i32.const 65536) (i32.load (i32.const 8))))
      (loop $lines (call $line) (br_if $lines (i32.lt_u (global.get $at) (local.get $end))))
      (if (i32.gt_u (global.get $out) (i32.const 256)) (then
        (i32.store (i32.const 0) (i32.const 256)) (i32.store (i32.const 4) (i32.sub (global.get $out) (i32.const 256)))
        (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
        (global.set $out (i32.const 256))))
      (br $read)))
)`

/** What the program says its game is after `rows`, computed here. */
export function liveSum(rows: readonly (readonly [number, readonly string[]])[]): string {
  let sum = 7
  for (const [count, row] of rows) for (let i = 0; i < count; i++) for (const input of row) sum = (Math.imul(sum, 31) + (/^[0-9]/u.test(input) ? Number(input[0]) : 0)) >>> 0
  return sum.toString(16).padStart(8, '0')
}

let compiled: ReturnType<typeof compileWasmContinuation> | undefined
/** The fixture as a resumable continuation program (`compiledProgram`), compiled once per process. */
export async function liveFixtureProgram() {
  if (!compiled) {
    const { default: binaryen } = await import('binaryen')
    const mod = binaryen.parseText(WAT)
    try {
      if (!mod.validate()) throw new Error('live fixture does not validate')
      compiled = compileWasmContinuation(mod.emitBinary(), { maxMemoryBytes: 1 << 20, stackMemoryBytes: 64 * 1024, allowWasi: true, residency: true })
    } finally { mod.dispose() }
  }
  return compiled
}
