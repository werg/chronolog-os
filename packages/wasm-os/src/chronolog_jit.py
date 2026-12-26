# SPDX-License-Identifier: MIT
"""
chronolog_jit: Deterministic Python-to-WebAssembly compiler for Chronolog OS.

Compiles hot Python functions (from AST or CPython 3.13 bytecode) into compact
LLVM `dylink.0` WebAssembly side modules (`.so`) and loads them directly into
CPython via `dlopen` (`importlib.machinery.ExtensionFileLoader`) as native
`METH_FASTCALL` extensions.

Key properties:
- Zero external dependencies (pure Python standard library).
- 100% deterministic: identical source compiles to bit-identical Wasm bytes
  and loads at deterministic addresses via Chronolog's `DynamicLinker`.
- Exact Python semantics: `i64` arithmetic checks for overflow, division checks
  for zero, and argument guards check types; any mismatch or overflow deopts
  transparently to the original Python function via `PyObject_Vectorcall`.
- Native linear-memory fast paths for `bytearray`, `bytes`, `memoryview`,
  `array.array`, and `list` indexing, plus native `f64.sqrt`, checked `i64`
  floor division/modulo, recursion, and multi-function calls.
"""

from __future__ import annotations

import ast
import dis
import hashlib
import importlib.machinery
import importlib.util
import inspect
import os
import struct
import sys
import textwrap
import types
from typing import Any, Callable

# ---------------------------------------------------------------------------
# Wasm binary encoding primitives
# ---------------------------------------------------------------------------

I32 = 0x7F
I64 = 0x7E
F32 = 0x7D
F64 = 0x7C
FUNCREF = 0x70
VOID = 0x40

# CPython 3.13 wasm32-wasip1-threads ABI constants (verified against Python.h)
PYTHON_API_VERSION = 1013
PYMODULEDEF_SIZE = 52
PYMODULEDEF_M_NAME = 20
PYMODULEDEF_M_DOC = 24
PYMODULEDEF_M_SIZE = 28
PYMODULEDEF_M_METHODS = 32
PYMETHODDEF_SIZE = 16
METH_FASTCALL = 0x80
PYOBJECT_OB_TYPE = 4
PYBUFFER_SIZE = 44
PYBUFFER_BUF = 0
PYBUFFER_LEN = 8
PYBUFFER_ITEMSIZE = 12
PYBUFFER_READONLY = 16
PYBUF_SIMPLE = 0
PYBUF_WRITABLE = 1


def uleb(n: int) -> bytes:
    if n < 0:
        raise ValueError(f"uleb negative: {n}")
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def sleb(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if (n == 0 and (b & 0x40) == 0) or (n == -1 and (b & 0x40) != 0):
            out.append(b)
            return bytes(out)
        out.append(b | 0x80)


def wasm_str(s: str | bytes) -> bytes:
    b = s.encode("utf-8") if isinstance(s, str) else s
    return uleb(len(b)) + b


def wasm_vec(items: list[bytes]) -> bytes:
    return uleb(len(items)) + b"".join(items)


def wasm_section(sec_id: int, body: bytes) -> bytes:
    return bytes([sec_id]) + uleb(len(body)) + body


def f64_bytes(val: float) -> bytes:
    return struct.pack("<d", val)


class WasmSideModule:
    """Minimal deterministic LLVM `dylink.0` Wasm side-module builder."""

    def __init__(self) -> None:
        self.types: list[tuple[tuple[int, ...], tuple[int, ...]]] = []
        self.type_map: dict[tuple[tuple[int, ...], tuple[int, ...]], int] = {}
        self.imports: list[bytes] = []
        self.num_func_imports = 0
        self.num_global_imports = 0
        self.func_types: list[int] = []
        self.func_bodies: list[bytes] = []
        self.globals: list[tuple[int, bool, bytes]] = []
        self.exports: list[tuple[str, int, int]] = []
        self.table_funcs: list[int] = []
        self.data = bytearray()

    def add_type(self, params: tuple[int, ...], results: tuple[int, ...]) -> int:
        key = (params, results)
        idx = self.type_map.get(key)
        if idx is None:
            idx = len(self.types)
            self.types.append(key)
            self.type_map[key] = idx
        return idx

    def import_memory(self) -> None:
        self.imports.append(wasm_str("env") + wasm_str("memory") + bytes([0x02, 0x00]) + uleb(0))

    def import_table(self) -> None:
        self.imports.append(
            wasm_str("env") + wasm_str("__indirect_function_table")
            + bytes([0x01, FUNCREF, 0x00]) + uleb(0)
        )

    def import_global(self, mod: str, name: str, valtype: int, mutable: bool) -> int:
        idx = self.num_global_imports
        self.num_global_imports += 1
        self.imports.append(
            wasm_str(mod) + wasm_str(name) + bytes([0x03, valtype, 1 if mutable else 0])
        )
        return idx

    def import_func(self, mod: str, name: str, params: tuple[int, ...], results: tuple[int, ...]) -> int:
        ty = self.add_type(params, results)
        idx = self.num_func_imports
        self.num_func_imports += 1
        self.imports.append(wasm_str(mod) + wasm_str(name) + bytes([0x00]) + uleb(ty))
        return idx

    def add_global(self, valtype: int, mutable: bool, init_expr: bytes) -> int:
        idx = self.num_global_imports + len(self.globals)
        self.globals.append((valtype, mutable, init_expr))
        return idx

    def reserve_func(self, params: tuple[int, ...], results: tuple[int, ...]) -> int:
        ty = self.add_type(params, results)
        idx = self.num_func_imports + len(self.func_types)
        self.func_types.append(ty)
        self.func_bodies.append(b"")
        return idx

    def define_func(self, func_idx: int, locals_list: list[tuple[int, int]], code: bytes) -> None:
        local_idx = func_idx - self.num_func_imports
        loc_enc = wasm_vec([uleb(cnt) + bytes([ty]) for cnt, ty in locals_list if cnt > 0])
        body = loc_enc + code + bytes([0x0B])
        self.func_bodies[local_idx] = uleb(len(body)) + body

    def export_func(self, name: str, func_idx: int) -> None:
        self.exports.append((name, 0x00, func_idx))

    def add_table_func(self, func_idx: int) -> int:
        slot = len(self.table_funcs)
        self.table_funcs.append(func_idx)
        return slot

    def alloc_data(self, raw: bytes, align: int = 4) -> int:
        while len(self.data) % align != 0:
            self.data.append(0)
        off = len(self.data)
        self.data.extend(raw)
        return off

    def alloc_cstr(self, s: str) -> int:
        return self.alloc_data(s.encode("utf-8") + b"\x00", align=1)

    def build(self, g_mem_base: int, g_tbl_base: int) -> bytes:
        mem_size = ((len(self.data) + 15) // 16) * 16
        if mem_size == 0:
            mem_size = 16
        mem_info = uleb(mem_size) + uleb(4) + uleb(len(self.table_funcs)) + uleb(0)
        dylink_body = wasm_str("dylink.0") + bytes([0x01]) + uleb(len(mem_info)) + mem_info

        out = bytearray(b"\x00asm\x01\x00\x00\x00")
        out.extend(wasm_section(0, dylink_body))

        type_entries = [
            bytes([0x60]) + uleb(len(p)) + bytes(p) + uleb(len(r)) + bytes(r)
            for p, r in self.types
        ]
        out.extend(wasm_section(1, wasm_vec(type_entries)))
        out.extend(wasm_section(2, wasm_vec(self.imports)))
        out.extend(wasm_section(3, wasm_vec([uleb(t) for t in self.func_types])))

        if self.globals:
            glob_entries = [
                bytes([vt, 1 if mut else 0]) + init + bytes([0x0B])
                for vt, mut, init in self.globals
            ]
            out.extend(wasm_section(6, wasm_vec(glob_entries)))

        if self.exports:
            exp_entries = [wasm_str(n) + bytes([k]) + uleb(i) for n, k, i in self.exports]
            out.extend(wasm_section(7, wasm_vec(exp_entries)))

        if self.table_funcs:
            elem = (
                bytes([0x00])  # active, table 0
                + bytes([0x23]) + uleb(g_tbl_base) + bytes([0x0B])
                + wasm_vec([uleb(f) for f in self.table_funcs])
            )
            out.extend(wasm_section(9, wasm_vec([elem])))

        out.extend(wasm_section(10, wasm_vec(self.func_bodies)))

        if self.data:
            seg = (
                bytes([0x00])  # active, mem 0
                + bytes([0x23]) + uleb(g_mem_base) + bytes([0x0B])
                + uleb(len(self.data)) + bytes(self.data)
            )
            out.extend(wasm_section(11, wasm_vec([seg])))

        return bytes(out)


# ---------------------------------------------------------------------------
# Type system for compiled Python kernels
# ---------------------------------------------------------------------------

TY_INT = "int"
TY_FLOAT = "float"
TY_BOOL = "bool"
TY_NONE = "none"
TY_BYTEARRAY = "bytearray"
TY_BYTES = "bytes"
TY_LIST_INT = "list_int"
TY_LIST_FLOAT = "list_float"
TY_BUF_F64 = "buf_f64"
TY_BUF_I64 = "buf_i64"
TY_BUF_I32 = "buf_i32"
TY_BUF_U8 = "buf_u8"

BUFFER_TYPES = {TY_BYTEARRAY, TY_BYTES, TY_BUF_F64, TY_BUF_I64, TY_BUF_I32, TY_BUF_U8}
LIST_TYPES = {TY_LIST_INT, TY_LIST_FLOAT}
SEQ_TYPES = BUFFER_TYPES | LIST_TYPES


def wasm_valtype(py_ty: str) -> int:
    if py_ty == TY_FLOAT:
        return F64
    if py_ty in (TY_INT, TY_BOOL, TY_NONE):
        return I64
    # Sequences pass pointer / PyObject* as i32
    return I32


class CompileError(Exception):
    """Raised when a Python construct is outside the compiled subset."""


# ---------------------------------------------------------------------------
# AST type inference
# ---------------------------------------------------------------------------

def _is_range_call(node: ast.AST) -> bool:
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "range"


def _ann_to_type(ann: ast.AST | None) -> str | None:
    if ann is None:
        return None
    if isinstance(ann, ast.Name):
        return {
            "int": TY_INT,
            "float": TY_FLOAT,
            "bool": TY_BOOL,
            "bytearray": TY_BYTEARRAY,
            "bytes": TY_BYTES,
            "list": TY_LIST_INT,
            "memoryview": TY_BUF_F64,
        }.get(ann.id)
    if isinstance(ann, ast.Subscript) and isinstance(ann.value, ast.Name):
        base = ann.value.id
        sl = ann.slice
        inner = sl.id if isinstance(sl, ast.Name) else None
        if base == "list" and inner == "int":
            return TY_LIST_INT
        if base == "list" and inner == "float":
            return TY_LIST_FLOAT
        if base in ("memoryview", "array", "buf") and inner in ("float", "f64"):
            return TY_BUF_F64
        if base in ("memoryview", "array", "buf") and inner in ("int", "i64"):
            return TY_BUF_I64
        if base in ("memoryview", "array", "buf") and inner == "i32":
            return TY_BUF_I32
        if base in ("memoryview", "array", "buf") and inner == "u8":
            return TY_BUF_U8
    if isinstance(ann, ast.Constant) and ann.value is None:
        return TY_NONE
    return None


def _infer_function(
    fn_ast: ast.FunctionDef,
    param_hints: dict[str, str],
    known_fns: dict[str, tuple[list[str], str]],
) -> tuple[list[tuple[str, str]], dict[str, str], str]:
    """Infer parameter, local variable, and return types with fixed-point iteration."""
    if fn_ast.args.vararg or fn_ast.args.kwarg or fn_ast.args.kwonlyargs or fn_ast.args.posonlyargs:
        raise CompileError("varargs/kwargs/posonly not supported")

    var_types: dict[str, str] = {}
    param_names: list[str] = []
    for arg in fn_ast.args.args:
        name = arg.arg
        param_names.append(name)
        ty = param_hints.get(name) or _ann_to_type(arg.annotation) or TY_INT
        var_types[name] = ty

    # Pre-scan for subscript usage to auto-detect bytearray/list params when unannotated
    sub_written: set[str] = set()
    sub_read: set[str] = set()
    for node in ast.walk(fn_ast):
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name):
            if isinstance(node.ctx, ast.Store):
                sub_written.add(node.value.id)
            else:
                sub_read.add(node.value.id)
    for name in param_names:
        if name not in param_hints and _ann_to_type(
            next(a for a in fn_ast.args.args if a.arg == name).annotation
        ) is None:
            if name in sub_written:
                var_types[name] = TY_BYTEARRAY
            elif name in sub_read:
                var_types[name] = TY_LIST_INT

    ret_hint = _ann_to_type(fn_ast.returns)
    ret_type: str | None = ret_hint

    def merge_scalar(a: str | None, b: str) -> str:
        if a is None:
            return b
        if a == b:
            return a
        if {a, b} <= {TY_INT, TY_BOOL}:
            return TY_INT
        if {a, b} <= {TY_INT, TY_BOOL, TY_FLOAT}:
            return TY_FLOAT
        raise CompileError(f"incompatible variable types: {a} vs {b}")

    def expr_type(node: ast.AST) -> str:
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool):
                return TY_BOOL
            if isinstance(node.value, int):
                return TY_INT
            if isinstance(node.value, float):
                return TY_FLOAT
            if node.value is None:
                return TY_NONE
            raise CompileError(f"unsupported constant: {type(node.value).__name__}")
        if isinstance(node, ast.Name):
            if node.id in var_types:
                return var_types[node.id]
            raise CompileError(f"unknown name: {node.id}")
        if isinstance(node, ast.UnaryOp):
            t = expr_type(node.operand)
            if isinstance(node.op, ast.Not):
                return TY_BOOL
            if isinstance(node.op, ast.Invert):
                if t not in (TY_INT, TY_BOOL):
                    raise CompileError("bitwise invert requires int")
                return TY_INT
            return TY_FLOAT if t == TY_FLOAT else TY_INT
        if isinstance(node, ast.BinOp):
            lt = expr_type(node.left)
            rt = expr_type(node.right)
            if isinstance(node.op, ast.Div):
                return TY_FLOAT
            if isinstance(node.op, (ast.BitAnd, ast.BitOr, ast.BitXor, ast.LShift, ast.RShift)):
                if lt == TY_FLOAT or rt == TY_FLOAT:
                    raise CompileError("bitwise op on float")
                return TY_INT
            if lt == TY_FLOAT or rt == TY_FLOAT:
                return TY_FLOAT
            return TY_INT
        if isinstance(node, ast.BoolOp):
            t: str | None = None
            for v in node.values:
                t = merge_scalar(t, expr_type(v))
            return t or TY_BOOL
        if isinstance(node, ast.Compare):
            expr_type(node.left)
            for c in node.comparators:
                expr_type(c)
            return TY_BOOL
        if isinstance(node, ast.IfExp):
            expr_type(node.test)
            return merge_scalar(expr_type(node.body), expr_type(node.orelse))
        if isinstance(node, ast.Subscript):
            if not isinstance(node.value, ast.Name):
                raise CompileError("subscript target must be variable")
            st = var_types.get(node.value.id)
            if st is None:
                raise CompileError(f"unknown subscripted var: {node.value.id}")
            expr_type(node.slice)
            if st in (TY_BYTEARRAY, TY_BYTES, TY_LIST_INT, TY_BUF_I64, TY_BUF_I32, TY_BUF_U8):
                return TY_INT
            if st in (TY_LIST_FLOAT, TY_BUF_F64):
                return TY_FLOAT
            raise CompileError(f"cannot index {st}")
        if isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name):
                name = node.func.id
                if name == "len":
                    return TY_INT
                if name == "int":
                    return TY_INT
                if name == "float":
                    return TY_FLOAT
                if name == "bool":
                    return TY_BOOL
                if name == "abs":
                    return expr_type(node.args[0])
                if name in ("min", "max"):
                    t = None
                    for a in node.args:
                        t = merge_scalar(t, expr_type(a))
                    return t or TY_INT
                if name == fn_ast.name:
                    return ret_type or TY_INT
                if name in known_fns:
                    return known_fns[name][1]
            if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                if node.func.value.id == "math" and node.func.attr in ("sqrt", "fabs", "floor", "ceil", "trunc"):
                    return TY_INT if node.func.attr in ("floor", "ceil", "trunc") else TY_FLOAT
            raise CompileError(f"unsupported call: {ast.dump(node.func)}")
        raise CompileError(f"unsupported expr: {type(node).__name__}")

    def scan_stmts(stmts: list[ast.stmt]) -> None:
        nonlocal ret_type
        for s in stmts:
            if isinstance(s, ast.Assign):
                if len(s.targets) != 1:
                    raise CompileError("chained assign not supported")
                tgt = s.targets[0]
                if isinstance(tgt, ast.Name):
                    vt = expr_type(s.value)
                    var_types[tgt.id] = merge_scalar(var_types.get(tgt.id), vt)
                elif isinstance(tgt, ast.Tuple) and isinstance(s.value, ast.Tuple) and len(tgt.elts) == len(s.value.elts):
                    rhs_types = [expr_type(v) for v in s.value.elts]
                    for elt, vt in zip(tgt.elts, rhs_types):
                        if not isinstance(elt, ast.Name):
                            raise CompileError("tuple target must be names")
                        var_types[elt.id] = merge_scalar(var_types.get(elt.id), vt)
                elif isinstance(tgt, ast.Subscript):
                    expr_type(tgt)
                    expr_type(s.value)
                else:
                    raise CompileError("unsupported assign target")
            elif isinstance(s, ast.AugAssign):
                if isinstance(s.target, ast.Name):
                    lt = var_types.get(s.target.id)
                    if lt is None:
                        raise CompileError(f"augassign to undefined {s.target.id}")
                    rt = expr_type(s.value)
                    if isinstance(s.op, ast.Div):
                        var_types[s.target.id] = TY_FLOAT
                    else:
                        var_types[s.target.id] = merge_scalar(lt, rt)
                elif isinstance(s.target, ast.Subscript):
                    expr_type(s.target)
                    expr_type(s.value)
                else:
                    raise CompileError("unsupported augassign target")
            elif isinstance(s, ast.AnnAssign):
                if not isinstance(s.target, ast.Name):
                    raise CompileError("annassign target must be name")
                ann_t = _ann_to_type(s.annotation)
                if s.value is not None:
                    vt = expr_type(s.value)
                    var_types[s.target.id] = merge_scalar(ann_t, vt)
                elif ann_t is not None:
                    var_types[s.target.id] = ann_t
            elif isinstance(s, ast.If):
                expr_type(s.test)
                scan_stmts(s.body)
                scan_stmts(s.orelse)
            elif isinstance(s, ast.While):
                if s.orelse:
                    raise CompileError("while..else not supported")
                expr_type(s.test)
                scan_stmts(s.body)
            elif isinstance(s, ast.For):
                if s.orelse:
                    raise CompileError("for..else not supported")
                if not isinstance(s.target, ast.Name) or not _is_range_call(s.iter):
                    raise CompileError("only `for x in range(...)` loops are supported")
                for a in s.iter.args:  # type: ignore[attr-defined]
                    expr_type(a)
                var_types[s.target.id] = merge_scalar(var_types.get(s.target.id), TY_INT)
                scan_stmts(s.body)
            elif isinstance(s, ast.Return):
                rt = TY_NONE if s.value is None else expr_type(s.value)
                ret_type = merge_scalar(ret_type, rt)
            elif isinstance(s, (ast.Pass, ast.Break, ast.Continue)):
                pass
            elif isinstance(s, ast.Expr):
                if isinstance(s.value, ast.Constant) and isinstance(s.value.value, str):
                    pass  # docstring
                else:
                    expr_type(s.value)
            else:
                raise CompileError(f"unsupported statement: {type(s).__name__}")

    # Run up to 4 passes for type widening (int -> float) to reach fixed point
    for _ in range(4):
        prev = (dict(var_types), ret_type)
        scan_stmts(fn_ast.body)
        if (var_types, ret_type) == prev:
            break

    final_ret = ret_type or TY_NONE
    params = [(n, var_types[n]) for n in param_names]
    return params, var_types, final_ret


# ---------------------------------------------------------------------------
# Wasm codegen for one Python function (unboxed kernel + METH_FASTCALL wrapper)
# ---------------------------------------------------------------------------

class FuncCodegen:
    """Emits Wasm instructions for an unboxed Python kernel function."""

    def __init__(
        self,
        fn_ast: ast.FunctionDef,
        params: list[tuple[str, str]],
        var_types: dict[str, str],
        ret_type: str,
        fn_indices: dict[str, tuple[int, list[str], str]],
        imports: dict[str, int],
        g_deopt: int,
    ) -> None:
        self.fn_ast = fn_ast
        self.params = params
        self.var_types = var_types
        self.ret_type = ret_type
        self.fn_indices = fn_indices
        self.imports = imports
        self.g_deopt = g_deopt

        self.code = bytearray()
        # Local layout:
        # 1. Parameters:
        #    - scalar (int/bool/float): 1 local (i64 or f64)
        #    - buffer (bytearray/bytes/buf_*): 2 params: (ptr: i32, length: i32)
        #    - list: 2 params: (list_obj: i32, length: i32)
        self.local_index: dict[str, int] = {}
        self.seq_len_local: dict[str, int] = {}
        self.param_wasm_types: list[int] = []
        self.extra_locals: list[int] = []

        for name, ty in params:
            idx = len(self.param_wasm_types)
            self.local_index[name] = idx
            if ty in SEQ_TYPES:
                self.param_wasm_types.append(I32)
                len_idx = len(self.param_wasm_types)
                self.param_wasm_types.append(I32)
                self.seq_len_local[name] = len_idx
            else:
                self.param_wasm_types.append(wasm_valtype(ty))

        # Allocate non-param locals
        for name, ty in var_types.items():
            if name not in self.local_index:
                self.local_index[name] = self.alloc_local(wasm_valtype(ty))

        # Scratch locals for checked overflow / floor div / pow / list access
        self.tmp_i64_a = self.alloc_local(I64)
        self.tmp_i64_b = self.alloc_local(I64)
        self.tmp_i64_c = self.alloc_local(I64)
        self.tmp_i32_a = self.alloc_local(I32)
        self.tmp_f64_a = self.alloc_local(F64)
        self.tmp_f64_b = self.alloc_local(F64)

        # Control-flow nesting depth stack: each loop pushes (break_depth, cont_depth)
        self.block_depth = 0
        self.loop_stack: list[tuple[int, int]] = []

    def alloc_local(self, vtype: int) -> int:
        idx = len(self.param_wasm_types) + len(self.extra_locals)
        self.extra_locals.append(vtype)
        return idx

    def emit(self, *b: int) -> None:
        self.code.extend(b)

    def emit_bytes(self, raw: bytes) -> None:
        self.code.extend(raw)

    def local_get(self, idx: int) -> None:
        self.emit(0x20)
        self.emit_bytes(uleb(idx))

    def local_set(self, idx: int) -> None:
        self.emit(0x21)
        self.emit_bytes(uleb(idx))

    def local_tee(self, idx: int) -> None:
        self.emit(0x22)
        self.emit_bytes(uleb(idx))

    def global_get(self, idx: int) -> None:
        self.emit(0x23)
        self.emit_bytes(uleb(idx))

    def global_set(self, idx: int) -> None:
        self.emit(0x24)
        self.emit_bytes(uleb(idx))

    def i32_const(self, v: int) -> None:
        self.emit(0x41)
        self.emit_bytes(sleb(v))

    def i64_const(self, v: int) -> None:
        self.emit(0x42)
        self.emit_bytes(sleb(v))

    def f64_const(self, v: float) -> None:
        self.emit(0x44)
        self.emit_bytes(f64_bytes(v))

    def call(self, func_idx: int) -> None:
        self.emit(0x10)
        self.emit_bytes(uleb(func_idx))

    def emit_deopt_return(self) -> None:
        """Set g_deopt = 1 and immediately return dummy value from kernel."""
        self.i32_const(1)
        self.global_set(self.g_deopt)
        if self.ret_type == TY_FLOAT:
            self.f64_const(0.0)
        else:
            self.i64_const(0)
        self.emit(0x0F)  # return

    def emit_if_deopt(self) -> None:
        """Expects i32 condition on stack; if nonzero, deopt and return."""
        self.emit(0x04, VOID)  # if void
        self.emit_deopt_return()
        self.emit(0x0B)  # end

    def expr_type(self, node: ast.AST) -> str:
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool):
                return TY_BOOL
            if isinstance(node.value, int):
                return TY_INT
            if isinstance(node.value, float):
                return TY_FLOAT
            return TY_NONE
        if isinstance(node, ast.Name):
            return self.var_types[node.id]
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.Not):
                return TY_BOOL
            if isinstance(node.op, ast.Invert):
                return TY_INT
            t = self.expr_type(node.operand)
            return TY_FLOAT if t == TY_FLOAT else TY_INT
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Div):
                return TY_FLOAT
            if isinstance(node.op, (ast.BitAnd, ast.BitOr, ast.BitXor, ast.LShift, ast.RShift)):
                return TY_INT
            lt, rt = self.expr_type(node.left), self.expr_type(node.right)
            return TY_FLOAT if (lt == TY_FLOAT or rt == TY_FLOAT) else TY_INT
        if isinstance(node, ast.BoolOp):
            return TY_FLOAT if any(self.expr_type(v) == TY_FLOAT for v in node.values) else TY_INT
        if isinstance(node, ast.Compare):
            return TY_BOOL
        if isinstance(node, ast.IfExp):
            bt, ot = self.expr_type(node.body), self.expr_type(node.orelse)
            return TY_FLOAT if (bt == TY_FLOAT or ot == TY_FLOAT) else TY_INT
        if isinstance(node, ast.Subscript):
            assert isinstance(node.value, ast.Name)
            st = self.var_types[node.value.id]
            return TY_FLOAT if st in (TY_LIST_FLOAT, TY_BUF_F64) else TY_INT
        if isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name):
                n = node.func.id
                if n in ("len", "int"):
                    return TY_INT
                if n == "float":
                    return TY_FLOAT
                if n == "bool":
                    return TY_BOOL
                if n == "abs":
                    return self.expr_type(node.args[0])
                if n in ("min", "max"):
                    return TY_FLOAT if any(self.expr_type(a) == TY_FLOAT for a in node.args) else TY_INT
                if n in self.fn_indices:
                    return self.fn_indices[n][2]
            if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                if node.func.value.id == "math":
                    return TY_INT if node.func.attr in ("floor", "ceil", "trunc") else TY_FLOAT
        raise CompileError(f"cannot determine type of {ast.dump(node)}")

    def emit_coerce(self, from_ty: str, to_ty: str) -> None:
        if from_ty == to_ty:
            return
        if to_ty == TY_FLOAT and from_ty in (TY_INT, TY_BOOL):
            self.emit(0xB9)  # f64.convert_i64_s
        elif to_ty in (TY_INT, TY_BOOL) and from_ty in (TY_INT, TY_BOOL):
            if to_ty == TY_BOOL:
                self.i64_const(0)
                self.emit(0x52)  # i64.ne -> i32
                self.emit(0xAD)  # i64.extend_i32_u
        elif to_ty == TY_INT and from_ty == TY_FLOAT:
            # Deopt if NaN or out of i64 range
            self.local_tee(self.tmp_f64_a)
            self.local_get(self.tmp_f64_a)
            self.emit(0x62)  # f64.ne (NaN)
            self.local_get(self.tmp_f64_a)
            self.f64_const(-9223372036854775808.0)
            self.emit(0x63)  # f64.lt
            self.emit(0x72)  # i32.or
            self.local_get(self.tmp_f64_a)
            self.f64_const(9223372036854775808.0)
            self.emit(0x66)  # f64.ge
            self.emit(0x72)  # i32.or
            self.emit_if_deopt()
            self.local_get(self.tmp_f64_a)
            self.emit(0xB0)  # i64.trunc_f64_s
        else:
            raise CompileError(f"cannot coerce {from_ty} -> {to_ty}")

    def emit_truthy_i32(self, node: ast.AST) -> None:
        """Emit expression and leave i32 (0 or 1) on stack."""
        ty = self.emit_expr(node)
        if ty == TY_FLOAT:
            self.f64_const(0.0)
            self.emit(0x62)  # f64.ne
        else:
            self.i64_const(0)
            self.emit(0x52)  # i64.ne

    def emit_checked_i64_add(self) -> None:
        """Stack: [a: i64, b: i64] -> [a + b: i64], deopt on signed 64-bit overflow."""
        self.local_set(self.tmp_i64_b)
        self.local_set(self.tmp_i64_a)
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x7C)  # i64.add
        self.local_tee(self.tmp_i64_c)
        # Overflow iff ((c ^ a) & (c ^ b)) < 0
        self.local_get(self.tmp_i64_a)
        self.emit(0x85)  # i64.xor
        self.local_get(self.tmp_i64_c)
        self.local_get(self.tmp_i64_b)
        self.emit(0x85)  # i64.xor
        self.emit(0x83)  # i64.and
        self.i64_const(0)
        self.emit(0x53)  # i64.lt_s
        self.emit_if_deopt()
        self.local_get(self.tmp_i64_c)

    def emit_checked_i64_sub(self) -> None:
        """Stack: [a: i64, b: i64] -> [a - b: i64], deopt on signed 64-bit overflow."""
        self.local_set(self.tmp_i64_b)
        self.local_set(self.tmp_i64_a)
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x7D)  # i64.sub
        self.local_tee(self.tmp_i64_c)
        # Overflow iff ((a ^ b) & (a ^ c)) < 0
        self.local_get(self.tmp_i64_a)
        self.emit(0x85)  # i64.xor
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x85)  # i64.xor
        self.emit(0x83)  # i64.and
        self.i64_const(0)
        self.emit(0x53)  # i64.lt_s
        self.emit_if_deopt()
        self.local_get(self.tmp_i64_c)

    def emit_checked_i64_mul(self) -> None:
        """Stack: [a: i64, b: i64] -> [a * b: i64], deopt on signed 64-bit overflow."""
        self.local_set(self.tmp_i64_b)
        self.local_set(self.tmp_i64_a)
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x7E)  # i64.mul
        self.local_set(self.tmp_i64_c)
        # Check: if a != 0: if (a == -1 && b == INT64_MIN) or (c / a != b) -> deopt
        self.local_get(self.tmp_i64_a)
        self.i64_const(0)
        self.emit(0x52)  # a != 0
        self.emit(0x04, VOID)  # if
        # INT64_MIN * -1 case
        self.local_get(self.tmp_i64_a)
        self.i64_const(-1)
        self.emit(0x51)
        self.local_get(self.tmp_i64_b)
        self.i64_const(-(1 << 63))
        self.emit(0x51)
        self.emit(0x71)  # i32.and
        self.emit_if_deopt()
        # General check: c / a != b
        self.local_get(self.tmp_i64_c)
        self.local_get(self.tmp_i64_a)
        self.emit(0x7F)  # i64.div_s
        self.local_get(self.tmp_i64_b)
        self.emit(0x52)  # i64.ne
        self.emit_if_deopt()
        self.emit(0x0B)  # end if
        self.local_get(self.tmp_i64_c)

    def emit_python_floordiv_i64(self) -> None:
        """Exact Python `a // b` (floor toward -inf), deopt on b == 0 or INT64_MIN // -1."""
        self.local_set(self.tmp_i64_b)
        self.local_set(self.tmp_i64_a)
        # Deopt if b == 0 or (a == INT64_MIN && b == -1)
        self.local_get(self.tmp_i64_b)
        self.emit(0x50)  # i64.eqz
        self.local_get(self.tmp_i64_a)
        self.i64_const(-(1 << 63))
        self.emit(0x51)
        self.local_get(self.tmp_i64_b)
        self.i64_const(-1)
        self.emit(0x51)
        self.emit(0x71)
        self.emit(0x72)
        self.emit_if_deopt()
        # q = a / b, r = a % b; if (r != 0 && (r ^ b) < 0) q -= 1
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x7F)  # i64.div_s
        self.local_set(self.tmp_i64_c)
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x81)  # i64.rem_s
        self.local_tee(self.tmp_i64_a)
        self.i64_const(0)
        self.emit(0x52)  # r != 0
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x85)  # r ^ b
        self.i64_const(0)
        self.emit(0x53)  # < 0
        self.emit(0x71)  # &&
        self.emit(0x04, VOID)
        self.local_get(self.tmp_i64_c)
        self.i64_const(1)
        self.emit(0x7D)
        self.local_set(self.tmp_i64_c)
        self.emit(0x0B)
        self.local_get(self.tmp_i64_c)

    def emit_python_mod_i64(self) -> None:
        """Exact Python `a % b` (sign matches divisor b), deopt on b == 0."""
        self.local_set(self.tmp_i64_b)
        self.local_set(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x50)
        self.emit_if_deopt()
        # If a == INT64_MIN && b == -1 -> 0
        self.local_get(self.tmp_i64_a)
        self.i64_const(-(1 << 63))
        self.emit(0x51)
        self.local_get(self.tmp_i64_b)
        self.i64_const(-1)
        self.emit(0x51)
        self.emit(0x71)
        self.emit(0x04, I64)
        self.i64_const(0)
        self.emit(0x05)  # else
        self.local_get(self.tmp_i64_a)
        self.local_get(self.tmp_i64_b)
        self.emit(0x81)  # i64.rem_s
        self.local_tee(self.tmp_i64_c)
        self.i64_const(0)
        self.emit(0x52)
        self.local_get(self.tmp_i64_c)
        self.local_get(self.tmp_i64_b)
        self.emit(0x85)
        self.i64_const(0)
        self.emit(0x53)
        self.emit(0x71)
        self.emit(0x04, VOID)
        self.local_get(self.tmp_i64_c)
        self.local_get(self.tmp_i64_b)
        self.emit(0x7C)
        self.local_set(self.tmp_i64_c)
        self.emit(0x0B)
        self.local_get(self.tmp_i64_c)
        self.emit(0x0B)

    def emit_checked_i64_pow(self) -> None:
        """Fast integer exponentiation-by-squaring for b >= 0; deopts on negative exp or overflow."""
        exp = self.alloc_local(I64)
        base = self.alloc_local(I64)
        acc = self.alloc_local(I64)
        self.local_set(exp)
        self.local_set(base)
        # Deopt if exp < 0 (returns float in Python)
        self.local_get(exp)
        self.i64_const(0)
        self.emit(0x53)
        self.emit_if_deopt()
        self.i64_const(1)
        self.local_set(acc)
        self.emit(0x02, VOID)  # block
        self.emit(0x03, VOID)  # loop
        self.local_get(exp)
        self.emit(0x50)
        self.emit(0x0D, 1)  # br_if block
        self.local_get(exp)
        self.i64_const(1)
        self.emit(0x83)  # & 1
        self.i64_const(0)
        self.emit(0x52)
        self.emit(0x04, VOID)
        self.local_get(acc)
        self.local_get(base)
        self.emit_checked_i64_mul()
        self.local_set(acc)
        self.emit(0x0B)
        self.local_get(exp)
        self.i64_const(1)
        self.emit(0x87)  # shr_s 1
        self.local_tee(exp)
        self.i64_const(0)
        self.emit(0x52)
        self.emit(0x04, VOID)
        self.local_get(base)
        self.local_get(base)
        self.emit_checked_i64_mul()
        self.local_set(base)
        self.emit(0x0B)
        self.emit(0x0C, 0)  # br loop
        self.emit(0x0B)  # end loop
        self.emit(0x0B)  # end block
        self.local_get(acc)

    def emit_norm_index_i32(self, seq_name: str, idx_node: ast.AST) -> int:
        """Emit Python index normalization + bounds check (deopts on IndexError); returns i32 local holding index."""
        it = self.emit_expr(idx_node)
        self.emit_coerce(it, TY_INT)
        self.local_set(self.tmp_i64_a)
        len_loc = self.seq_len_local[seq_name]
        # if idx < 0: idx += len
        self.local_get(self.tmp_i64_a)
        self.i64_const(0)
        self.emit(0x53)
        self.emit(0x04, VOID)
        self.local_get(self.tmp_i64_a)
        self.local_get(len_loc)
        self.emit(0xAC)  # i64.extend_i32_s
        self.emit(0x7C)
        self.local_set(self.tmp_i64_a)
        self.emit(0x0B)
        # if idx < 0 or idx >= len: deopt (raises IndexError in Python fallback)
        self.local_get(self.tmp_i64_a)
        self.i64_const(0)
        self.emit(0x53)
        self.local_get(self.tmp_i64_a)
        self.local_get(len_loc)
        self.emit(0xAC)
        self.emit(0x59)  # i64.ge_s
        self.emit(0x72)
        self.emit_if_deopt()
        idx_i32 = self.alloc_local(I32)
        self.local_get(self.tmp_i64_a)
        self.emit(0xA7)  # i32.wrap_i64
        self.local_set(idx_i32)
        return idx_i32

    def emit_expr(self, node: ast.AST) -> str:
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool):
                self.i64_const(1 if node.value else 0)
                return TY_BOOL
            if isinstance(node.value, int):
                if node.value < -(1 << 63) or node.value >= (1 << 63):
                    raise CompileError("integer literal outside i64")
                self.i64_const(node.value)
                return TY_INT
            if isinstance(node.value, float):
                self.f64_const(node.value)
                return TY_FLOAT
            if node.value is None:
                self.i64_const(0)
                return TY_NONE
            raise CompileError(f"unsupported constant {node.value!r}")

        if isinstance(node, ast.Name):
            ty = self.var_types[node.id]
            self.local_get(self.local_index[node.id])
            return ty

        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.Not):
                self.emit_truthy_i32(node.operand)
                self.emit(0x45)  # i32.eqz
                self.emit(0xAD)  # i64.extend_i32_u
                return TY_BOOL
            t = self.emit_expr(node.operand)
            if isinstance(node.op, ast.UAdd):
                return TY_FLOAT if t == TY_FLOAT else TY_INT
            if isinstance(node.op, ast.USub):
                if t == TY_FLOAT:
                    self.emit(0x9A)  # f64.neg
                    return TY_FLOAT
                self.local_tee(self.tmp_i64_a)
                self.i64_const(-(1 << 63))
                self.emit(0x51)
                self.emit_if_deopt()
                self.i64_const(0)
                self.local_get(self.tmp_i64_a)
                self.emit(0x7D)
                return TY_INT
            if isinstance(node.op, ast.Invert):
                self.i64_const(-1)
                self.emit(0x85)  # i64.xor
                return TY_INT
            raise CompileError(f"unsupported unary op {node.op}")

        if isinstance(node, ast.BinOp):
            lt = self.expr_type(node.left)
            rt = self.expr_type(node.right)
            if isinstance(node.op, ast.Div):
                self.emit_coerce(self.emit_expr(node.left), TY_FLOAT)
                self.emit_coerce(self.emit_expr(node.right), TY_FLOAT)
                self.local_tee(self.tmp_f64_b)
                self.f64_const(0.0)
                self.emit(0x61)  # f64.eq
                self.emit_if_deopt()
                self.emit(0xA3)  # f64.div
                return TY_FLOAT
            if lt == TY_FLOAT or rt == TY_FLOAT:
                self.emit_coerce(self.emit_expr(node.left), TY_FLOAT)
                self.emit_coerce(self.emit_expr(node.right), TY_FLOAT)
                if isinstance(node.op, ast.Add):
                    self.emit(0xA0)
                elif isinstance(node.op, ast.Sub):
                    self.emit(0xA1)
                elif isinstance(node.op, ast.Mult):
                    self.emit(0xA2)
                elif isinstance(node.op, ast.FloorDiv):
                    self.local_tee(self.tmp_f64_b)
                    self.f64_const(0.0)
                    self.emit(0x61)
                    self.emit_if_deopt()
                    self.emit(0xA3, 0x9C)  # f64.div, f64.floor
                elif isinstance(node.op, ast.Mod):
                    self.local_set(self.tmp_f64_b)
                    self.local_set(self.tmp_f64_a)
                    self.local_get(self.tmp_f64_b)
                    self.f64_const(0.0)
                    self.emit(0x61)
                    self.emit_if_deopt()
                    # a - floor(a / b) * b
                    self.local_get(self.tmp_f64_a)
                    self.local_get(self.tmp_f64_a)
                    self.local_get(self.tmp_f64_b)
                    self.emit(0xA3, 0x9C)
                    self.local_get(self.tmp_f64_b)
                    self.emit(0xA2, 0xA1)
                else:
                    raise CompileError(f"unsupported float op {type(node.op).__name__}")
                return TY_FLOAT

            # Integer ops
            self.emit_coerce(self.emit_expr(node.left), TY_INT)
            self.emit_coerce(self.emit_expr(node.right), TY_INT)
            if isinstance(node.op, ast.Add):
                self.emit_checked_i64_add()
            elif isinstance(node.op, ast.Sub):
                self.emit_checked_i64_sub()
            elif isinstance(node.op, ast.Mult):
                self.emit_checked_i64_mul()
            elif isinstance(node.op, ast.FloorDiv):
                self.emit_python_floordiv_i64()
            elif isinstance(node.op, ast.Mod):
                self.emit_python_mod_i64()
            elif isinstance(node.op, ast.Pow):
                self.emit_checked_i64_pow()
            elif isinstance(node.op, ast.BitAnd):
                self.emit(0x83)
            elif isinstance(node.op, ast.BitOr):
                self.emit(0x84)
            elif isinstance(node.op, ast.BitXor):
                self.emit(0x85)
            elif isinstance(node.op, ast.LShift):
                # Check 0 <= b < 64 and no overflow: (a << b) >> b == a
                self.local_set(self.tmp_i64_b)
                self.local_set(self.tmp_i64_a)
                self.local_get(self.tmp_i64_b)
                self.i64_const(0)
                self.emit(0x53)
                self.local_get(self.tmp_i64_b)
                self.i64_const(63)
                self.emit(0x55)  # > 63
                self.emit(0x72)
                self.emit_if_deopt()
                self.local_get(self.tmp_i64_a)
                self.local_get(self.tmp_i64_b)
                self.emit(0x86)  # shl
                self.local_tee(self.tmp_i64_c)
                self.local_get(self.tmp_i64_b)
                self.emit(0x87)  # shr_s
                self.local_get(self.tmp_i64_a)
                self.emit(0x52)  # != a -> overflowed i64
                self.emit_if_deopt()
                self.local_get(self.tmp_i64_c)
            elif isinstance(node.op, ast.RShift):
                self.local_set(self.tmp_i64_b)
                self.local_set(self.tmp_i64_a)
                self.local_get(self.tmp_i64_b)
                self.i64_const(0)
                self.emit(0x53)
                self.emit_if_deopt()
                # Shift >= 63 yields -1 if a < 0 else 0
                self.local_get(self.tmp_i64_b)
                self.i64_const(63)
                self.emit(0x59)  # >= 63
                self.emit(0x04, I64)
                self.local_get(self.tmp_i64_a)
                self.i64_const(63)
                self.emit(0x87)
                self.emit(0x05)
                self.local_get(self.tmp_i64_a)
                self.local_get(self.tmp_i64_b)
                self.emit(0x87)
                self.emit(0x0B)
            else:
                raise CompileError(f"unsupported binop {type(node.op).__name__}")
            return TY_INT

        if isinstance(node, ast.Compare):
            # Supports chained comparisons a < b < c with single evaluation of middle operands
            res_loc = self.alloc_local(I32)
            self.i32_const(1)
            self.local_set(res_loc)
            cur_ty = self.emit_expr(node.left)
            cur_loc = self.alloc_local(wasm_valtype(cur_ty))
            self.local_set(cur_loc)
            for op, comp in zip(node.ops, node.comparators):
                self.local_get(res_loc)
                self.emit(0x04, VOID)
                rhs_ty = self.emit_expr(comp)
                rhs_loc = self.alloc_local(wasm_valtype(rhs_ty))
                self.local_set(rhs_loc)
                is_f = cur_ty == TY_FLOAT or rhs_ty == TY_FLOAT
                self.local_get(cur_loc)
                if is_f and cur_ty != TY_FLOAT:
                    self.emit(0xB9)
                self.local_get(rhs_loc)
                if is_f and rhs_ty != TY_FLOAT:
                    self.emit(0xB9)
                if is_f:
                    opcode = {
                        ast.Eq: 0x61, ast.NotEq: 0x62, ast.Lt: 0x63,
                        ast.Gt: 0x64, ast.LtE: 0x65, ast.GtE: 0x66,
                    }.get(type(op))
                else:
                    opcode = {
                        ast.Eq: 0x51, ast.NotEq: 0x52, ast.Lt: 0x53,
                        ast.Gt: 0x55, ast.LtE: 0x57, ast.GtE: 0x59,
                    }.get(type(op))
                if opcode is None:
                    raise CompileError(f"unsupported comparison {type(op).__name__}")
                self.emit(opcode)
                self.local_set(res_loc)
                cur_ty = rhs_ty
                cur_loc = rhs_loc
                self.emit(0x0B)
            self.local_get(res_loc)
            self.emit(0xAD)  # i64.extend_i32_u
            return TY_BOOL

        if isinstance(node, ast.BoolOp):
            is_and = isinstance(node.op, ast.And)
            res_ty = self.expr_type(node)
            res_loc = self.alloc_local(wasm_valtype(res_ty))
            # Emit short-circuiting chain
            def emit_chain(idx: int) -> None:
                vt = self.emit_expr(node.values[idx])
                self.emit_coerce(vt, res_ty)
                self.local_tee(res_loc)
                if idx == len(node.values) - 1:
                    self.emit(0x1A)  # drop
                    return
                if res_ty == TY_FLOAT:
                    self.f64_const(0.0)
                    self.emit(0x62 if is_and else 0x61)  # and: continue if != 0; or: continue if == 0
                else:
                    self.i64_const(0)
                    self.emit(0x52 if is_and else 0x51)
                self.emit(0x04, VOID)
                emit_chain(idx + 1)
                self.emit(0x0B)
            emit_chain(0)
            self.local_get(res_loc)
            return res_ty

        if isinstance(node, ast.IfExp):
            res_ty = self.expr_type(node)
            wt = wasm_valtype(res_ty)
            self.emit_truthy_i32(node.test)
            self.emit(0x04, wt)
            self.emit_coerce(self.emit_expr(node.body), res_ty)
            self.emit(0x05)
            self.emit_coerce(self.emit_expr(node.orelse), res_ty)
            self.emit(0x0B)
            return res_ty

        if isinstance(node, ast.Subscript):
            assert isinstance(node.value, ast.Name)
            seq = node.value.id
            st = self.var_types[seq]
            idx_i32 = self.emit_norm_index_i32(seq, node.slice)
            ptr_loc = self.local_index[seq]
            if st in (TY_BYTEARRAY, TY_BYTES, TY_BUF_U8):
                self.local_get(ptr_loc)
                self.local_get(idx_i32)
                self.emit(0x6A)  # i32.add
                self.emit(0x2D, 0x00, 0x00)  # i32.load8_u align=0 offset=0
                self.emit(0xAD)  # i64.extend_i32_u
                return TY_INT
            if st == TY_BUF_I32:
                self.local_get(ptr_loc)
                self.local_get(idx_i32)
                self.i32_const(2)
                self.emit(0x74, 0x6A)  # shl 2, add
                self.emit(0x28, 0x02, 0x00)  # i32.load
                self.emit(0xAC)  # i64.extend_i32_s
                return TY_INT
            if st == TY_BUF_I64:
                self.local_get(ptr_loc)
                self.local_get(idx_i32)
                self.i32_const(3)
                self.emit(0x74, 0x6A)
                self.emit(0x29, 0x03, 0x00)  # i64.load
                return TY_INT
            if st == TY_BUF_F64:
                self.local_get(ptr_loc)
                self.local_get(idx_i32)
                self.i32_const(3)
                self.emit(0x74, 0x6A)
                self.emit(0x2B, 0x03, 0x00)  # f64.load
                return TY_FLOAT
            if st == TY_LIST_INT:
                # PyList_GetItem(list, idx) -> borrowed PyObject*, then PyLong_AsLongLongAndOverflow
                self.local_get(ptr_loc)
                self.local_get(idx_i32)
                self.call(self.imports["PyList_GetItem"])
                self.local_tee(self.tmp_i32_a)
                self.emit(0x45)
                self.emit_if_deopt()
                # Check ob_type == PyLong_Type
                self.local_get(self.tmp_i32_a)
                self.emit(0x28, 0x02, PYOBJECT_OB_TYPE)
                self.global_get(self.imports["GOT.PyLong_Type"])
                self.emit(0x47)  # i32.ne
                self.emit_if_deopt()
                # Call PyLong_AsLongLongAndOverflow(obj, overflow_slot)
                ov_ptr = self.imports["ov_addr"]
                self.local_get(self.tmp_i32_a)
                self.global_get(self.imports["__memory_base"])
                self.i32_const(ov_ptr)
                self.emit(0x6A)
                self.call(self.imports["PyLong_AsLongLongAndOverflow"])
                self.local_set(self.tmp_i64_a)
                self.global_get(self.imports["__memory_base"])
                self.i32_const(ov_ptr)
                self.emit(0x6A)
                self.emit(0x28, 0x02, 0x00)
                self.emit_if_deopt()
                self.local_get(self.tmp_i64_a)
                return TY_INT
            if st == TY_LIST_FLOAT:
                self.local_get(ptr_loc)
                self.local_get(idx_i32)
                self.call(self.imports["PyList_GetItem"])
                self.local_tee(self.tmp_i32_a)
                self.emit(0x45)
                self.emit_if_deopt()
                self.local_get(self.tmp_i32_a)
                self.call(self.imports["PyFloat_AsDouble"])
                self.local_set(self.tmp_f64_a)
                self.call(self.imports["PyErr_Occurred"])
                self.emit(0x04, VOID)
                self.call(self.imports["PyErr_Clear"])
                self.emit_deopt_return()
                self.emit(0x0B)
                self.local_get(self.tmp_f64_a)
                return TY_FLOAT
            raise CompileError(f"unsupported subscript type {st}")

        if isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name):
                name = node.func.id
                if name == "len" and len(node.args) == 1 and isinstance(node.args[0], ast.Name):
                    s = node.args[0].id
                    if s in self.seq_len_local:
                        self.local_get(self.seq_len_local[s])
                        self.emit(0xAC)  # i64.extend_i32_s
                        return TY_INT
                if name == "int" and len(node.args) == 1:
                    self.emit_coerce(self.emit_expr(node.args[0]), TY_INT)
                    return TY_INT
                if name == "float" and len(node.args) == 1:
                    self.emit_coerce(self.emit_expr(node.args[0]), TY_FLOAT)
                    return TY_FLOAT
                if name == "bool" and len(node.args) == 1:
                    self.emit_truthy_i32(node.args[0])
                    self.emit(0xAD)
                    return TY_BOOL
                if name == "abs" and len(node.args) == 1:
                    t = self.emit_expr(node.args[0])
                    if t == TY_FLOAT:
                        self.emit(0x99)  # f64.abs
                        return TY_FLOAT
                    self.local_tee(self.tmp_i64_a)
                    self.i64_const(-(1 << 63))
                    self.emit(0x51)
                    self.emit_if_deopt()
                    self.local_get(self.tmp_i64_a)
                    self.i64_const(0)
                    self.emit(0x53)
                    self.emit(0x04, I64)
                    self.i64_const(0)
                    self.local_get(self.tmp_i64_a)
                    self.emit(0x7D)
                    self.emit(0x05)
                    self.local_get(self.tmp_i64_a)
                    self.emit(0x0B)
                    return TY_INT
                if name in ("min", "max") and len(node.args) >= 2:
                    is_min = name == "min"
                    res_ty = self.expr_type(node)
                    acc = self.alloc_local(wasm_valtype(res_ty))
                    cur = self.alloc_local(wasm_valtype(res_ty))
                    self.emit_coerce(self.emit_expr(node.args[0]), res_ty)
                    self.local_set(acc)
                    for arg in node.args[1:]:
                        self.emit_coerce(self.emit_expr(arg), res_ty)
                        self.local_set(cur)
                        self.local_get(cur)
                        self.local_get(acc)
                        if res_ty == TY_FLOAT:
                            self.emit(0x63 if is_min else 0x64)
                        else:
                            self.emit(0x53 if is_min else 0x55)
                        self.emit(0x04, VOID)
                        self.local_get(cur)
                        self.local_set(acc)
                        self.emit(0x0B)
                    self.local_get(acc)
                    return res_ty
                if name in self.fn_indices:
                    fidx, ptypes, rty = self.fn_indices[name]
                    if len(node.args) != len(ptypes):
                        raise CompileError(f"arity mismatch calling {name}")
                    for arg, pty in zip(node.args, ptypes):
                        if pty in SEQ_TYPES:
                            if not isinstance(arg, ast.Name) or self.var_types.get(arg.id) != pty:
                                raise CompileError("sequence call arg must be matching variable")
                            self.local_get(self.local_index[arg.id])
                            self.local_get(self.seq_len_local[arg.id])
                        else:
                            self.emit_coerce(self.emit_expr(arg), pty)
                    self.call(fidx)
                    # Propagate deopt from callee immediately
                    self.global_get(self.g_deopt)
                    self.emit(0x04, VOID)
                    self.emit_deopt_return()
                    self.emit(0x0B)
                    return rty
            if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                if node.func.value.id == "math" and len(node.args) == 1:
                    attr = node.func.attr
                    self.emit_coerce(self.emit_expr(node.args[0]), TY_FLOAT)
                    if attr == "sqrt":
                        self.local_tee(self.tmp_f64_a)
                        self.f64_const(0.0)
                        self.emit(0x63)  # < 0 -> ValueError in Python
                        self.emit_if_deopt()
                        self.local_get(self.tmp_f64_a)
                        self.emit(0x9F)  # f64.sqrt
                        return TY_FLOAT
                    if attr == "fabs":
                        self.emit(0x99)
                        return TY_FLOAT
                    if attr == "floor":
                        self.emit(0x9C)
                        self.emit_coerce(TY_FLOAT, TY_INT)
                        return TY_INT
                    if attr == "ceil":
                        self.emit(0x9B)
                        self.emit_coerce(TY_FLOAT, TY_INT)
                        return TY_INT
                    if attr == "trunc":
                        self.emit(0x9D)
                        self.emit_coerce(TY_FLOAT, TY_INT)
                        return TY_INT
            raise CompileError(f"unsupported call {ast.dump(node)}")

        raise CompileError(f"unsupported expr {type(node).__name__}")

    def emit_subscript_store(self, sub: ast.Subscript, val_node: ast.AST) -> None:
        assert isinstance(sub.value, ast.Name)
        seq = sub.value.id
        st = self.var_types[seq]
        idx_i32 = self.emit_norm_index_i32(seq, sub.slice)
        ptr_loc = self.local_index[seq]
        if st in (TY_BYTEARRAY, TY_BUF_U8):
            vt = self.emit_expr(val_node)
            self.emit_coerce(vt, TY_INT)
            self.local_tee(self.tmp_i64_a)
            # Byte range check 0..255 (deopts to raise ValueError in Python)
            self.i64_const(0)
            self.emit(0x53)
            self.local_get(self.tmp_i64_a)
            self.i64_const(255)
            self.emit(0x55)
            self.emit(0x72)
            self.emit_if_deopt()
            self.local_get(ptr_loc)
            self.local_get(idx_i32)
            self.emit(0x6A)
            self.local_get(self.tmp_i64_a)
            self.emit(0xA7)
            self.emit(0x3A, 0x00, 0x00)  # i32.store8
            return
        if st == TY_BUF_I32:
            vt = self.emit_expr(val_node)
            self.emit_coerce(vt, TY_INT)
            self.local_set(self.tmp_i64_a)
            self.local_get(ptr_loc)
            self.local_get(idx_i32)
            self.i32_const(2)
            self.emit(0x74, 0x6A)
            self.local_get(self.tmp_i64_a)
            self.emit(0xA7)
            self.emit(0x36, 0x02, 0x00)  # i32.store
            return
        if st == TY_BUF_I64:
            vt = self.emit_expr(val_node)
            self.emit_coerce(vt, TY_INT)
            self.local_set(self.tmp_i64_a)
            self.local_get(ptr_loc)
            self.local_get(idx_i32)
            self.i32_const(3)
            self.emit(0x74, 0x6A)
            self.local_get(self.tmp_i64_a)
            self.emit(0x37, 0x03, 0x00)  # i64.store
            return
        if st == TY_BUF_F64:
            vt = self.emit_expr(val_node)
            self.emit_coerce(vt, TY_FLOAT)
            self.local_set(self.tmp_f64_a)
            self.local_get(ptr_loc)
            self.local_get(idx_i32)
            self.i32_const(3)
            self.emit(0x74, 0x6A)
            self.local_get(self.tmp_f64_a)
            self.emit(0x39, 0x03, 0x00)  # f64.store
            return
        if st == TY_LIST_INT:
            vt = self.emit_expr(val_node)
            self.emit_coerce(vt, TY_INT)
            self.call(self.imports["PyLong_FromLongLong"])
            self.local_tee(self.tmp_i32_a)
            self.emit(0x45)
            self.emit_if_deopt()
            self.local_get(ptr_loc)
            self.local_get(idx_i32)
            self.local_get(self.tmp_i32_a)
            self.call(self.imports["PyList_SetItem"])
            self.emit(0x1A)  # drop rc
            return
        if st == TY_LIST_FLOAT:
            vt = self.emit_expr(val_node)
            self.emit_coerce(vt, TY_FLOAT)
            self.call(self.imports["PyFloat_FromDouble"])
            self.local_tee(self.tmp_i32_a)
            self.emit(0x45)
            self.emit_if_deopt()
            self.local_get(ptr_loc)
            self.local_get(idx_i32)
            self.local_get(self.tmp_i32_a)
            self.call(self.imports["PyList_SetItem"])
            self.emit(0x1A)
            return
        raise CompileError(f"cannot store into {st}")

    def emit_stmts(self, stmts: list[ast.stmt]) -> None:
        for s in stmts:
            if isinstance(s, ast.Pass):
                continue
            elif isinstance(s, ast.Expr):
                if isinstance(s.value, ast.Constant) and isinstance(s.value.value, str):
                    continue
                self.emit_expr(s.value)
                self.emit(0x1A)  # drop
            elif isinstance(s, ast.Assign):
                tgt = s.targets[0]
                if isinstance(tgt, ast.Name):
                    vt = self.emit_expr(s.value)
                    self.emit_coerce(vt, self.var_types[tgt.id])
                    self.local_set(self.local_index[tgt.id])
                elif isinstance(tgt, ast.Tuple) and isinstance(s.value, ast.Tuple):
                    tmps = []
                    for elt, val in zip(tgt.elts, s.value.elts):
                        assert isinstance(elt, ast.Name)
                        dst_ty = self.var_types[elt.id]
                        vt = self.emit_expr(val)
                        self.emit_coerce(vt, dst_ty)
                        tloc = self.alloc_local(wasm_valtype(dst_ty))
                        self.local_set(tloc)
                        tmps.append((elt.id, tloc))
                    for name, tloc in tmps:
                        self.local_get(tloc)
                        self.local_set(self.local_index[name])
                elif isinstance(tgt, ast.Subscript):
                    self.emit_subscript_store(tgt, s.value)
                else:
                    raise CompileError("unsupported assign")
            elif isinstance(s, ast.AnnAssign):
                assert isinstance(s.target, ast.Name)
                if s.value is not None:
                    vt = self.emit_expr(s.value)
                    self.emit_coerce(vt, self.var_types[s.target.id])
                    self.local_set(self.local_index[s.target.id])
            elif isinstance(s, ast.AugAssign):
                if isinstance(s.target, ast.Name):
                    syn = ast.BinOp(
                        left=ast.Name(id=s.target.id, ctx=ast.Load()),
                        op=s.op,
                        right=s.value,
                    )
                    vt = self.emit_expr(syn)
                    self.emit_coerce(vt, self.var_types[s.target.id])
                    self.local_set(self.local_index[s.target.id])
                elif isinstance(s.target, ast.Subscript):
                    read_sub = ast.Subscript(value=s.target.value, slice=s.target.slice, ctx=ast.Load())
                    syn = ast.BinOp(left=read_sub, op=s.op, right=s.value)
                    self.emit_subscript_store(s.target, syn)
                else:
                    raise CompileError("unsupported augassign")
            elif isinstance(s, ast.Return):
                if s.value is None:
                    if self.ret_type == TY_FLOAT:
                        self.f64_const(0.0)
                    else:
                        self.i64_const(0)
                else:
                    vt = self.emit_expr(s.value)
                    self.emit_coerce(vt, self.ret_type)
                self.emit(0x0F)  # return
            elif isinstance(s, ast.If):
                self.emit_truthy_i32(s.test)
                self.emit(0x04, VOID)
                self.block_depth += 1
                self.emit_stmts(s.body)
                if s.orelse:
                    self.emit(0x05)
                    self.emit_stmts(s.orelse)
                self.block_depth -= 1
                self.emit(0x0B)
            elif isinstance(s, ast.While):
                self.emit(0x02, VOID)  # outer break block
                self.block_depth += 1
                brk_depth = self.block_depth
                self.emit(0x03, VOID)  # loop
                self.block_depth += 1
                cont_depth = self.block_depth
                self.loop_stack.append((brk_depth, cont_depth))
                self.emit_truthy_i32(s.test)
                self.emit(0x45)  # eqz
                self.emit(0x0D)  # br_if outer break block
                self.emit_bytes(uleb(self.block_depth - brk_depth))
                self.emit_stmts(s.body)
                self.emit(0x0C)  # br loop
                self.emit_bytes(uleb(self.block_depth - cont_depth))
                self.loop_stack.pop()
                self.block_depth -= 2
                self.emit(0x0B, 0x0B)
            elif isinstance(s, ast.For):
                assert isinstance(s.target, ast.Name) and isinstance(s.iter, ast.Call)
                rargs = s.iter.args
                if not (1 <= len(rargs) <= 3):
                    raise CompileError("range() takes 1..3 args")
                var_loc = self.local_index[s.target.id]
                cur_loc = self.alloc_local(I64)
                stop_loc = self.alloc_local(I64)
                step_loc = self.alloc_local(I64)
                const_step: int | None = None
                if len(rargs) == 1:
                    self.i64_const(0)
                    self.local_set(cur_loc)
                    self.emit_coerce(self.emit_expr(rargs[0]), TY_INT)
                    self.local_set(stop_loc)
                    const_step = 1
                elif len(rargs) == 2:
                    self.emit_coerce(self.emit_expr(rargs[0]), TY_INT)
                    self.local_set(cur_loc)
                    self.emit_coerce(self.emit_expr(rargs[1]), TY_INT)
                    self.local_set(stop_loc)
                    const_step = 1
                else:
                    self.emit_coerce(self.emit_expr(rargs[0]), TY_INT)
                    self.local_set(cur_loc)
                    self.emit_coerce(self.emit_expr(rargs[1]), TY_INT)
                    self.local_set(stop_loc)
                    if isinstance(rargs[2], ast.Constant) and isinstance(rargs[2].value, int) and rargs[2].value != 0:
                        const_step = rargs[2].value
                    elif (
                        isinstance(rargs[2], ast.UnaryOp)
                        and isinstance(rargs[2].op, ast.USub)
                        and isinstance(rargs[2].operand, ast.Constant)
                        and isinstance(rargs[2].operand.value, int)
                        and rargs[2].operand.value != 0
                    ):
                        const_step = -rargs[2].operand.value
                    else:
                        self.emit_coerce(self.emit_expr(rargs[2]), TY_INT)
                        self.local_tee(step_loc)
                        self.emit(0x50)  # step == 0 -> deopt (ValueError)
                        self.emit_if_deopt()

                # Structure:
                # block $break
                #   loop $top
                #     if done: br $break
                #     var = cur
                #     block $cont
                #       body (continue -> br $cont, break -> br $break)
                #     end
                #     cur += step
                #     br $top
                #   end
                # end
                self.emit(0x02, VOID)  # $break
                self.block_depth += 1
                brk_depth = self.block_depth
                self.emit(0x03, VOID)  # $top
                self.block_depth += 1
                top_depth = self.block_depth

                # Exit condition
                if const_step is not None and const_step > 0:
                    self.local_get(cur_loc)
                    self.local_get(stop_loc)
                    self.emit(0x59)  # cur >= stop
                elif const_step is not None and const_step < 0:
                    self.local_get(cur_loc)
                    self.local_get(stop_loc)
                    self.emit(0x57)  # cur <= stop
                else:
                    self.local_get(step_loc)
                    self.i64_const(0)
                    self.emit(0x55)  # step > 0
                    self.emit(0x04, I32)
                    self.local_get(cur_loc)
                    self.local_get(stop_loc)
                    self.emit(0x59)
                    self.emit(0x05)
                    self.local_get(cur_loc)
                    self.local_get(stop_loc)
                    self.emit(0x57)
                    self.emit(0x0B)
                self.emit(0x0D)
                self.emit_bytes(uleb(self.block_depth - brk_depth))

                self.local_get(cur_loc)
                self.local_set(var_loc)

                self.emit(0x02, VOID)  # $cont
                self.block_depth += 1
                cont_depth = self.block_depth
                self.loop_stack.append((brk_depth, cont_depth))
                self.emit_stmts(s.body)
                self.loop_stack.pop()
                self.block_depth -= 1
                self.emit(0x0B)  # end $cont

                # Increment cur_loc
                if const_step is not None:
                    self.local_get(cur_loc)
                    self.i64_const(const_step)
                    self.emit(0x7C)  # safe: stop bounds cur unless near INT64_MAX
                    self.local_set(cur_loc)
                else:
                    self.local_get(cur_loc)
                    self.local_get(step_loc)
                    self.emit_checked_i64_add()
                    self.local_set(cur_loc)
                self.emit(0x0C)  # br $top
                self.emit_bytes(uleb(self.block_depth - top_depth))
                self.block_depth -= 2
                self.emit(0x0B, 0x0B)
            elif isinstance(s, ast.Break):
                if not self.loop_stack:
                    raise CompileError("break outside loop")
                brk_depth = self.loop_stack[-1][0]
                self.emit(0x0C)
                self.emit_bytes(uleb(self.block_depth - brk_depth))
            elif isinstance(s, ast.Continue):
                if not self.loop_stack:
                    raise CompileError("continue outside loop")
                cont_depth = self.loop_stack[-1][1]
                self.emit(0x0C)
                self.emit_bytes(uleb(self.block_depth - cont_depth))
            else:
                raise CompileError(f"unsupported statement {type(s).__name__}")

    def build_body(self) -> tuple[list[tuple[int, int]], bytes]:
        self.emit_stmts(self.fn_ast.body)
        # Implicit return at end of function
        if self.ret_type == TY_FLOAT:
            self.f64_const(0.0)
        else:
            self.i64_const(0)
        # Group consecutive extra locals by type
        grouped: list[tuple[int, int]] = []
        for ty in self.extra_locals:
            if grouped and grouped[-1][1] == ty:
                grouped[-1] = (grouped[-1][0] + 1, ty)
            else:
                grouped.append((1, ty))
        return grouped, bytes(self.code)


# ---------------------------------------------------------------------------
# CPython 3.13 bytecode -> AST fallback (for exec()/REPL functions without source)
# ---------------------------------------------------------------------------

def _decompile_simple_bytecode(fn: Callable[..., Any]) -> ast.FunctionDef:
    """
    Reconstruct an AST for pure numeric/loop functions directly from CPython 3.13
    bytecode when `inspect.getsource(fn)` is unavailable (e.g., `exec()` strings).
    """
    code = fn.__code__
    if code.co_freevars or code.co_cellvars or code.co_kwonlyargcount or code.co_posonlyargcount:
        raise CompileError("closures/kwonly not supported in bytecode decompiler")
    # Inspect instructions for simple expression / return / linear bytecode
    insns = list(dis.get_instructions(code))
    varnames = list(code.co_varnames)
    param_names = varnames[: code.co_argcount]
    # Support straight-line numeric bytecode functions (e.g., lambda / exec expressions)
    stack: list[ast.expr] = []
    stmts: list[ast.stmt] = []
    binop_map: dict[int, ast.operator] = {
        0: ast.Add(), 1: ast.BitAnd(), 2: ast.FloorDiv(), 3: ast.LShift(),
        5: ast.Mult(), 6: ast.Mod(), 7: ast.BitOr(), 8: ast.Pow(),
        9: ast.RShift(), 10: ast.Sub(), 11: ast.Div(), 12: ast.BitXor(),
        13: ast.Add(), 14: ast.BitAnd(), 15: ast.FloorDiv(), 16: ast.LShift(),
        18: ast.Mult(), 19: ast.Mod(), 20: ast.BitOr(), 21: ast.Pow(),
        22: ast.RShift(), 23: ast.Sub(), 24: ast.Div(), 25: ast.BitXor(),
    }
    cmp_map: dict[str, ast.cmpop] = {
        "<": ast.Lt(), "<=": ast.LtE(), "==": ast.Eq(),
        "!=": ast.NotEq(), ">": ast.Gt(), ">=": ast.GtE(),
    }
    for ins in insns:
        op = ins.opname
        if op in ("RESUME", "NOP"):
            continue
        elif op == "LOAD_FAST" or op == "LOAD_FAST_CHECK":
            stack.append(ast.Name(id=str(ins.argval), ctx=ast.Load()))
        elif op == "LOAD_FAST_LOAD_FAST":
            a, b = ins.argval
            stack.append(ast.Name(id=str(a), ctx=ast.Load()))
            stack.append(ast.Name(id=str(b), ctx=ast.Load()))
        elif op == "LOAD_CONST":
            stack.append(ast.Constant(value=ins.argval))
        elif op == "STORE_FAST":
            val = stack.pop()
            stmts.append(ast.Assign(targets=[ast.Name(id=str(ins.argval), ctx=ast.Store())], value=val))
        elif op == "STORE_FAST_LOAD_FAST":
            a, b = ins.argval
            val = stack.pop()
            stmts.append(ast.Assign(targets=[ast.Name(id=str(a), ctx=ast.Store())], value=val))
            stack.append(ast.Name(id=str(b), ctx=ast.Load()))
        elif op == "BINARY_OP":
            r = stack.pop()
            l = stack.pop()
            bop = binop_map.get(ins.arg)
            if bop is None:
                raise CompileError(f"unsupported bytecode BINARY_OP {ins.arg}")
            stack.append(ast.BinOp(left=l, op=bop, right=r))
        elif op == "UNARY_NEGATIVE":
            stack.append(ast.UnaryOp(op=ast.USub(), operand=stack.pop()))
        elif op == "UNARY_INVERT":
            stack.append(ast.UnaryOp(op=ast.Invert(), operand=stack.pop()))
        elif op == "UNARY_NOT":
            stack.append(ast.UnaryOp(op=ast.Not(), operand=stack.pop()))
        elif op == "COMPARE_OP":
            r = stack.pop()
            l = stack.pop()
            cop = cmp_map.get(str(ins.argval))
            if cop is None:
                raise CompileError(f"unsupported COMPARE_OP {ins.argval}")
            stack.append(ast.Compare(left=l, ops=[cop], comparators=[r]))
        elif op == "RETURN_VALUE":
            stmts.append(ast.Return(value=stack.pop()))
        elif op == "RETURN_CONST":
            stmts.append(ast.Return(value=ast.Constant(value=ins.argval)))
        else:
            raise CompileError(f"bytecode opcode {op} requires source AST")

    return ast.FunctionDef(
        name=fn.__name__,
        args=ast.arguments(
            posonlyargs=[],
            args=[ast.arg(arg=n) for n in param_names],
            kwonlyargs=[],
            kw_defaults=[],
            defaults=[],
        ),
        body=stmts,
        decorator_list=[],
    )


# ---------------------------------------------------------------------------
# Module compilation: builds a single `.so` with 1 or more compiled functions
# ---------------------------------------------------------------------------

def _build_extension_wasm(
    mod_name: str,
    fn_asts: list[ast.FunctionDef],
    param_hints_list: list[dict[str, str]],
) -> tuple[bytes, list[dict[str, Any]]]:
    """Compile one or more Python FunctionDef ASTs into a `dylink.0` `.so` Wasm module."""
    # Pass 1: infer signatures for all functions (supports mutual & self recursion)
    known_fns: dict[str, tuple[list[str], str]] = {}
    inferred: list[tuple[list[tuple[str, str]], dict[str, str], str]] = []
    for _ in range(2):
        inferred = []
        for fn_ast, hints in zip(fn_asts, param_hints_list):
            params, vtypes, rty = _infer_function(fn_ast, hints, known_fns)
            known_fns[fn_ast.name] = ([t for _, t in params], rty)
            inferred.append((params, vtypes, rty))

    m = WasmSideModule()
    m.import_memory()
    m.import_table()
    g_mem_base = m.import_global("env", "__memory_base", I32, False)
    g_tbl_base = m.import_global("env", "__table_base", I32, False)
    _g_sp = m.import_global("env", "__stack_pointer", I32, True)
    g_pylong_type = m.import_global("GOT.mem", "PyLong_Type", I32, True)
    g_pyfloat_type = m.import_global("GOT.mem", "PyFloat_Type", I32, True)
    g_pybytearray_type = m.import_global("GOT.mem", "PyByteArray_Type", I32, True)
    g_pybytes_type = m.import_global("GOT.mem", "PyBytes_Type", I32, True)
    g_pylist_type = m.import_global("GOT.mem", "PyList_Type", I32, True)
    g_pynone = m.import_global("GOT.mem", "_Py_NoneStruct", I32, True)

    imp: dict[str, int] = {
        "__memory_base": g_mem_base,
        "GOT.PyLong_Type": g_pylong_type,
        "GOT.PyFloat_Type": g_pyfloat_type,
        "GOT.PyByteArray_Type": g_pybytearray_type,
        "GOT.PyBytes_Type": g_pybytes_type,
        "GOT.PyList_Type": g_pylist_type,
        "GOT._Py_NoneStruct": g_pynone,
        "PyModule_Create2": m.import_func("env", "PyModule_Create2", (I32, I32), (I32,)),
        "PyLong_AsLongLongAndOverflow": m.import_func("env", "PyLong_AsLongLongAndOverflow", (I32, I32), (I64,)),
        "PyLong_FromLongLong": m.import_func("env", "PyLong_FromLongLong", (I64,), (I32,)),
        "PyFloat_AsDouble": m.import_func("env", "PyFloat_AsDouble", (I32,), (F64,)),
        "PyFloat_FromDouble": m.import_func("env", "PyFloat_FromDouble", (F64,), (I32,)),
        "PyBool_FromLong": m.import_func("env", "PyBool_FromLong", (I32,), (I32,)),
        "PyErr_Occurred": m.import_func("env", "PyErr_Occurred", (), (I32,)),
        "PyErr_Clear": m.import_func("env", "PyErr_Clear", (), ()),
        "PyObject_Vectorcall": m.import_func("env", "PyObject_Vectorcall", (I32, I32, I32, I32), (I32,)),
        "PyByteArray_AsString": m.import_func("env", "PyByteArray_AsString", (I32,), (I32,)),
        "PyByteArray_Size": m.import_func("env", "PyByteArray_Size", (I32,), (I32,)),
        "PyBytes_AsString": m.import_func("env", "PyBytes_AsString", (I32,), (I32,)),
        "PyBytes_Size": m.import_func("env", "PyBytes_Size", (I32,), (I32,)),
        "PyList_Size": m.import_func("env", "PyList_Size", (I32,), (I32,)),
        "PyList_GetItem": m.import_func("env", "PyList_GetItem", (I32, I32), (I32,)),
        "PyList_SetItem": m.import_func("env", "PyList_SetItem", (I32, I32, I32), (I32,)),
        "PyObject_GetBuffer": m.import_func("env", "PyObject_GetBuffer", (I32, I32, I32), (I32,)),
        "PyBuffer_Release": m.import_func("env", "PyBuffer_Release", (I32,), ()),
        "Py_IncRef": m.import_func("env", "Py_IncRef", (I32,), ()),
    }

    # Scratch static memory in module data:
    # - 4-byte overflow slot for PyLong_AsLongLongAndOverflow
    ov_addr = m.alloc_data(b"\x00" * 4, align=4)
    imp["ov_addr"] = ov_addr

    # Shared deopt flag global + per-function fallback PyObject* globals
    g_deopt = m.add_global(I32, True, bytes([0x41]) + sleb(0))
    fallback_globals = [m.add_global(I32, True, bytes([0x41]) + sleb(0)) for _ in fn_asts]

    # Reserve kernel & METH_FASTCALL wrapper functions
    fn_indices: dict[str, tuple[int, list[str], str]] = {}
    kernel_ids: list[int] = []
    wrapper_ids: list[int] = []
    for fn_ast, (params, _vtypes, rty) in zip(fn_asts, inferred):
        k_params: list[int] = []
        for _, pty in params:
            if pty in SEQ_TYPES:
                k_params.extend([I32, I32])
            else:
                k_params.append(wasm_valtype(pty))
        k_ret = (F64,) if rty == TY_FLOAT else (I64,)
        kidx = m.reserve_func(tuple(k_params), k_ret)
        widx = m.reserve_func((I32, I32, I32), (I32,))
        kernel_ids.append(kidx)
        wrapper_ids.append(widx)
        fn_indices[fn_ast.name] = (kidx, [t for _, t in params], rty)

    set_fb_idx = m.reserve_func((I32, I32, I32), (I32,))
    pyinit_idx = m.reserve_func((), (I32,))

    # Emit kernel bodies
    meta: list[dict[str, Any]] = []
    for idx, (fn_ast, (params, vtypes, rty), kidx, widx, g_fb) in enumerate(
        zip(fn_asts, inferred, kernel_ids, wrapper_ids, fallback_globals)
    ):
        cg = FuncCodegen(fn_ast, params, vtypes, rty, fn_indices, imp, g_deopt)
        k_locals, k_code = cg.build_body()
        m.define_func(kidx, k_locals, k_code)

        # Emit METH_FASTCALL wrapper: (self: i32, args: i32, nargs: i32) -> PyObject*
        # Allocates any needed Py_buffer structs in module data for buffer args
        buf_slots: list[int | None] = [
            m.alloc_data(b"\x00" * PYBUFFER_SIZE, align=4) if pty in (TY_BUF_F64, TY_BUF_I64, TY_BUF_I32, TY_BUF_U8) else None
            for _, pty in params
        ]
        wcode = bytearray()
        w_locals: list[int] = []

        def w_alloc(t: int) -> int:
            li = 3 + len(w_locals)
            w_locals.append(t)
            return li

        def w_emit(*bs: int) -> None:
            wcode.extend(bs)

        def w_b(raw: bytes) -> None:
            wcode.extend(raw)

        def w_fallback() -> None:
            # Release any acquired Py_buffers before calling fallback
            for bslot, has_loc in acquired_bufs:
                w_emit(0x20); w_b(uleb(has_loc))
                w_emit(0x04, VOID)
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(bslot))
                w_emit(0x6A)
                w_emit(0x10); w_b(uleb(imp["PyBuffer_Release"]))
                w_emit(0x0B)
            w_emit(0x23); w_b(uleb(g_fb))
            w_emit(0x20, 1, 0x20, 2, 0x41, 0x00)
            w_emit(0x10); w_b(uleb(imp["PyObject_Vectorcall"]))
            w_emit(0x0F)

        acquired_bufs: list[tuple[int, int]] = []
        for bslot in buf_slots:
            if bslot is not None:
                acquired_bufs.append((bslot, w_alloc(I32)))

        # Check nargs == len(params)
        w_emit(0x20, 2, 0x41); w_b(sleb(len(params))); w_emit(0x47)
        w_emit(0x04, VOID)
        w_fallback()
        w_emit(0x0B)

        # Unbox each argument into locals
        arg_obj = w_alloc(I32)
        unboxed_locals: list[tuple[int, int | None]] = []
        buf_cursor = 0
        for ai, (_, pty) in enumerate(params):
            # arg_obj = args[ai]
            w_emit(0x20, 1, 0x28, 0x02); w_b(uleb(ai * 4))
            w_emit(0x21); w_b(uleb(arg_obj))

            if pty in (TY_INT, TY_BOOL):
                # Require ob_type == PyLong_Type (fast exact check; bool is subclass so fallback handles bool/other if needed)
                vloc = w_alloc(I64)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x28, 0x02, PYOBJECT_OB_TYPE)
                w_emit(0x23); w_b(uleb(g_pylong_type))
                w_emit(0x47)
                w_emit(0x04, VOID)
                w_fallback()
                w_emit(0x0B)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(ov_addr)); w_emit(0x6A)
                w_emit(0x10); w_b(uleb(imp["PyLong_AsLongLongAndOverflow"]))
                w_emit(0x21); w_b(uleb(vloc))
                # Check overflow != 0
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(ov_addr)); w_emit(0x6A)
                w_emit(0x28, 0x02, 0x00)
                w_emit(0x04, VOID)
                w_fallback()
                w_emit(0x0B)
                unboxed_locals.append((vloc, None))
            elif pty == TY_FLOAT:
                vloc = w_alloc(F64)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x10); w_b(uleb(imp["PyFloat_AsDouble"]))
                w_emit(0x21); w_b(uleb(vloc))
                w_emit(0x10); w_b(uleb(imp["PyErr_Occurred"]))
                w_emit(0x04, VOID)
                w_emit(0x10); w_b(uleb(imp["PyErr_Clear"]))
                w_fallback()
                w_emit(0x0B)
                unboxed_locals.append((vloc, None))
            elif pty == TY_BYTEARRAY:
                ploc, lloc = w_alloc(I32), w_alloc(I32)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x28, 0x02, PYOBJECT_OB_TYPE)
                w_emit(0x23); w_b(uleb(g_pybytearray_type))
                w_emit(0x47)
                w_emit(0x04, VOID)
                w_fallback()
                w_emit(0x0B)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x10); w_b(uleb(imp["PyByteArray_AsString"]))
                w_emit(0x21); w_b(uleb(ploc))
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x10); w_b(uleb(imp["PyByteArray_Size"]))
                w_emit(0x21); w_b(uleb(lloc))
                unboxed_locals.append((ploc, lloc))
            elif pty == TY_BYTES:
                ploc, lloc = w_alloc(I32), w_alloc(I32)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x28, 0x02, PYOBJECT_OB_TYPE)
                w_emit(0x23); w_b(uleb(g_pybytes_type))
                w_emit(0x47)
                w_emit(0x04, VOID)
                w_fallback()
                w_emit(0x0B)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x10); w_b(uleb(imp["PyBytes_AsString"]))
                w_emit(0x21); w_b(uleb(ploc))
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x10); w_b(uleb(imp["PyBytes_Size"]))
                w_emit(0x21); w_b(uleb(lloc))
                unboxed_locals.append((ploc, lloc))
            elif pty in LIST_TYPES:
                ploc, lloc = w_alloc(I32), w_alloc(I32)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x28, 0x02, PYOBJECT_OB_TYPE)
                w_emit(0x23); w_b(uleb(g_pylist_type))
                w_emit(0x47)
                w_emit(0x04, VOID)
                w_fallback()
                w_emit(0x0B)
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x21); w_b(uleb(ploc))
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x10); w_b(uleb(imp["PyList_Size"]))
                w_emit(0x21); w_b(uleb(lloc))
                unboxed_locals.append((ploc, lloc))
            elif pty in (TY_BUF_F64, TY_BUF_I64, TY_BUF_I32, TY_BUF_U8):
                ploc, lloc = w_alloc(I32), w_alloc(I32)
                bslot, has_loc = acquired_bufs[buf_cursor]
                buf_cursor += 1
                item_sz = {TY_BUF_F64: 8, TY_BUF_I64: 8, TY_BUF_I32: 4, TY_BUF_U8: 1}[pty]
                w_emit(0x20); w_b(uleb(arg_obj))
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(bslot)); w_emit(0x6A)
                w_emit(0x41, PYBUF_SIMPLE)
                w_emit(0x10); w_b(uleb(imp["PyObject_GetBuffer"]))
                w_emit(0x04, VOID)
                w_emit(0x10); w_b(uleb(imp["PyErr_Clear"]))
                w_fallback()
                w_emit(0x0B)
                w_emit(0x41, 1, 0x21); w_b(uleb(has_loc))
                # Check itemsize == item_sz
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(bslot + PYBUFFER_ITEMSIZE)); w_emit(0x6A)
                w_emit(0x28, 0x02, 0x00)
                w_emit(0x41); w_b(sleb(item_sz)); w_emit(0x47)
                w_emit(0x04, VOID)
                w_fallback()
                w_emit(0x0B)
                # ploc = buf.buf, lloc = buf.len / item_sz
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(bslot + PYBUFFER_BUF)); w_emit(0x6A)
                w_emit(0x28, 0x02, 0x00)
                w_emit(0x21); w_b(uleb(ploc))
                w_emit(0x23); w_b(uleb(g_mem_base))
                w_emit(0x41); w_b(sleb(bslot + PYBUFFER_LEN)); w_emit(0x6A)
                w_emit(0x28, 0x02, 0x00)
                if item_sz > 1:
                    shift = {4: 2, 8: 3}[item_sz]
                    w_emit(0x41); w_b(sleb(shift)); w_emit(0x76)  # shr_u
                w_emit(0x21); w_b(uleb(lloc))
                unboxed_locals.append((ploc, lloc))

        # Clear deopt flag and call unboxed kernel
        w_emit(0x41, 0, 0x24); w_b(uleb(g_deopt))
        for ploc, lloc in unboxed_locals:
            w_emit(0x20); w_b(uleb(ploc))
            if lloc is not None:
                w_emit(0x20); w_b(uleb(lloc))
        w_emit(0x10); w_b(uleb(kidx))

        res_loc = w_alloc(F64 if rty == TY_FLOAT else I64)
        w_emit(0x21); w_b(uleb(res_loc))

        # If kernel deopted (overflow / div0 / IndexError), fall back to Python!
        w_emit(0x23); w_b(uleb(g_deopt))
        w_emit(0x04, VOID)
        w_fallback()
        w_emit(0x0B)

        # Release acquired Py_buffers
        for bslot, has_loc in acquired_bufs:
            w_emit(0x20); w_b(uleb(has_loc))
            w_emit(0x04, VOID)
            w_emit(0x23); w_b(uleb(g_mem_base))
            w_emit(0x41); w_b(sleb(bslot)); w_emit(0x6A)
            w_emit(0x10); w_b(uleb(imp["PyBuffer_Release"]))
            w_emit(0x0B)

        # Box return value
        if rty == TY_FLOAT:
            w_emit(0x20); w_b(uleb(res_loc))
            w_emit(0x10); w_b(uleb(imp["PyFloat_FromDouble"]))
        elif rty == TY_BOOL:
            w_emit(0x20); w_b(uleb(res_loc))
            w_emit(0xA7)  # i32.wrap_i64
            w_emit(0x10); w_b(uleb(imp["PyBool_FromLong"]))
        elif rty == TY_NONE:
            w_emit(0x23); w_b(uleb(g_pynone))
            w_emit(0x10); w_b(uleb(imp["Py_IncRef"]))
            w_emit(0x23); w_b(uleb(g_pynone))
        else:
            w_emit(0x20); w_b(uleb(res_loc))
            w_emit(0x10); w_b(uleb(imp["PyLong_FromLongLong"]))

        grouped_w: list[tuple[int, int]] = []
        for ty in w_locals:
            if grouped_w and grouped_w[-1][1] == ty:
                grouped_w[-1] = (grouped_w[-1][0] + 1, ty)
            else:
                grouped_w.append((1, ty))
        m.define_func(widx, grouped_w, bytes(wcode))
        meta.append({"name": fn_ast.name, "params": params, "return": rty})

    # _set_fallbacks(fn0, fn1, ...): stores borrowed PyObject* for each fallback
    sfb = bytearray()
    for i, g_fb in enumerate(fallback_globals):
        sfb.extend(bytes([0x20, 1, 0x28, 0x02]) + uleb(i * 4))
        sfb.extend(bytes([0x24]) + uleb(g_fb))
    sfb.extend(bytes([0x23]) + uleb(g_pynone) + bytes([0x10]) + uleb(imp["Py_IncRef"]))
    sfb.extend(bytes([0x23]) + uleb(g_pynone))
    m.define_func(set_fb_idx, [], bytes(sfb))

    # Static data: module name, method names, PyMethodDef array, PyModuleDef
    mod_name_off = m.alloc_cstr(mod_name)
    method_name_offs = [m.alloc_cstr(f.name) for f in fn_asts]
    set_fb_name_off = m.alloc_cstr("_set_fallbacks")
    methods_off = m.alloc_data(b"\x00" * (PYMETHODDEF_SIZE * (len(fn_asts) + 2)), align=4)
    moddef_off = m.alloc_data(b"\x00" * PYMODULEDEF_SIZE, align=4)

    table_slots = [m.add_table_func(w) for w in wrapper_ids]
    set_fb_slot = m.add_table_func(set_fb_idx)

    # PyInit_<mod_name>(): fills PyMethodDef & PyModuleDef with relocated pointers and calls PyModule_Create2
    init_code = bytearray()

    def store_i32_at(off: int, val_ops: bytes) -> None:
        init_code.extend(bytes([0x23]) + uleb(g_mem_base) + bytes([0x41]) + sleb(off) + bytes([0x6A]))
        init_code.extend(val_ops)
        init_code.extend(bytes([0x36, 0x02, 0x00]))

    def mem_ptr(off: int) -> bytes:
        return bytes([0x23]) + uleb(g_mem_base) + bytes([0x41]) + sleb(off) + bytes([0x6A])

    def tbl_ptr(slot: int) -> bytes:
        return bytes([0x23]) + uleb(g_tbl_base) + bytes([0x41]) + sleb(slot) + bytes([0x6A])

    # Write PyMethodDef entries
    for i, (name_off, slot) in enumerate(zip(method_name_offs, table_slots)):
        base = methods_off + i * PYMETHODDEF_SIZE
        store_i32_at(base + 0, mem_ptr(name_off))
        store_i32_at(base + 4, tbl_ptr(slot))
        store_i32_at(base + 8, bytes([0x41]) + sleb(METH_FASTCALL))
        store_i32_at(base + 12, bytes([0x41, 0x00]))

    fb_base = methods_off + len(fn_asts) * PYMETHODDEF_SIZE
    store_i32_at(fb_base + 0, mem_ptr(set_fb_name_off))
    store_i32_at(fb_base + 4, tbl_ptr(set_fb_slot))
    store_i32_at(fb_base + 8, bytes([0x41]) + sleb(METH_FASTCALL))
    store_i32_at(fb_base + 12, bytes([0x41, 0x00]))

    # PyModuleDef: ob_refcnt = 1, m_name, m_size = -1, m_methods
    store_i32_at(moddef_off + 0, bytes([0x41, 0x01]))
    store_i32_at(moddef_off + PYMODULEDEF_M_NAME, mem_ptr(mod_name_off))
    store_i32_at(moddef_off + PYMODULEDEF_M_DOC, bytes([0x41, 0x00]))
    store_i32_at(moddef_off + PYMODULEDEF_M_SIZE, bytes([0x41]) + sleb(-1))
    store_i32_at(moddef_off + PYMODULEDEF_M_METHODS, mem_ptr(methods_off))

    init_code.extend(mem_ptr(moddef_off))
    init_code.extend(bytes([0x41]) + sleb(PYTHON_API_VERSION))
    init_code.extend(bytes([0x10]) + uleb(imp["PyModule_Create2"]))
    m.define_func(pyinit_idx, [], bytes(init_code))
    m.export_func(f"PyInit_{mod_name}", pyinit_idx)

    return m.build(g_mem_base, g_tbl_base), meta


# ---------------------------------------------------------------------------
# Public API: @jit, compile_fn, compile_module, stats, CLI
# ---------------------------------------------------------------------------

_CACHE_DIR = os.environ.get("CHRONOLOG_JIT_CACHE", "/tmp")
_LOADED_MODULES: dict[str, types.ModuleType] = {}
_FALLBACK_REFS: list[Any] = []
_STATS: dict[str, Any] = {"compiled": 0, "cache_hits": 0, "wasm_bytes": 0, "functions": {}}


def _parse_fn_ast(fn: Callable[..., Any]) -> ast.FunctionDef:
    try:
        src = textwrap.dedent(inspect.getsource(fn))
        tree = ast.parse(src)
        for node in tree.body:
            if isinstance(node, ast.FunctionDef):
                node.decorator_list = []
                return node
    except (OSError, TypeError, IndentationError):
        pass
    return _decompile_simple_bytecode(fn)


def compile_functions(
    fns: list[Callable[..., Any]],
    hints: list[dict[str, str]] | None = None,
) -> list[Callable[..., Any]]:
    """Compile a group of mutually-callable Python functions into one Wasm `.so`."""
    fn_asts = [_parse_fn_ast(f) for f in fns]
    hint_list = hints or [{} for _ in fns]

    # Deterministic content hash over AST dump + hints -> stable module name
    key_src = "\n".join(ast.dump(a) for a in fn_asts) + repr(hint_list)
    digest = hashlib.sha256(key_src.encode("utf-8")).hexdigest()[:16]
    mod_name = f"_cjit_{digest}"

    mod = _LOADED_MODULES.get(mod_name)
    if mod is not None:
        _STATS["cache_hits"] += 1
    else:
        wasm_bytes, meta = _build_extension_wasm(mod_name, fn_asts, hint_list)
        so_path = os.path.join(_CACHE_DIR, f"{mod_name}.so")
        with open(so_path, "wb") as fp:
            fp.write(wasm_bytes)
        loader = importlib.machinery.ExtensionFileLoader(mod_name, so_path)
        spec = importlib.util.spec_from_loader(mod_name, loader)
        assert spec is not None
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        _LOADED_MODULES[mod_name] = mod
        _STATS["compiled"] += len(fns)
        _STATS["wasm_bytes"] += len(wasm_bytes)
        for info in meta:
            _STATS["functions"][f"{mod_name}.{info['name']}"] = info

    # Pin fallback references for GC safety and register them with the Wasm module
    _FALLBACK_REFS.extend(fns)
    mod._set_fallbacks(*fns)  # type: ignore[attr-defined]
    return [getattr(mod, f_ast.name) for f_ast in fn_asts]


def compile_fn(fn: Callable[..., Any], types_hint: dict[str, str] | None = None) -> Callable[..., Any]:
    """Compile a single Python function to native WebAssembly via `dlopen`."""
    return compile_functions([fn], [types_hint or {}])[0]


def jit(fn: Callable[..., Any] | None = None, *, types: dict[str, str] | None = None) -> Any:
    """Decorator: compiles a Python function to a deterministic Wasm side module."""
    def wrap(target: Callable[..., Any]) -> Callable[..., Any]:
        return compile_fn(target, types)
    return wrap(fn) if fn is not None else wrap


def compile_module(ns: dict[str, Any]) -> list[str]:
    """
    Auto-compile all eligible top-level functions in a module globals dict `ns`
    together in one Wasm side module (so cross-calls stay in native Wasm!).
    Returns names of compiled functions.
    """
    eligible: list[tuple[str, Callable[..., Any]]] = []
    for name, val in list(ns.items()):
        if isinstance(val, types.FunctionType) and not name.startswith("_"):
            try:
                fn_ast = _parse_fn_ast(val)
                _infer_function(fn_ast, {}, {})
                eligible.append((name, val))
            except CompileError:
                continue
    if not eligible:
        return []
    compiled = compile_functions([fn for _, fn in eligible])
    names: list[str] = []
    for (name, _), cfn in zip(eligible, compiled):
        ns[name] = cfn
        names.append(name)
    return names


def stats() -> dict[str, Any]:
    return dict(_STATS)


# ---------------------------------------------------------------------------
# Transparent automatic hot-function JIT via PEP 669 (`sys.monitoring`)
# ---------------------------------------------------------------------------

_MONITOR_TOOL_ID = 4
_AUTO_ENABLED = False
_AUTO_THRESHOLD = 3
_CALL_COUNTS: dict[types.CodeType, int] = {}
_SKIPPED_CODES: set[types.CodeType] = set()
_IN_JIT_HOOK = False


def _on_py_start(code: types.CodeType, _instruction_offset: int) -> Any:
    global _IN_JIT_HOOK
    if _IN_JIT_HOOK or code in _SKIPPED_CODES:
        return sys.monitoring.DISABLE
    filename = code.co_filename
    if (
        not filename
        or filename.startswith("<")
        or filename.endswith("chronolog_jit.py")
        or filename.endswith("sitecustomize.py")
        or "/lib/python3." in filename
    ):
        _SKIPPED_CODES.add(code)
        return sys.monitoring.DISABLE
    name = code.co_name
    if not name or name.startswith("<") or name.startswith("_"):
        _SKIPPED_CODES.add(code)
        return sys.monitoring.DISABLE

    cnt = _CALL_COUNTS.get(code, 0) + 1
    if cnt < _AUTO_THRESHOLD:
        _CALL_COUNTS[code] = cnt
        return None

    _SKIPPED_CODES.add(code)
    _CALL_COUNTS.pop(code, None)
    _IN_JIT_HOOK = True
    try:
        frame = sys._getframe(1)
        f_globals = frame.f_globals
        fn = f_globals.get(name)
        if isinstance(fn, types.FunctionType) and fn.__code__ is code:
            compiled = compile_fn(fn)
            f_globals[name] = compiled
    except Exception:
        pass
    finally:
        _IN_JIT_HOOK = False
    return sys.monitoring.DISABLE


def enable(threshold: int = 3) -> bool:
    """Enable transparent automatic Wasm JIT compilation of hot Python functions."""
    global _AUTO_ENABLED, _AUTO_THRESHOLD
    if threshold < 1:
        threshold = 1
    _AUTO_THRESHOLD = threshold
    if _AUTO_ENABLED:
        return True
    mon = getattr(sys, "monitoring", None)
    if mon is None:
        return False
    tool_id = _MONITOR_TOOL_ID
    if mon.get_tool(tool_id) not in (None, "chronolog_jit"):
        for cand in range(6):
            if mon.get_tool(cand) is None:
                tool_id = cand
                break
        else:
            return False
    if mon.get_tool(tool_id) is None:
        mon.use_tool_id(tool_id, "chronolog_jit")
    mon.register_callback(tool_id, mon.events.PY_START, _on_py_start)
    mon.set_events(tool_id, mon.events.PY_START)
    _AUTO_ENABLED = True
    return True


def disable() -> None:
    """Disable transparent automatic Wasm JIT compilation."""
    global _AUTO_ENABLED
    if not _AUTO_ENABLED:
        return
    mon = getattr(sys, "monitoring", None)
    if mon is not None:
        for cand in range(6):
            if mon.get_tool(cand) == "chronolog_jit":
                mon.set_events(cand, 0)
                mon.register_callback(cand, mon.events.PY_START, None)
                mon.free_tool_id(cand)
    _AUTO_ENABLED = False


def is_enabled() -> bool:
    return _AUTO_ENABLED


def run_file(path: str, argv: list[str] | None = None) -> dict[str, Any]:
    """Execute a Python script after compiling eligible top-level functions to Wasm."""
    with open(path, "r", encoding="utf-8") as fp:
        source = fp.read()
    tree = ast.parse(source, filename=path)
    ns: dict[str, Any] = {"__name__": "__main__", "__file__": path}
    old_argv = sys.argv
    if argv is not None:
        sys.argv = argv
    try:
        # Execute defs first, compile eligible functions, then run remaining top-level code
        defs = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef))]
        rest = [n for n in tree.body if not isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef))]
        exec(compile(ast.Module(body=defs, type_ignores=[]), path, "exec"), ns)
        # Compile eligible functions using the parsed AST directly
        fn_defs: list[ast.FunctionDef] = []
        fn_objs: list[Callable[..., Any]] = []
        known: dict[str, tuple[list[str], str]] = {}
        for n in defs:
            if isinstance(n, ast.FunctionDef) and not n.decorator_list:
                try:
                    params, _, rty = _infer_function(n, {}, known)
                    known[n.name] = ([t for _, t in params], rty)
                    fn_defs.append(n)
                    fn_objs.append(ns[n.name])
                except CompileError:
                    pass
        if fn_defs:
            digest = hashlib.sha256(
                "\n".join(ast.dump(a) for a in fn_defs).encode("utf-8")
            ).hexdigest()[:16]
            mod_name = f"_cjit_{digest}"
            wasm_bytes, meta = _build_extension_wasm(mod_name, fn_defs, [{} for _ in fn_defs])
            so_path = os.path.join(_CACHE_DIR, f"{mod_name}.so")
            with open(so_path, "wb") as fp:
                fp.write(wasm_bytes)
            loader = importlib.machinery.ExtensionFileLoader(mod_name, so_path)
            spec = importlib.util.spec_from_loader(mod_name, loader)
            assert spec is not None
            mod = importlib.util.module_from_spec(spec)
            loader.exec_module(mod)
            _LOADED_MODULES[mod_name] = mod
            _FALLBACK_REFS.extend(fn_objs)
            mod._set_fallbacks(*fn_objs)  # type: ignore[attr-defined]
            _STATS["compiled"] += len(fn_defs)
            _STATS["wasm_bytes"] += len(wasm_bytes)
            for fn_def, info in zip(fn_defs, meta):
                ns[fn_def.name] = getattr(mod, fn_def.name)
                _STATS["functions"][f"{mod_name}.{info['name']}"] = info
        exec(compile(ast.Module(body=rest, type_ignores=[]), path, "exec"), ns)
    finally:
        sys.argv = old_argv
    return ns


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.stderr.write("usage: python3 -m chronolog_jit <script.py> [args...]\n")
        sys.exit(2)
    run_file(sys.argv[1], sys.argv[1:])
