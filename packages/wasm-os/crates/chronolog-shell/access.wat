;; SPDX-License-Identifier: MIT
;; The permission bits of the file its one argument names (an absolute path), as the exit code:
;; 4 readable, 2 writable, 1 executable, 255 when there is no such file. A bit is set when any of
;; the owner, group and others have it, as libchronolog-posix's access() reads a mode.
;;
;; The shell starts this for `test -r|-w|-x` (src/access.rs) and does not import `path_stat`
;; itself: Chronolog's process-proof host (posix/v1) refuses a module with that import, so every
;; shell run would become unprovable, not only those that ask for a mode.
(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args_sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_ext" "path_stat" (func $path_stat (param i32 i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  ;; 0 argc, 4 the arguments' bytes, 8 argv, 16 the stat record (its mode at 80), 1024 the path
  (func $any (param $class i32) (result i32)
    (i32.ne (i32.and (i32.load (i32.const 80)) (local.get $class)) (i32.const 0)))
  (func (export "_start")
    (drop (call $args_sizes (i32.const 0) (i32.const 4)))
    (drop (call $args (i32.const 8) (i32.const 1024)))
    ;; Descriptor 3 is `/`: the path without its first slash and its closing NUL, following links
    (if (call $path_stat (i32.const 3) (i32.const 1) (i32.const 1025)
          (i32.sub (i32.load (i32.const 4)) (i32.const 2)) (i32.const 16))
      (then (call $exit (i32.const 255))))
    (call $exit (i32.or
      (i32.shl (call $any (i32.const 0x124)) (i32.const 2))
      (i32.or (i32.shl (call $any (i32.const 0x92)) (i32.const 1)) (call $any (i32.const 0x49)))))))
