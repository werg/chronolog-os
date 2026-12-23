;; SPDX-License-Identifier: MIT
;; The modes of the files its arguments name (absolute paths), one 32-bit number each on standard
;; output, -1 where there is no such file. Links are followed.
;;
;; The shell starts this (src/access.rs) and does not import `path_stat` itself: Chronolog's
;; process-proof host (posix/v1) refuses a module with that import, so every shell run would become
;; unprovable, not only those that ask for a mode.
(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args_sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_ext" "path_stat" (func $path_stat (param i32 i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ;; 0 argc, 4 the arguments' bytes, 8 the output's address and length, 16 the stat record (its
  ;; mode at 80), 1024 argv, then the modes, then the paths
  (func (export "_start") (local $argc i32) (local $modes i32) (local $path i32) (local $end i32) (local $i i32)
    (drop (call $args_sizes (i32.const 0) (i32.const 4)))
    (local.set $argc (i32.load (i32.const 0)))
    (local.set $modes (i32.add (i32.const 1024) (i32.shl (local.get $argc) (i32.const 2))))
    (local.set $path (i32.add (local.get $modes) (i32.shl (local.get $argc) (i32.const 2))))
    (if (i32.eq (memory.grow (i32.shr_u (i32.add (local.get $path) (i32.load (i32.const 4))) (i32.const 16))) (i32.const -1))
      (then (call $exit (i32.const 1))))
    (drop (call $args (i32.const 1024) (local.get $path)))
    (block $done (loop $next
      (br_if $done (i32.ge_u (local.get $i) (local.get $argc)))
      (local.set $end (local.get $path))
      (loop $char
        (if (i32.load8_u (local.get $end)) (then
          (local.set $end (i32.add (local.get $end) (i32.const 1)))
          (br $char))))
      ;; Descriptor 3 is `/`: the path without its first slash, following links
      (i32.store (i32.add (local.get $modes) (i32.shl (local.get $i) (i32.const 2)))
        (if (result i32) (call $path_stat (i32.const 3) (i32.const 1) (i32.add (local.get $path) (i32.const 1))
              (i32.sub (i32.sub (local.get $end) (local.get $path)) (i32.const 1)) (i32.const 16))
          (then (i32.const -1))
          (else (i32.load (i32.const 80)))))
      (local.set $path (i32.add (local.get $end) (i32.const 1)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (i32.store (i32.const 8) (local.get $modes))
    (i32.store (i32.const 12) (i32.shl (local.get $argc) (i32.const 2)))
    (call $exit (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 4)))))
