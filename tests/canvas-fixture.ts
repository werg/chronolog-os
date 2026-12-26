// SPDX-License-Identifier: MIT
// A minimal `chronolog-canvas/v1` resident program for proc-tree tests. It presents a frame,
// then sleeps in `await_input` until an inbox event: a message with "type":"step" advances
// `step`, "type":"add" adds one shape and "type":"burst" adds eight; a SIGTERM or SIGKILL
// event ends it. Its state lives in linear memory, so checkpoints and forks carry it.
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'

const WAT = String.raw`(module
  (import "chronolog_proc" "await_input" (func $await_input (param i32) (result i32)))
  (import "chronolog_proc" "poll_event" (func $poll_event (param i32 i32) (result i32)))
  (import "chronolog_proc" "present_frame" (func $present_frame (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  ;; 0: step, 4: count, 64..: patterns, 1024..5120: event, 8192..: frame
  (data (i32.const 64) "{\"format\":\"chronolog-canvas/v1\",\"width\":64,\"height\":64,\"step\":")
  (data (i32.const 192) ",\"count\":")
  (data (i32.const 208) ",\"ops\":[{\"op\":\"rect\",\"x\":")
  (data (i32.const 256) ",\"y\":0,\"w\":1,\"h\":1}]}")
  (data (i32.const 320) "SIGTERM")
  (data (i32.const 336) "SIGKILL")
  (data (i32.const 352) "\\\"step\\\"")
  (data (i32.const 368) "\\\"add\\\"")
  (data (i32.const 384) "\\\"burst\\\"")
  (func $copy (param $to i32) (param $from i32) (param $len i32) (result i32)
    (block $done (loop $next
      (br_if $done (i32.eqz (local.get $len)))
      (i32.store8 (local.get $to) (i32.load8_u (local.get $from)))
      (local.set $to (i32.add (local.get $to) (i32.const 1)))
      (local.set $from (i32.add (local.get $from) (i32.const 1)))
      (local.set $len (i32.sub (local.get $len) (i32.const 1)))
      (br $next)))
    (local.get $to))
  (func $number (param $to i32) (param $n i32) (result i32)
    (local $div i32)
    (local.set $div (i32.const 1))
    (block $sized (loop $grow
      (br_if $sized (i32.lt_u (local.get $n) (i32.mul (local.get $div) (i32.const 10))))
      (local.set $div (i32.mul (local.get $div) (i32.const 10)))
      (br $grow)))
    (block $done (loop $digit
      (i32.store8 (local.get $to) (i32.add (i32.const 48) (i32.rem_u (i32.div_u (local.get $n) (local.get $div)) (i32.const 10))))
      (local.set $to (i32.add (local.get $to) (i32.const 1)))
      (br_if $done (i32.eq (local.get $div) (i32.const 1)))
      (local.set $div (i32.div_u (local.get $div) (i32.const 10)))
      (br $digit)))
    (local.get $to))
  (func $present
    (local $at i32)
    (local.set $at (call $copy (i32.const 8192) (i32.const 64) (i32.const 62)))
    (local.set $at (call $number (local.get $at) (i32.load (i32.const 0))))
    (local.set $at (call $copy (local.get $at) (i32.const 192) (i32.const 9)))
    (local.set $at (call $number (local.get $at) (i32.load (i32.const 4))))
    (local.set $at (call $copy (local.get $at) (i32.const 208) (i32.const 25)))
    (local.set $at (call $number (local.get $at) (i32.load (i32.const 4))))
    (local.set $at (call $copy (local.get $at) (i32.const 256) (i32.const 21)))
    (drop (call $present_frame (i32.const 8192) (i32.sub (local.get $at) (i32.const 8192)))))
  ;; 1 when the event's first $len bytes contain the $plen-byte pattern at $pat
  (func $has (param $len i32) (param $pat i32) (param $plen i32) (result i32)
    (local $i i32) (local $j i32)
    (block $no (loop $start
      (br_if $no (i32.gt_s (i32.add (local.get $i) (local.get $plen)) (local.get $len)))
      (local.set $j (i32.const 0))
      (block $miss (loop $byte
        (if (i32.eq (local.get $j) (local.get $plen)) (then (return (i32.const 1))))
        (br_if $miss (i32.ne
          (i32.load8_u (i32.add (i32.const 1024) (i32.add (local.get $i) (local.get $j))))
          (i32.load8_u (i32.add (local.get $pat) (local.get $j)))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $byte)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $start)))
    (i32.const 0))
  (func (export "_start")
    (local $n i32) (local $changed i32)
    (call $present)
    (block $exit (loop $wait
      (if (i32.eqz (call $await_input (i32.const 0))) (then (br $wait)))
      (local.set $changed (i32.const 0))
      (block $drained (loop $events
        (local.set $n (call $poll_event (i32.const 1024) (i32.const 4096)))
        (br_if $drained (i32.le_s (local.get $n) (i32.const 0)))
        (if (i32.gt_s (local.get $n) (i32.const 4096)) (then (local.set $n (i32.const 4096))))
        (br_if $exit (call $has (local.get $n) (i32.const 320) (i32.const 7)))
        (br_if $exit (call $has (local.get $n) (i32.const 336) (i32.const 7)))
        (if (call $has (local.get $n) (i32.const 352) (i32.const 8)) (then
          (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
          (local.set $changed (i32.const 1))))
        (if (call $has (local.get $n) (i32.const 368) (i32.const 7)) (then
          (i32.store (i32.const 4) (i32.add (i32.load (i32.const 4)) (i32.const 1)))
          (local.set $changed (i32.const 1))))
        (if (call $has (local.get $n) (i32.const 384) (i32.const 9)) (then
          (i32.store (i32.const 4) (i32.add (i32.load (i32.const 4)) (i32.const 8)))
          (local.set $changed (i32.const 1))))
        (br $events)))
      (if (local.get $changed) (then (call $present)))
      (br $wait))))
)`

let compiled: ReturnType<typeof compileWasmContinuation> | undefined
/** The fixture as a resumable continuation program (`compiledProgram`), compiled once per process. */
export async function canvasFixtureProgram() {
  if (!compiled) {
    const { default: binaryen } = await import('binaryen')
    const mod = binaryen.parseText(WAT)
    try {
      if (!mod.validate()) throw new Error('canvas fixture does not validate')
      compiled = compileWasmContinuation(mod.emitBinary(), { maxMemoryBytes: 1 << 20, stackMemoryBytes: 64 * 1024, allowWasi: true })
    } finally { mod.dispose() }
  }
  return compiled
}
