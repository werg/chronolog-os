;; SPDX-License-Identifier: MIT
;; Deterministic shared Game of Life for the rollback simulation runtime.
;; The whole engine state is the bytes [0, 32 + width * height): a header and one
;; byte per cell (0 dead, otherwise the cell's age, 1..255). save/restore copy
;; exactly those bytes; everything else (scratch, frame) is derived.
;;
;; Header (little-endian i32): 0 magic "LIF1", 4 width, 8 height, 12 generation,
;; 16 paused, 20 tick, 24 period (ticks per generation), 28 phase.
;;
;; Each tick: apply every seat's op in seat order, then finish(). Ops:
;; 0 none, 1 draw line (x,y)-(a,b), 2 erase line, 3 glider at (x,y) facing a&3,
;; 4 pulsar at (x,y), 5 pause, 6 resume, 7 step once while paused, 8 clear,
;; 9 random soup (16x16, seeded by tick and position), 10 speed (x = period 1..12),
;; 11 Gosper glider gun (36x9) at (x,y), mirrored left-right when a&1, upside down when a&2.
(module
  (memory (export "memory") 2)
  (global $stepping (mut i32) (i32.const 0))

  ;; Glider (5 cells), pulsar (48 cells) and Gosper gun (36 cells) offsets as (dx, dy) byte pairs.
  (data (i32.const 126976) "\01\00\02\01\00\02\01\02\02\02")
  (data (i32.const 127008)
    "\02\00\03\00\04\00\08\00\09\00\0a\00"
    "\00\02\05\02\07\02\0c\02"
    "\00\03\05\03\07\03\0c\03"
    "\00\04\05\04\07\04\0c\04"
    "\02\05\03\05\04\05\08\05\09\05\0a\05"
    "\02\07\03\07\04\07\08\07\09\07\0a\07"
    "\00\08\05\08\07\08\0c\08"
    "\00\09\05\09\07\09\0c\09"
    "\00\0a\05\0a\07\0a\0c\0a"
    "\02\0c\03\0c\04\0c\08\0c\09\0c\0a\0c")
  (data (i32.const 127136)
    "\18\00\16\01\18\01\0c\02\0d\02\14\02\15\02\22\02\23\02"
    "\0b\03\0f\03\14\03\15\03\22\03\23\03\00\04\01\04\0a\04"
    "\10\04\14\04\15\04\00\05\01\05\0a\05\0e\05\10\05\11\05"
    "\16\05\18\05\0a\06\10\06\18\06\0b\07\0f\07\0c\08\0d\08")

  (func $width (result i32) (i32.load (i32.const 4)))
  (func $height (result i32) (i32.load (i32.const 8)))
  (func $cells (result i32) (i32.mul (call $width) (call $height)))
  (func $scratch (result i32) (i32.add (i32.const 32) (call $cells)))
  (func $frame (result i32) (i32.add (i32.const 32) (i32.shl (call $cells) (i32.const 1))))

  (func (export "stateLen") (result i32) (i32.add (i32.const 32) (call $cells)))
  (func (export "framePtr") (result i32) (call $frame))

  (func (export "init") (param $w i32) (param $h i32) (result i32)
    (if (i32.or (i32.or (i32.lt_u (local.get $w) (i32.const 8)) (i32.gt_u (local.get $w) (i32.const 128)))
                (i32.or (i32.lt_u (local.get $h) (i32.const 8)) (i32.gt_u (local.get $h) (i32.const 128))))
      (then (return (i32.const 0))))
    (memory.fill (i32.const 0) (i32.const 0) (i32.const 126976))
    (i32.store (i32.const 0) (i32.const 0x3146494c))
    (i32.store (i32.const 4) (local.get $w))
    (i32.store (i32.const 8) (local.get $h))
    (i32.store (i32.const 24) (i32.const 2))
    (global.set $stepping (i32.const 0))
    (i32.const 1))

  ;; Address of cell (x, y), wrapping both coordinates on the torus.
  (func $at (param $x i32) (param $y i32) (result i32)
    (i32.add (i32.const 32)
      (i32.add (i32.mul (i32.rem_u (local.get $y) (call $height)) (call $width))
               (i32.rem_u (local.get $x) (call $width)))))

  (func $plot (param $x i32) (param $y i32) (param $alive i32)
    (local $p i32)
    (local.set $p (call $at (local.get $x) (local.get $y)))
    (if (local.get $alive)
      (then (if (i32.eqz (i32.load8_u (local.get $p))) (then (i32.store8 (local.get $p) (i32.const 1)))))
      (else (i32.store8 (local.get $p) (i32.const 0)))))

  (func $line (param $x0 i32) (param $y0 i32) (param $x1 i32) (param $y1 i32) (param $alive i32)
    (local $dx i32) (local $dy i32) (local $sx i32) (local $sy i32) (local $err i32) (local $e2 i32)
    (local.set $dx (select (i32.sub (local.get $x1) (local.get $x0)) (i32.sub (local.get $x0) (local.get $x1))
      (i32.ge_s (local.get $x1) (local.get $x0))))
    (local.set $dy (i32.sub (i32.const 0) (select (i32.sub (local.get $y1) (local.get $y0)) (i32.sub (local.get $y0) (local.get $y1))
      (i32.ge_s (local.get $y1) (local.get $y0)))))
    (local.set $sx (select (i32.const 1) (i32.const -1) (i32.lt_s (local.get $x0) (local.get $x1))))
    (local.set $sy (select (i32.const 1) (i32.const -1) (i32.lt_s (local.get $y0) (local.get $y1))))
    (local.set $err (i32.add (local.get $dx) (local.get $dy)))
    (block $done
      (loop $next
        (call $plot (local.get $x0) (local.get $y0) (local.get $alive))
        (br_if $done (i32.and (i32.eq (local.get $x0) (local.get $x1)) (i32.eq (local.get $y0) (local.get $y1))))
        (local.set $e2 (i32.shl (local.get $err) (i32.const 1)))
        (if (i32.ge_s (local.get $e2) (local.get $dy))
          (then (local.set $err (i32.add (local.get $err) (local.get $dy)))
                (local.set $x0 (i32.add (local.get $x0) (local.get $sx)))))
        (if (i32.le_s (local.get $e2) (local.get $dx))
          (then (local.set $err (i32.add (local.get $err) (local.get $dx)))
                (local.set $y0 (i32.add (local.get $y0) (local.get $sy)))))
        (br $next))))

  (func $glider (param $x i32) (param $y i32) (param $facing i32)
    (local $i i32) (local $dx i32) (local $dy i32)
    (loop $next
      (local.set $dx (i32.load8_u (i32.add (i32.const 126976) (i32.shl (local.get $i) (i32.const 1)))))
      (local.set $dy (i32.load8_u (i32.add (i32.const 126977) (i32.shl (local.get $i) (i32.const 1)))))
      (if (i32.and (local.get $facing) (i32.const 1)) (then (local.set $dx (i32.sub (i32.const 2) (local.get $dx)))))
      (if (i32.and (local.get $facing) (i32.const 2)) (then (local.set $dy (i32.sub (i32.const 2) (local.get $dy)))))
      (call $plot (i32.add (local.get $x) (local.get $dx)) (i32.add (local.get $y) (local.get $dy)) (i32.const 1))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $i) (i32.const 5)))))

  (func $pulsar (param $x i32) (param $y i32)
    (local $i i32) (local $p i32)
    (loop $next
      (local.set $p (i32.add (i32.const 127008) (i32.shl (local.get $i) (i32.const 1))))
      (call $plot (i32.add (local.get $x) (i32.load8_u (local.get $p)))
                  (i32.add (local.get $y) (i32.load8_u (i32.add (local.get $p) (i32.const 1)))) (i32.const 1))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $i) (i32.const 48)))))

  (func $gun (param $x i32) (param $y i32) (param $facing i32)
    (local $i i32) (local $dx i32) (local $dy i32)
    (loop $next
      (local.set $dx (i32.load8_u (i32.add (i32.const 127136) (i32.shl (local.get $i) (i32.const 1)))))
      (local.set $dy (i32.load8_u (i32.add (i32.const 127137) (i32.shl (local.get $i) (i32.const 1)))))
      (if (i32.and (local.get $facing) (i32.const 1)) (then (local.set $dx (i32.sub (i32.const 35) (local.get $dx)))))
      (if (i32.and (local.get $facing) (i32.const 2)) (then (local.set $dy (i32.sub (i32.const 8) (local.get $dy)))))
      (call $plot (i32.add (local.get $x) (local.get $dx)) (i32.add (local.get $y) (local.get $dy)) (i32.const 1))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $i) (i32.const 36)))))

  ;; A 16x16 xorshift32 soup; the seed is a function of the tick and the position only.
  (func $soup (param $x i32) (param $y i32)
    (local $s i32) (local $dx i32) (local $dy i32)
    (local.set $s (i32.or (i32.xor (i32.mul (i32.add (i32.load (i32.const 20)) (i32.const 1)) (i32.const 0x9e3779b1))
      (i32.or (i32.shl (local.get $x) (i32.const 16)) (local.get $y))) (i32.const 1)))
    (loop $rows
      (local.set $dx (i32.const 0))
      (loop $cols
        (local.set $s (i32.xor (local.get $s) (i32.shl (local.get $s) (i32.const 13))))
        (local.set $s (i32.xor (local.get $s) (i32.shr_u (local.get $s) (i32.const 17))))
        (local.set $s (i32.xor (local.get $s) (i32.shl (local.get $s) (i32.const 5))))
        (call $plot (i32.add (local.get $x) (local.get $dx)) (i32.add (local.get $y) (local.get $dy))
          (i32.lt_u (i32.and (local.get $s) (i32.const 7)) (i32.const 3)))
        (local.set $dx (i32.add (local.get $dx) (i32.const 1)))
        (br_if $cols (i32.lt_u (local.get $dx) (i32.const 16))))
      (local.set $dy (i32.add (local.get $dy) (i32.const 1)))
      (br_if $rows (i32.lt_u (local.get $dy) (i32.const 16)))))

  (func (export "apply") (param $op i32) (param $x i32) (param $y i32) (param $a i32) (param $b i32)
    (local $w i32) (local $h i32)
    (local.set $w (call $width))
    (local.set $h (call $height))
    (local.set $x (i32.rem_u (local.get $x) (local.get $w)))
    (local.set $y (i32.rem_u (local.get $y) (local.get $h)))
    (if (i32.or (i32.eq (local.get $op) (i32.const 1)) (i32.eq (local.get $op) (i32.const 2)))
      (then (call $line (local.get $x) (local.get $y) (i32.rem_u (local.get $a) (local.get $w))
              (i32.rem_u (local.get $b) (local.get $h)) (i32.eq (local.get $op) (i32.const 1)))
            (return)))
    (if (i32.eq (local.get $op) (i32.const 3)) (then (call $glider (local.get $x) (local.get $y) (local.get $a)) (return)))
    (if (i32.eq (local.get $op) (i32.const 4)) (then (call $pulsar (local.get $x) (local.get $y)) (return)))
    (if (i32.eq (local.get $op) (i32.const 5)) (then (i32.store (i32.const 16) (i32.const 1)) (return)))
    (if (i32.eq (local.get $op) (i32.const 6)) (then (i32.store (i32.const 16) (i32.const 0)) (return)))
    (if (i32.eq (local.get $op) (i32.const 7)) (then (global.set $stepping (i32.const 1)) (return)))
    (if (i32.eq (local.get $op) (i32.const 8))
      (then (memory.fill (i32.const 32) (i32.const 0) (call $cells)) (return)))
    (if (i32.eq (local.get $op) (i32.const 9)) (then (call $soup (local.get $x) (local.get $y)) (return)))
    (if (i32.eq (local.get $op) (i32.const 11)) (then (call $gun (local.get $x) (local.get $y) (local.get $a)) (return)))
    (if (i32.eq (local.get $op) (i32.const 10))
      (then (i32.store (i32.const 24) (select (i32.const 12) (select (local.get $x) (i32.const 1) (local.get $x))
                                              (i32.gt_u (local.get $x) (i32.const 12))))
            (i32.store (i32.const 28) (i32.const 0)))))

  ;; One generation on the torus: count the eight neighbours, write the scratch, copy back.
  (func $generation
    (local $w i32) (local $h i32) (local $x i32) (local $y i32) (local $up i32) (local $mid i32) (local $down i32)
    (local $left i32) (local $right i32) (local $n i32) (local $cur i32) (local $out i32) (local $next i32)
    (local.set $w (call $width))
    (local.set $h (call $height))
    (local.set $out (call $scratch))
    (loop $rows
      (local.set $mid (i32.add (i32.const 32) (i32.mul (local.get $y) (local.get $w))))
      (local.set $up (i32.add (i32.const 32) (i32.mul (select (i32.sub (local.get $h) (i32.const 1))
        (i32.sub (local.get $y) (i32.const 1)) (i32.eqz (local.get $y))) (local.get $w))))
      (local.set $down (i32.add (i32.const 32) (i32.mul (select (i32.const 0) (i32.add (local.get $y) (i32.const 1))
        (i32.eq (i32.add (local.get $y) (i32.const 1)) (local.get $h))) (local.get $w))))
      (local.set $x (i32.const 0))
      (loop $cols
        (local.set $left (select (i32.sub (local.get $w) (i32.const 1)) (i32.sub (local.get $x) (i32.const 1)) (i32.eqz (local.get $x))))
        (local.set $right (select (i32.const 0) (i32.add (local.get $x) (i32.const 1))
          (i32.eq (i32.add (local.get $x) (i32.const 1)) (local.get $w))))
        (local.set $n (i32.add
          (i32.add (i32.add (i32.ne (i32.load8_u (i32.add (local.get $up) (local.get $left))) (i32.const 0))
                            (i32.ne (i32.load8_u (i32.add (local.get $up) (local.get $x))) (i32.const 0)))
                   (i32.add (i32.ne (i32.load8_u (i32.add (local.get $up) (local.get $right))) (i32.const 0))
                            (i32.ne (i32.load8_u (i32.add (local.get $mid) (local.get $left))) (i32.const 0))))
          (i32.add (i32.add (i32.ne (i32.load8_u (i32.add (local.get $mid) (local.get $right))) (i32.const 0))
                            (i32.ne (i32.load8_u (i32.add (local.get $down) (local.get $left))) (i32.const 0)))
                   (i32.add (i32.ne (i32.load8_u (i32.add (local.get $down) (local.get $x))) (i32.const 0))
                            (i32.ne (i32.load8_u (i32.add (local.get $down) (local.get $right))) (i32.const 0))))))
        (local.set $cur (i32.load8_u (i32.add (local.get $mid) (local.get $x))))
        (local.set $next
          (if (result i32) (local.get $cur)
            (then (if (result i32) (i32.or (i32.eq (local.get $n) (i32.const 2)) (i32.eq (local.get $n) (i32.const 3)))
                    (then (select (i32.const 255) (i32.add (local.get $cur) (i32.const 1)) (i32.eq (local.get $cur) (i32.const 255))))
                    (else (i32.const 0))))
            (else (i32.eq (local.get $n) (i32.const 3)))))
        (i32.store8 (local.get $out) (local.get $next))
        (local.set $out (i32.add (local.get $out) (i32.const 1)))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br_if $cols (i32.lt_u (local.get $x) (local.get $w))))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $rows (i32.lt_u (local.get $y) (local.get $h))))
    (memory.copy (i32.const 32) (call $scratch) (call $cells))
    (i32.store (i32.const 12) (i32.add (i32.load (i32.const 12)) (i32.const 1))))

  ;; Close the tick: a running board advances every `period` ticks; a paused one only on a step.
  (func (export "finish")
    (local $phase i32)
    (i32.store (i32.const 20) (i32.add (i32.load (i32.const 20)) (i32.const 1)))
    (if (i32.load (i32.const 16))
      (then (if (global.get $stepping) (then (call $generation))))
      (else
        (local.set $phase (i32.add (i32.load (i32.const 28)) (i32.const 1)))
        (if (i32.ge_u (local.get $phase) (i32.load (i32.const 24)))
          (then (local.set $phase (i32.const 0)) (call $generation)))
        (i32.store (i32.const 28) (local.get $phase))))
    (global.set $stepping (i32.const 0)))

  (func (export "alive") (result i32)
    (local $p i32) (local $end i32) (local $n i32)
    (local.set $p (i32.const 32))
    (local.set $end (call $scratch))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
        (local.set $n (i32.add (local.get $n) (i32.ne (i32.load8_u (local.get $p)) (i32.const 0))))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $next)))
    (local.get $n))

  ;; RGBA, one pixel per cell: young cells bright, older ones settle into blue.
  (func (export "render")
    (local $p i32) (local $end i32) (local $out i32) (local $age i32)
    (local.set $p (i32.const 32))
    (local.set $end (call $scratch))
    (local.set $out (call $frame))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
        (local.set $age (i32.load8_u (local.get $p)))
        (if (local.get $age)
          (then
            (local.set $age (select (i32.const 32) (local.get $age) (i32.gt_u (local.get $age) (i32.const 32))))
            (i32.store (local.get $out) (i32.or (i32.or
              (i32.sub (i32.const 220) (i32.mul (local.get $age) (i32.const 6)))
              (i32.shl (i32.sub (i32.const 250) (i32.mul (local.get $age) (i32.const 3))) (i32.const 8)))
              (i32.or (i32.shl (i32.add (i32.const 160) (i32.shl (local.get $age) (i32.const 1))) (i32.const 16))
                      (i32.const 0xff000000)))))
          (else (i32.store (local.get $out) (i32.const 0xff100a07))))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (local.set $out (i32.add (local.get $out) (i32.const 4)))
        (br $next))))

  ;; FNV-1a 64 over the state bytes.
  (func (export "digest") (result i64)
    (local $p i32) (local $end i32) (local $hash i64)
    (local.set $hash (i64.const 0xcbf29ce484222325))
    (local.set $end (i32.add (i32.const 32) (call $cells)))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
        (local.set $hash (i64.mul (i64.xor (local.get $hash) (i64.extend_i32_u (i32.load8_u (local.get $p))))
          (i64.const 0x100000001b3)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $next)))
    (local.get $hash)))
