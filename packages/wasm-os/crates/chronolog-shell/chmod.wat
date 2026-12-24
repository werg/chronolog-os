;; SPDX-License-Identifier: MIT
;; Gives files their modes. Each argument is three octal digits and an absolute path; the answer on
;; standard output is one 32-bit WASI error number each, 0 where the mode is set.
;;
;; A program of its own for the reason modes.wat is one, with `path_chmod` in place of `path_stat`.
(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args_sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_ext" "path_chmod" (func $path_chmod (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ;; 0 argc, 4 the arguments' bytes, 8 the output's address and length, 1024 argv, then the
  ;; answers, then the arguments
  (func (export "_start") (local $argc i32) (local $answers i32) (local $arg i32) (local $end i32) (local $i i32)
    (drop (call $args_sizes (i32.const 0) (i32.const 4)))
    (local.set $argc (i32.load (i32.const 0)))
    (local.set $answers (i32.add (i32.const 1024) (i32.shl (local.get $argc) (i32.const 2))))
    (local.set $arg (i32.add (local.get $answers) (i32.shl (local.get $argc) (i32.const 2))))
    (if (i32.eq (memory.grow (i32.shr_u (i32.add (local.get $arg) (i32.load (i32.const 4))) (i32.const 16))) (i32.const -1))
      (then (call $exit (i32.const 1))))
    (drop (call $args (i32.const 1024) (local.get $arg)))
    (block $done (loop $next
      (br_if $done (i32.ge_u (local.get $i) (local.get $argc)))
      (local.set $end (local.get $arg))
      (loop $char
        (if (i32.load8_u (local.get $end)) (then
          (local.set $end (i32.add (local.get $end) (i32.const 1)))
          (br $char))))
      ;; Descriptor 3 is `/`: the path without its first slash. The low three bits of a digit are its value
      (i32.store (i32.add (local.get $answers) (i32.shl (local.get $i) (i32.const 2)))
        (call $path_chmod (i32.const 3) (i32.add (local.get $arg) (i32.const 4))
          (i32.sub (i32.sub (local.get $end) (local.get $arg)) (i32.const 4))
          (i32.or (i32.or
            (i32.shl (i32.and (i32.load8_u (local.get $arg)) (i32.const 7)) (i32.const 6))
            (i32.shl (i32.and (i32.load8_u offset=1 (local.get $arg)) (i32.const 7)) (i32.const 3)))
            (i32.and (i32.load8_u offset=2 (local.get $arg)) (i32.const 7)))))
      (local.set $arg (i32.add (local.get $end) (i32.const 1)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (i32.store (i32.const 8) (local.get $answers))
    (i32.store (i32.const 12) (i32.shl (local.get $argc) (i32.const 2)))
    (call $exit (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 4)))))
