;; for shared.mjs
(module
  (import "e" "memory" (memory 1 8 shared))
  (func (export "load") (param i32) (result i32) (i32.load align=1 (local.get 0)))
  (func (export "load8") (param i32) (result i32) (i32.load8_u (i32.add (local.get 0) (i32.const 0))))
  (func (export "store") (param i32 i32) (i32.store align=1 (local.get 0) (local.get 1)))
  (func (export "add") (param i32 i32) (result i32) (i32.atomic.rmw.add (local.get 0) (local.get 1)))
  (func (export "fill") (param i32 i32 i32) (memory.fill (local.get 0) (local.get 1) (local.get 2)))
  (func (export "size") (result i32) (memory.size))
  (func (export "grow") (param i32) (result i32) (memory.grow (local.get 0))))
