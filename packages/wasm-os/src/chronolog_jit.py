# SPDX-License-Identifier: MIT
"""
chronolog_jit: compiles functions of CPython 3.13 to WebAssembly, from their bytecode (`fn.__code__`), as side modules that `dlopen` loads.

- The fast tier (chronolog_kernels) takes functions that calculate with numbers and sequences of numbers. They do exactly what the
  interpreter does, many times faster. `enable()` compiles hot ones by itself, with the types they are called with; the OS's Python
  starts with it on (`CHRONOLOG_JIT=0` turns it off).
- The general tier below takes other functions, only where `jit()` asks for them. It calls the same C functions as the interpreter would,
  so it saves the interpreter's own work and no more (a tenth to a third of the time), and has no frame of its own: `sys._getframe`, a
  debugger's variables and logging's caller don't see the function. Exceptions have it in their traceback.

A compiled function stays the same object; only the way it is called changes.
"""

from __future__ import annotations

import array
import dis
import hashlib
import importlib.machinery
import importlib.util
import os
import struct
import sys
import types
from typing import Any, Callable

from chronolog_hot import disable, enable, is_enabled  # noqa: F401  (part of this module's interface)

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
FUNC_GLOBALS, FUNC_BUILTINS, FUNC_CODE, FUNC_CLOSURE = 8, 12, 24, 36
CODE_CONSTS, CODE_NAMES, CODE_CODE, FRAME_FRAME, FRAME_INSTRUCTION = 12, 16, 124, 12, 28
TS_BREAKER, TS_RECURSION, TS_C_RECURSION, TS_PROFILE, TS_TRACE = 12, 28, 36, 56, 60
_MAX_CODES = 8
# A process loads up to 1,024 libraries, extension modules among them. After this many functions, no more is compiled unasked.
_MAX_UNASKED = 512


_BYTES = [bytes([n]) for n in range(128)]


def uleb(n: int) -> bytes:
    if 0 <= n < 128:
        return _BYTES[n]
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
    if -64 <= n < 64:
        return _BYTES[n & 127]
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
                bytes([0x00])
                + bytes([0x23]) + uleb(g_tbl_base) + bytes([0x0B])
                + wasm_vec([uleb(f) for f in self.table_funcs])
            )
            out.extend(wasm_section(9, wasm_vec([elem])))

        out.extend(wasm_section(10, wasm_vec(self.func_bodies)))

        if self.data:
            seg = (
                bytes([0x00])
                + bytes([0x23]) + uleb(g_mem_base) + bytes([0x0B])
                + uleb(len(self.data)) + bytes(self.data)
            )
            out.extend(wasm_section(11, wasm_vec([seg])))

        return bytes(out)


def _group_locals(local_types: list[int]) -> list[tuple[int, int]]:
    grouped: list[tuple[int, int]] = []
    for ty in local_types:
        if grouped and grouped[-1][1] == ty:
            grouped[-1] = (grouped[-1][0] + 1, ty)
        else:
            grouped.append((1, ty))
    return grouped


# ---------------------------------------------------------------------------
# Type system & helpers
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

# CPython 3.13 BINARY_OP argument codes (normal 0..12, in-place 13..25)
NB_ADD, NB_AND, NB_FLOORDIV, NB_LSHIFT, NB_MATMUL, NB_MUL, NB_REM = 0, 1, 2, 3, 4, 5, 6
NB_OR, NB_POW, NB_RSHIFT, NB_SUB, NB_TRUEDIV, NB_XOR = 7, 8, 9, 10, 11, 12
NB_INPLACE_OFFSET = 13



class CompileError(Exception):
    """Raised when a Python construct cannot be compiled at this tier."""


def _ann_obj_to_type(ann: Any) -> str | None:
    if ann is None:
        return None
    if ann is int:
        return TY_INT
    if ann is float:
        return TY_FLOAT
    if ann is bool:
        return TY_BOOL
    if ann is bytearray:
        return TY_BYTEARRAY
    if ann is bytes:
        return TY_BYTES
    if ann is list:
        return TY_LIST_INT
    if ann is memoryview:
        return TY_BUF_F64
    if isinstance(ann, str):
        s = ann.strip().replace(" ", "")
        mapping = {
            "int": TY_INT, "float": TY_FLOAT, "bool": TY_BOOL, "None": TY_NONE,
            "bytearray": TY_BYTEARRAY, "bytes": TY_BYTES, "list": TY_LIST_INT,
            "list[int]": TY_LIST_INT, "list[float]": TY_LIST_FLOAT,
            "memoryview": TY_BUF_F64, "memoryview[float]": TY_BUF_F64,
            "memoryview[f64]": TY_BUF_F64, "memoryview[int]": TY_BUF_I64,
            "memoryview[i64]": TY_BUF_I64, "memoryview[i32]": TY_BUF_I32,
            "memoryview[u8]": TY_BUF_U8, "array[float]": TY_BUF_F64,
            "array[int]": TY_BUF_I64, "buf[f64]": TY_BUF_F64, "buf[i64]": TY_BUF_I64,
            "buf[i32]": TY_BUF_I32, "buf[u8]": TY_BUF_U8,
        }
        return mapping.get(s)
    # GenericAlias like list[int], memoryview[float]
    origin = getattr(ann, "__origin__", None)
    args = getattr(ann, "__args__", ())
    if origin is list and args:
        if args[0] is int:
            return TY_LIST_INT
        if args[0] is float:
            return TY_LIST_FLOAT
    if origin is memoryview and args:
        if args[0] is float:
            return TY_BUF_F64
        if args[0] is int:
            return TY_BUF_I64
    return None


def _runtime_val_to_type(val: Any) -> str | None:
    if type(val) is bool:
        return TY_BOOL
    if type(val) is int:
        return TY_INT
    if type(val) is float:
        return TY_FLOAT
    if type(val) is bytearray:
        return TY_BYTEARRAY
    if type(val) is bytes:
        return TY_BYTES
    if isinstance(val, array.array):
        return {"d": TY_BUF_F64, "q": TY_BUF_I64, "i": TY_BUF_I32, "B": TY_BUF_U8}.get(val.typecode)
    if isinstance(val, memoryview):
        return {"d": TY_BUF_F64, "q": TY_BUF_I64, "i": TY_BUF_I32, "B": TY_BUF_U8}.get(val.format)
    if type(val) is list:
        if val and type(val[0]) is float:
            return TY_LIST_FLOAT
        if val and type(val[0]) is int:
            return TY_LIST_INT
        return None
    return None


# ---------------------------------------------------------------------------
# Bytecode CFG decoding
# ---------------------------------------------------------------------------

_JUMP_OPS = frozenset({
    "JUMP_FORWARD", "JUMP_BACKWARD", "JUMP_BACKWARD_NO_INTERRUPT",
    "POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE", "POP_JUMP_IF_NONE", "POP_JUMP_IF_NOT_NONE",
    "FOR_ITER",
})
_UNCOND_JUMPS = frozenset({"JUMP_FORWARD", "JUMP_BACKWARD", "JUMP_BACKWARD_NO_INTERRUPT"})
_TERM_OPS = frozenset({"RETURN_VALUE", "RETURN_CONST", "RAISE_VARARGS", "RERAISE"})


def _build_cfg(code: types.CodeType) -> tuple[list[dis.Instruction], dict[int, int], list[tuple[int, int]], dict[int, int]]:
    insns = list(dis.get_instructions(code))
    if not insns:
        raise CompileError("empty bytecode")
    by_off = {ins.offset: i for i, ins in enumerate(insns)}
    leaders: set[int] = {0}
    for i, ins in enumerate(insns):
        if ins.opname in _JUMP_OPS:
            tgt = ins.jump_target
            if tgt is None or tgt not in by_off:
                raise CompileError(f"invalid jump target in {ins.opname}")
            leaders.add(by_off[tgt])
            if i + 1 < len(insns):
                leaders.add(i + 1)
        elif ins.opname in _TERM_OPS:
            if i + 1 < len(insns):
                leaders.add(i + 1)
    sorted_leaders = sorted(leaders)
    blocks: list[tuple[int, int]] = []
    block_of: dict[int, int] = {}
    for bi, start in enumerate(sorted_leaders):
        end = sorted_leaders[bi + 1] if bi + 1 < len(sorted_leaders) else len(insns)
        blocks.append((start, end))
        block_of[start] = bi
    return insns, by_off, blocks, block_of


def _emit_pymodule_init(
    m: WasmSideModule,
    mod_name: str,
    method_names: list[str],
    wrapper_ids: list[int],
    setup_idx: int,
    pyinit_idx: int,
    g_mem_base: int,
    g_tbl_base: int,
    pymod_create2: int,
    setup_name: str = "_set_fallbacks",
) -> None:
    mod_name_off = m.alloc_cstr(mod_name)
    method_name_offs = [m.alloc_cstr(n) for n in method_names]
    setup_name_off = m.alloc_cstr(setup_name)
    methods_off = m.alloc_data(b"\x00" * (PYMETHODDEF_SIZE * (len(method_names) + 2)), align=4)
    moddef_off = m.alloc_data(b"\x00" * PYMODULEDEF_SIZE, align=4)

    table_slots = [m.add_table_func(w) for w in wrapper_ids]
    setup_slot = m.add_table_func(setup_idx)

    init_code = bytearray()

    def mem_ptr(off: int) -> bytes:
        return bytes([0x23]) + uleb(g_mem_base) + bytes([0x41]) + sleb(off) + bytes([0x6A])

    def tbl_ptr(slot: int) -> bytes:
        return bytes([0x23]) + uleb(g_tbl_base) + bytes([0x41]) + sleb(slot) + bytes([0x6A])

    def store_i32_at(off: int, val_ops: bytes) -> None:
        init_code.extend(mem_ptr(off))
        init_code.extend(val_ops)
        init_code.extend(bytes([0x36, 0x02, 0x00]))

    for i, (name_off, slot) in enumerate(zip(method_name_offs, table_slots)):
        base = methods_off + i * PYMETHODDEF_SIZE
        store_i32_at(base + 0, mem_ptr(name_off))
        store_i32_at(base + 4, tbl_ptr(slot))
        store_i32_at(base + 8, bytes([0x41]) + sleb(METH_FASTCALL))
        store_i32_at(base + 12, bytes([0x41, 0x00]))

    sb = methods_off + len(method_names) * PYMETHODDEF_SIZE
    store_i32_at(sb + 0, mem_ptr(setup_name_off))
    store_i32_at(sb + 4, tbl_ptr(setup_slot))
    store_i32_at(sb + 8, bytes([0x41]) + sleb(METH_FASTCALL))
    store_i32_at(sb + 12, bytes([0x41, 0x00]))

    store_i32_at(moddef_off + 0, bytes([0x41, 0x01]))
    store_i32_at(moddef_off + PYMODULEDEF_M_NAME, mem_ptr(mod_name_off))
    store_i32_at(moddef_off + PYMODULEDEF_M_DOC, bytes([0x41, 0x00]))
    store_i32_at(moddef_off + PYMODULEDEF_M_SIZE, bytes([0x41]) + sleb(-1))
    store_i32_at(moddef_off + PYMODULEDEF_M_METHODS, mem_ptr(methods_off))

    init_code.extend(mem_ptr(moddef_off))
    init_code.extend(bytes([0x41]) + sleb(PYTHON_API_VERSION))
    init_code.extend(bytes([0x10]) + uleb(pymod_create2))
    m.define_func(pyinit_idx, [], bytes(init_code))
    m.export_func(f"PyInit_{mod_name}", pyinit_idx)


# ---------------------------------------------------------------------------
# Tier 2: General Dynamic CPython 3.13 Bytecode-to-Wasm Compiler
# ---------------------------------------------------------------------------

_T2_SUPPORTED_OPS = frozenset({
    "RESUME", "NOP", "CACHE", "COPY_FREE_VARS",
    "LOAD_CONST", "RETURN_CONST", "RETURN_VALUE",
    "LOAD_FAST", "LOAD_FAST_CHECK", "LOAD_FAST_AND_CLEAR", "LOAD_FAST_LOAD_FAST",
    "STORE_FAST", "STORE_FAST_STORE_FAST", "STORE_FAST_LOAD_FAST", "DELETE_FAST",
    "LOAD_DEREF", "STORE_DEREF",
    "LOAD_GLOBAL", "STORE_GLOBAL",
    "LOAD_ATTR", "STORE_ATTR",
    "BINARY_SUBSCR", "STORE_SUBSCR", "BINARY_SLICE",
    "BINARY_OP", "UNARY_NEGATIVE", "UNARY_INVERT", "UNARY_NOT", "TO_BOOL",
    "COMPARE_OP", "IS_OP", "CONTAINS_OP",
    "BUILD_LIST", "BUILD_TUPLE", "BUILD_MAP", "BUILD_CONST_KEY_MAP", "BUILD_STRING", "BUILD_SLICE",
    "LIST_APPEND", "MAP_ADD", "LIST_EXTEND", "UNPACK_SEQUENCE",
    "GET_ITER", "FOR_ITER", "END_FOR",
    "PUSH_NULL", "CALL", "CALL_KW",
    "POP_TOP", "COPY", "SWAP",
    "POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE", "POP_JUMP_IF_NONE", "POP_JUMP_IF_NOT_NONE",
    "JUMP_FORWARD", "JUMP_BACKWARD", "JUMP_BACKWARD_NO_INTERRUPT",
    "FORMAT_SIMPLE", "FORMAT_WITH_SPEC", "CONVERT_VALUE",
})

_PY_BINARY_CAPI: dict[int, tuple[str, bool]] = {
    0: ("PyNumber_Add", False),
    1: ("PyNumber_And", False),
    2: ("PyNumber_FloorDivide", False),
    3: ("PyNumber_Lshift", False),
    4: ("PyNumber_MatrixMultiply", False),
    5: ("PyNumber_Multiply", False),
    6: ("PyNumber_Remainder", False),
    7: ("PyNumber_Or", False),
    8: ("PyNumber_Power", True),
    9: ("PyNumber_Rshift", False),
    10: ("PyNumber_Subtract", False),
    11: ("PyNumber_TrueDivide", False),
    12: ("PyNumber_Xor", False),
    13: ("PyNumber_InPlaceAdd", False),
    14: ("PyNumber_InPlaceAnd", False),
    15: ("PyNumber_InPlaceFloorDivide", False),
    16: ("PyNumber_InPlaceLshift", False),
    17: ("PyNumber_InPlaceMatrixMultiply", False),
    18: ("PyNumber_InPlaceMultiply", False),
    19: ("PyNumber_InPlaceRemainder", False),
    20: ("PyNumber_InPlaceOr", False),
    21: ("PyNumber_InPlacePower", True),
    22: ("PyNumber_InPlaceRshift", False),
    23: ("PyNumber_InPlaceSubtract", False),
    24: ("PyNumber_InPlaceTrueDivide", False),
    25: ("PyNumber_InPlaceXor", False),
}


def _t2_stack_effect(ins: dis.Instruction) -> tuple[int, int]:
    op = ins.opname
    arg = ins.arg if ins.arg is not None else 0
    if op in ("RESUME", "NOP", "CACHE", "COPY_FREE_VARS", "DELETE_FAST",
              "JUMP_FORWARD", "JUMP_BACKWARD", "JUMP_BACKWARD_NO_INTERRUPT", "RETURN_CONST"):
        return (0, 0)
    if op in ("LOAD_CONST", "LOAD_FAST", "LOAD_FAST_CHECK", "LOAD_FAST_AND_CLEAR",
              "LOAD_DEREF", "PUSH_NULL"):
        return (0, 1)
    if op == "LOAD_FAST_LOAD_FAST":
        return (0, 2)
    if op == "LOAD_GLOBAL":
        return (0, 2 if (arg & 1) else 1)
    if op in ("STORE_FAST", "STORE_DEREF", "STORE_GLOBAL", "POP_TOP", "END_FOR",
              "RETURN_VALUE", "POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE",
              "POP_JUMP_IF_NONE", "POP_JUMP_IF_NOT_NONE"):
        return (1, 0)
    if op == "STORE_FAST_STORE_FAST":
        return (2, 0)
    if op in ("STORE_FAST_LOAD_FAST", "UNARY_NEGATIVE", "UNARY_INVERT", "UNARY_NOT",
              "TO_BOOL", "GET_ITER", "FORMAT_SIMPLE", "CONVERT_VALUE"):
        return (1, 1)
    if op == "LOAD_ATTR":
        return (1, 2 if (arg & 1) else 1)
    if op == "STORE_ATTR":
        return (2, 0)
    if op in ("BINARY_OP", "COMPARE_OP", "IS_OP", "CONTAINS_OP", "BINARY_SUBSCR", "FORMAT_WITH_SPEC"):
        return (2, 1)
    if op == "STORE_SUBSCR":
        return (3, 0)
    if op == "BINARY_SLICE":
        return (3, 1)
    if op in ("BUILD_LIST", "BUILD_TUPLE", "BUILD_STRING", "BUILD_SLICE"):
        return (arg, 1)
    if op == "BUILD_MAP":
        return (2 * arg, 1)
    if op == "BUILD_CONST_KEY_MAP":
        return (arg + 1, 1)
    if op in ("LIST_APPEND", "LIST_EXTEND"):
        return (1, 0)
    if op == "MAP_ADD":
        return (2, 0)
    if op == "UNPACK_SEQUENCE":
        return (1, arg)
    if op == "COPY":
        return (0, 1)
    if op == "SWAP":
        return (0, 0)
    if op == "FOR_ITER":
        return (0, 1)
    if op == "CALL":
        return (arg + 2, 1)
    if op == "CALL_KW":
        return (arg + 3, 1)
    raise CompileError(f"Tier 2 unknown stack effect for {op}")


_NEVER_RAISES = frozenset({"RESUME", "NOP", "LOAD_FAST", "LOAD_FAST_LOAD_FAST", "STORE_FAST", "LOAD_CONST", "RETURN_CONST", "RETURN_VALUE", "POP_TOP", "PUSH_NULL", "COPY", "SWAP", "JUMP_FORWARD", "END_FOR"})
# What finds its caller's frame, and would find that of the compiled function's caller
_FRAME_USERS = frozenset({"locals", "globals", "vars", "dir", "eval", "exec", "super", "breakpoint", "__import__", "_getframe", "currentframe", "stack"})


def _build_tier2_wasm(mod_name: str, fn: Callable[..., Any]) -> tuple[bytes, dict[str, Any]]:
    """Compile a general dynamic Python function directly from CPython 3.13 bytecode to Wasm."""
    code = fn.__code__
    # Exclude generators, coroutines, varargs/kwargs/kwonly, cellvars (creates closures), try/except
    if (
        code.co_cellvars
        or code.co_kwonlyargcount
        or (code.co_flags & 0x3EC)
        or code.co_exceptiontable
    ):
        raise CompileError("Tier 2: generators/varargs/cellvars/try-except stay in interpreter")

    if _FRAME_USERS & set(code.co_names):
        raise CompileError("Tier 2: a function that looks at its frame stays in the interpreter")

    insns, by_off, blocks, block_of = _build_cfg(code)
    if len(blocks) > 96:
        raise CompileError("Tier 2: too many basic blocks")
    for before, ins in zip(insns, insns[1:]):
        if ins.opname == "LIST_EXTEND" and before.opname != "LOAD_CONST":
            raise CompileError("Tier 2: [*x] stays in the interpreter")
    for ins in insns:
        if ins.opname not in _T2_SUPPORTED_OPS:
            raise CompileError(f"Tier 2 unsupported opcode: {ins.opname}")

    # Compute static stack depth at every instruction via BFS
    sp_at = [-1] * len(insns)
    sp_at[0] = 0
    work = [0]
    max_sp = max(code.co_stacksize, 2)
    while work:
        idx = work.pop()
        ins = insns[idx]
        sp = sp_at[idx]
        n_pop, n_push = _t2_stack_effect(ins)
        if sp < n_pop:
            raise CompileError(f"Tier 2 stack underflow at {ins.opname}")
        nxt_sp = sp - n_pop + n_push
        if nxt_sp > max_sp:
            max_sp = nxt_sp
        if ins.opname in _JUMP_OPS:
            ti = by_off[ins.jump_target]  # type: ignore[index]
            if sp_at[ti] == -1:
                sp_at[ti] = nxt_sp
                work.append(ti)
            elif sp_at[ti] != nxt_sp:
                raise CompileError(f"Tier 2 stack mismatch at target {ti}")
        if ins.opname not in _UNCOND_JUMPS and ins.opname not in _TERM_OPS and idx + 1 < len(insns):
            if sp_at[idx + 1] == -1:
                sp_at[idx + 1] = nxt_sp
                work.append(idx + 1)
            elif sp_at[idx + 1] != nxt_sp:
                raise CompileError(f"Tier 2 stack mismatch at fallthrough {idx + 1}")

    nlocals = code.co_nlocals
    nargs = code.co_argcount + code.co_posonlyargcount
    if (nlocals + max_sp + 14) * (len(blocks) + 4) > 28000:
        raise CompileError("Tier 2: compile budget exceeded")

    m = WasmSideModule()
    m.import_memory()
    m.import_table()
    g_mem_base = m.import_global("env", "__memory_base", I32, False)
    g_tbl_base = m.import_global("env", "__table_base", I32, False)
    g_sp = m.import_global("env", "__stack_pointer", I32, True)
    g_pylong_type = m.import_global("GOT.mem", "PyLong_Type", I32, True)
    g_pynone = m.import_global("GOT.mem", "_Py_NoneStruct", I32, True)
    g_pyexc_unbound = m.import_global("GOT.mem", "PyExc_UnboundLocalError", I32, True)
    g_pyexc_name = m.import_global("GOT.mem", "PyExc_NameError", I32, True)
    g_interpret = m.import_global("GOT.func", "_PyFunction_Vectorcall", I32, True)

    # Import only the C-API functions actually needed + core runtime functions
    imp_cache: dict[str, int] = {}

    def imp_fn(name: str, params: tuple[int, ...], results: tuple[int, ...]) -> int:
        idx = imp_cache.get(name)
        if idx is None:
            idx = m.import_func("env", name, params, results)
            imp_cache[name] = idx
        return idx

    f_mod_create = imp_fn("PyModule_Create2", (I32, I32), (I32,))
    f_incref = imp_fn("Py_IncRef", (I32,), ())
    f_decref = imp_fn("Py_DecRef", (I32,), ())
    f_enter_rec = imp_fn("Py_EnterRecursiveCall", (I32,), (I32,))
    f_leave_rec = imp_fn("Py_LeaveRecursiveCall", (), ())
    f_vec_call = imp_fn("PyObject_Vectorcall", (I32, I32, I32, I32), (I32,))
    f_interpret = imp_fn("_PyFunction_Vectorcall", (I32, I32, I32, I32), (I32,))
    f_set_call = imp_fn("PyFunction_SetVectorcall", (I32, I32), ())
    f_state = imp_fn("PyThreadState_GetUnchecked", (), (I32,))
    f_pending = imp_fn("Py_MakePendingCalls", (), (I32,))
    f_save = imp_fn("PyEval_SaveThread", (), (I32,))
    f_restore = imp_fn("PyEval_RestoreThread", (I32,), ())
    f_take_exc = imp_fn("PyErr_GetRaisedException", (), (I32,))
    f_give_exc = imp_fn("PyErr_SetRaisedException", (I32,), ())
    f_clear = imp_fn("PyErr_Clear", (), ())
    f_frame = imp_fn("PyFrame_New", (I32, I32, I32, I32), (I32,))
    f_here = imp_fn("PyTraceBack_Here", (I32,), (I32,))
    f_tup_get = imp_fn("PyTuple_GetItem", (I32, I32), (I32,))
    f_err_occ = imp_fn("PyErr_Occurred", (), (I32,))
    f_err_set = imp_fn("PyErr_SetString", (I32, I32), ())
    f_long_as = imp_fn("PyLong_AsLongLongAndOverflow", (I32, I32), (I64,))
    f_long_from = imp_fn("PyLong_FromLongLong", (I64,), (I32,))
    f_bool = imp_fn("PyBool_FromLong", (I32,), (I32,))

    # Pre-import C-API funcs used by bytecode opcodes
    used_ops = {ins.opname for ins in insns}
    used_binops = {ins.arg for ins in insns if ins.opname == "BINARY_OP" and ins.arg is not None}
    for bop in sorted(used_binops):
        cname, is_pow = _PY_BINARY_CAPI[bop]
        imp_fn(cname, (I32, I32, I32) if is_pow else (I32, I32), (I32,))
    if "LOAD_GLOBAL" in used_ops or "STORE_GLOBAL" in used_ops:
        imp_fn("PyDict_GetItemWithError", (I32, I32), (I32,))
        imp_fn("_PyEval_FormatExcCheckArg", (I32, I32, I32, I32), ())
        imp_fn("PyDict_SetItem", (I32, I32, I32), (I32,))
    if "LOAD_DEREF" in used_ops:
        imp_fn("PyCell_Get", (I32,), (I32,))
    if "STORE_DEREF" in used_ops:
        imp_fn("PyCell_Set", (I32, I32), (I32,))
    if "LOAD_ATTR" in used_ops:
        imp_fn("PyObject_GetAttr", (I32, I32), (I32,))
    if "STORE_ATTR" in used_ops:
        imp_fn("PyObject_SetAttr", (I32, I32, I32), (I32,))
    if "BINARY_SUBSCR" in used_ops or "BINARY_SLICE" in used_ops:
        imp_fn("PyObject_GetItem", (I32, I32), (I32,))
    if "STORE_SUBSCR" in used_ops:
        imp_fn("PyObject_SetItem", (I32, I32, I32), (I32,))
    if "BINARY_SLICE" in used_ops or "BUILD_SLICE" in used_ops:
        imp_fn("PySlice_New", (I32, I32, I32), (I32,))
    if "UNARY_NEGATIVE" in used_ops:
        imp_fn("PyNumber_Negative", (I32,), (I32,))
    if "UNARY_INVERT" in used_ops:
        imp_fn("PyNumber_Invert", (I32,), (I32,))
    if "UNARY_NOT" in used_ops:
        imp_fn("PyObject_Not", (I32,), (I32,))
        imp_fn("PyBool_FromLong", (I32,), (I32,))
    if used_ops & {"TO_BOOL", "POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE"}:
        imp_fn("PyObject_IsTrue", (I32,), (I32,))
        imp_fn("PyBool_FromLong", (I32,), (I32,))
    if "COMPARE_OP" in used_ops:
        imp_fn("PyObject_RichCompare", (I32, I32, I32), (I32,))
    if "IS_OP" in used_ops:
        imp_fn("PyBool_FromLong", (I32,), (I32,))
    if "CONTAINS_OP" in used_ops:
        imp_fn("PySequence_Contains", (I32, I32), (I32,))
        imp_fn("PyBool_FromLong", (I32,), (I32,))
    if "CALL_KW" in used_ops:
        imp_fn("PyTuple_Size", (I32,), (I32,))
    if "BUILD_LIST" in used_ops:
        imp_fn("PyList_New", (I32,), (I32,))
        imp_fn("PyList_SetItem", (I32, I32, I32), (I32,))
    if "BUILD_TUPLE" in used_ops or "BUILD_STRING" in used_ops:
        imp_fn("PyTuple_New", (I32,), (I32,))
        imp_fn("PyTuple_SetItem", (I32, I32, I32), (I32,))
    if "BUILD_STRING" in used_ops:
        imp_fn("PyUnicode_FromStringAndSize", (I32, I32), (I32,))
        imp_fn("PyUnicode_Join", (I32, I32), (I32,))
    if used_ops & {"BUILD_MAP", "BUILD_CONST_KEY_MAP", "MAP_ADD"}:
        imp_fn("PyDict_New", (), (I32,))
        imp_fn("PyDict_SetItem", (I32, I32, I32), (I32,))
    if "LIST_APPEND" in used_ops:
        imp_fn("PyList_Append", (I32, I32), (I32,))
    if "LIST_EXTEND" in used_ops:
        imp_fn("PyList_Extend", (I32, I32), (I32,))
    if "UNPACK_SEQUENCE" in used_ops:
        imp_fn("_PyEval_UnpackIterable", (I32, I32, I32, I32, I32), (I32,))
    if "GET_ITER" in used_ops:
        imp_fn("PyObject_GetIter", (I32,), (I32,))
    if "FOR_ITER" in used_ops:
        imp_fn("PyIter_Next", (I32,), (I32,))
    if "FORMAT_SIMPLE" in used_ops or "FORMAT_WITH_SPEC" in used_ops:
        imp_fn("PyObject_Format", (I32, I32), (I32,))
    if "CONVERT_VALUE" in used_ops:
        imp_fn("PyObject_Str", (I32,), (I32,))
        imp_fn("PyObject_Repr", (I32,), (I32,))
        imp_fn("PyObject_ASCII", (I32,), (I32,))

    # Static data strings & overflow slot
    ov_addr = m.alloc_data(b"\x00" * 4, align=4)
    rec_where_off = m.alloc_cstr(" while calling a Python object")
    unbound_msg = [m.alloc_cstr(f"cannot access local variable '{n}' where it is not associated with a value") for n in code.co_varnames]
    free_msg = [m.alloc_cstr(f"cannot access free variable '{n}' where it is not associated with a value in enclosing scope") for n in code.co_freevars]
    name_msg_off = m.alloc_cstr("name '%.200s' is not defined")
    # The code objects this is attached for, and Python's version of what is monitored
    codes_off = m.alloc_data(bytes(4 * _MAX_CODES))
    version_off = m.alloc_data(bytes(4))

    widx = m.reserve_func((I32, I32, I32, I32), (I32,))
    setup_idx = m.reserve_func((I32, I32, I32), (I32,))
    pyinit_idx = m.reserve_func((), (I32,))

    # The function's vectorcall: (function: 0, args: 1, nargsf: 2, kwnames: 3) -> PyObject*
    wcode = bytearray()
    w_locals: list[int] = []

    def alloc(t: int) -> int:
        li = 4 + len(w_locals)
        w_locals.append(t)
        return li

    def e(*bs: int) -> None:
        wcode.extend(bs)

    def eb(raw: bytes) -> None:
        wcode.extend(raw)

    def lget(i: int) -> None:
        e(0x20); eb(uleb(i))

    def lset(i: int) -> None:
        e(0x21); eb(uleb(i))

    def ltee(i: int) -> None:
        e(0x22); eb(uleb(i))

    def gget(i: int) -> None:
        e(0x23); eb(uleb(i))

    def gset(i: int) -> None:
        e(0x24); eb(uleb(i))

    def i32c(v: int) -> None:
        e(0x41); eb(sleb(v))

    def i64c(v: int) -> None:
        e(0x42); eb(sleb(v))

    def call(f: int) -> None:
        e(0x10); eb(uleb(f))

    def mem_ptr(off: int) -> None:
        gget(g_mem_base); i32c(off); e(0x6A)

    l_pc = alloc(I32)
    l_ret = alloc(I32)
    l_tmp_a = alloc(I32)
    l_tmp_b = alloc(I32)
    l_tmp_c = alloc(I32)
    l_tmp_d = alloc(I32)
    l_sp_save = alloc(I32)
    l_state = alloc(I32)
    l_code = alloc(I32)
    l_consts = alloc(I32)
    l_names = alloc(I32)
    l_globals = alloc(I32)
    l_builtins = alloc(I32)
    l_closure = alloc(I32)
    l_at = alloc(I32)
    l_turns = alloc(I32)
    l_i64_a = alloc(I64)
    l_i64_b = alloc(I64)
    l_i64_c = alloc(I64)

    loc_slots = [alloc(I32) for _ in range(nlocals)]
    stk_slots = [alloc(I32) for _ in range(max_sp)]

    def emit_decref_if(loc: int) -> None:
        lget(loc); e(0x04, VOID); lget(loc); call(f_decref); e(0x0B)

    def pop_stk(d: int) -> None:
        lget(stk_slots[d]); i32c(0); lset(stk_slots[d])

    def field(loc: int, off: int) -> None:
        lget(loc); e(0x28, 0x02); eb(uleb(off))

    def interpret() -> None:
        lget(0); lget(1); lget(2); lget(3); call(f_interpret); e(0x0F)

    # Another code under the function, somebody tracing it, or too little room for C calls: the interpreter's from now on
    field(0, FUNC_CODE); lset(l_code)
    e(0x02, VOID, 0x02, VOID, 0x02, VOID)
    for n in range(_MAX_CODES):
        mem_ptr(codes_off + 4 * n); e(0x28, 0x02, 0x00); lget(l_code); e(0x46, 0x0D, 0)
    e(0x0C, 1, 0x0B)
    call(f_state); lset(l_state)
    field(l_state, TS_PROFILE); field(l_state, TS_TRACE); e(0x72, 0x0D, 0)
    field(l_state, TS_BREAKER); i32c(-256); e(0x71); mem_ptr(version_off); e(0x28, 0x02, 0x00); e(0x47, 0x0D, 0)
    field(l_state, TS_C_RECURSION); i32c(250); e(0x48, 0x0D, 0)
    # Keywords, defaults, wrong arguments and a full stack are the interpreter's, this time
    lget(3); lget(2); i32c(0x7FFFFFFF); e(0x71); i32c(nargs); e(0x47, 0x72)
    field(l_state, TS_RECURSION); i32c(1); e(0x48, 0x72, 0x04, VOID)
    interpret()
    e(0x0B, 0x0C, 1, 0x0B)
    lget(0); gget(g_interpret); call(f_set_call)
    interpret()
    e(0x0B)
    mem_ptr(rec_where_off); call(f_enter_rec)
    e(0x04, VOID); i32c(0); e(0x0F, 0x0B)
    lget(l_state); field(l_state, TS_RECURSION); i32c(1); e(0x6B, 0x36, 0x02); eb(uleb(TS_RECURSION))
    field(l_code, CODE_CONSTS); lset(l_consts)
    field(l_code, CODE_NAMES); lset(l_names)
    field(0, FUNC_GLOBALS); lset(l_globals)
    field(0, FUNC_BUILTINS); lset(l_builtins)
    field(0, FUNC_CLOSURE); lset(l_closure)

    # Populate argument locals with owned refs
    for ai in range(nargs):
        lget(1); e(0x28, 0x02); eb(uleb(ai * 4)); ltee(loc_slots[ai])
        call(f_incref)

    # Control-flow frame:
    # block $exit
    #   block $exc
    #     loop $dispatch
    #       block $b_{N-1} ... block $b_0 ... br_table
    N = len(blocks)
    e(0x02, VOID)  # $exit
    e(0x02, VOID)  # $exc
    e(0x03, VOID)  # $dispatch
    for _ in range(N):
        e(0x02, VOID)
    lget(l_pc); e(0x0E); eb(uleb(N))
    for bi in range(N):
        eb(uleb(bi))
    eb(uleb(0))

    for bi, (start, end) in enumerate(blocks):
        e(0x0B)  # end block $b_bi
        br_dispatch = N - 1 - bi
        br_exc = N - bi
        br_exit = N + 1 - bi

        def br_if_null(extra_d: int = 0) -> None:
            e(0x45, 0x0D); eb(uleb(br_exc + extra_d))

        def br_if_neg(extra_d: int = 0) -> None:
            i32c(0); e(0x48, 0x0D); eb(uleb(br_exc + extra_d))

        def emit_jmp(tgt_off: int, extra_d: int = 0) -> None:
            if block_of[by_off[tgt_off]] <= bi:
                # Signals and other threads get their turn in a loop
                lget(l_turns); i32c(1); e(0x6A); ltee(l_turns); i32c(1023); e(0x71, 0x45, 0x04, VOID)
                field(l_state, TS_BREAKER); i32c(15); e(0x71, 0x04, VOID)
                call(f_pending); i32c(0); e(0x48, 0x0D); eb(uleb(br_exc + extra_d + 2))
                call(f_save); call(f_restore)
                e(0x0B, 0x0B)
            i32c(block_of[by_off[tgt_off]]); lset(l_pc)
            e(0x0C); eb(uleb(br_dispatch + extra_d))

        def emit_load_fast(vi: int, d: int) -> None:
            lget(loc_slots[vi]); e(0x45, 0x04, VOID)
            gget(g_pyexc_unbound); e(0x28, 0x02, 0x00)
            mem_ptr(unbound_msg[vi]); call(f_err_set)
            e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
            lget(loc_slots[vi]); ltee(stk_slots[d]); call(f_incref)

        def emit_store_fast(vi: int, d: int) -> None:
            pop_stk(d); lset(l_tmp_a)
            emit_decref_if(loc_slots[vi])
            lget(l_tmp_a); lset(loc_slots[vi])

        terminated = False
        for ii in range(start, end):
            ins = insns[ii]
            sp = sp_at[ii]
            if ins.opname not in _NEVER_RAISES:
                i32c(ins.offset); lset(l_at)
            if sp < 0:
                terminated = True
                break
            op = ins.opname
            arg = ins.arg if ins.arg is not None else 0

            if op in ("RESUME", "NOP", "CACHE", "COPY_FREE_VARS"):
                continue
            elif op == "LOAD_CONST":
                lget(l_consts); i32c(arg); call(f_tup_get); ltee(stk_slots[sp]); call(f_incref)
            elif op == "RETURN_CONST":
                lget(l_consts); i32c(arg); call(f_tup_get); ltee(l_ret); call(f_incref)
                e(0x0C); eb(uleb(br_exit))
                terminated = True
            elif op == "RETURN_VALUE":
                pop_stk(sp - 1); lset(l_ret)
                e(0x0C); eb(uleb(br_exit))
                terminated = True
            elif op in ("LOAD_FAST", "LOAD_FAST_CHECK"):
                emit_load_fast(arg, sp)
            elif op == "LOAD_FAST_AND_CLEAR":
                lget(loc_slots[arg]); lset(stk_slots[sp])
                i32c(0); lset(loc_slots[arg])
            elif op == "LOAD_FAST_LOAD_FAST":
                emit_load_fast(arg >> 4, sp)
                emit_load_fast(arg & 0xF, sp + 1)
            elif op == "STORE_FAST":
                emit_store_fast(arg, sp - 1)
            elif op == "STORE_FAST_STORE_FAST":
                emit_store_fast(arg >> 4, sp - 1)
                emit_store_fast(arg & 0xF, sp - 2)
            elif op == "STORE_FAST_LOAD_FAST":
                emit_store_fast(arg >> 4, sp - 1)
                emit_load_fast(arg & 0xF, sp - 1)
            elif op == "DELETE_FAST":
                lget(loc_slots[arg]); e(0x45, 0x04, VOID)
                gget(g_pyexc_unbound); e(0x28, 0x02, 0x00)
                mem_ptr(unbound_msg[arg]); call(f_err_set)
                e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
                lget(loc_slots[arg]); call(f_decref); i32c(0); lset(loc_slots[arg])
            elif op == "LOAD_DEREF":
                cell_idx = arg - nlocals
                lget(l_closure); i32c(cell_idx); call(f_tup_get)
                call(imp_cache["PyCell_Get"]); ltee(stk_slots[sp]); e(0x45, 0x04, VOID)
                gget(g_pyexc_name); e(0x28, 0x02, 0x00); mem_ptr(free_msg[cell_idx]); call(f_err_set)
                e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
            elif op == "STORE_DEREF":
                cell_idx = arg - nlocals
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_closure); i32c(cell_idx); call(f_tup_get)
                lget(l_tmp_a); call(imp_cache["PyCell_Set"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); br_if_neg()
            elif op == "LOAD_GLOBAL":
                lget(l_names); i32c(arg >> 1); call(f_tup_get); lset(l_tmp_a)
                lget(l_globals); lget(l_tmp_a); call(imp_cache["PyDict_GetItemWithError"]); ltee(l_tmp_b)
                e(0x45, 0x04, VOID)
                call(f_err_occ); e(0x0D); eb(uleb(br_exc + 1))
                lget(l_builtins); lget(l_tmp_a)
                call(imp_cache["PyDict_GetItemWithError"]); ltee(l_tmp_b)
                e(0x45, 0x04, VOID)
                call(f_err_occ); e(0x0D); eb(uleb(br_exc + 2))
                lget(l_state); gget(g_pyexc_name); e(0x28, 0x02, 0x00); mem_ptr(name_msg_off); lget(l_tmp_a); call(imp_cache["_PyEval_FormatExcCheckArg"])
                e(0x0C); eb(uleb(br_exc + 2)); e(0x0B, 0x0B)
                lget(l_tmp_b); ltee(stk_slots[sp]); call(f_incref)
                if arg & 1:
                    i32c(0); lset(stk_slots[sp + 1])
            elif op == "STORE_GLOBAL":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_globals); lget(l_names); i32c(arg); call(f_tup_get)
                lget(l_tmp_a); call(imp_cache["PyDict_SetItem"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); br_if_neg()
            elif op == "PUSH_NULL":
                i32c(0); lset(stk_slots[sp])
            elif op in ("POP_TOP", "END_FOR"):
                pop_stk(sp - 1); lset(l_tmp_a); emit_decref_if(l_tmp_a)
            elif op == "COPY":
                lget(stk_slots[sp - arg]); ltee(stk_slots[sp])
                e(0x04, VOID); lget(stk_slots[sp]); call(f_incref); e(0x0B)
            elif op == "SWAP":
                lget(stk_slots[sp - 1]); lset(l_tmp_a)
                lget(stk_slots[sp - arg]); lset(stk_slots[sp - 1])
                lget(l_tmp_a); lset(stk_slots[sp - arg])
            elif op == "BINARY_OP":
                pop_stk(sp - 1); lset(l_tmp_b)
                pop_stk(sp - 2); lset(l_tmp_a)
                cname, is_pow = _PY_BINARY_CAPI[arg]
                base_op = arg - NB_INPLACE_OFFSET if arg >= NB_INPLACE_OFFSET else arg
                if base_op in (NB_ADD, NB_SUB, NB_MUL):
                    # Inline PyLong i64 fast-path before generic PyNumber_*!
                    i32c(0); lset(l_tmp_c)
                    lget(l_tmp_a); e(0x28, 0x02, PYOBJECT_OB_TYPE); gget(g_pylong_type); e(0x46)
                    lget(l_tmp_b); e(0x28, 0x02, PYOBJECT_OB_TYPE); gget(g_pylong_type); e(0x46, 0x71)
                    e(0x04, VOID)
                    lget(l_tmp_a); mem_ptr(ov_addr); call(f_long_as); lset(l_i64_a)
                    mem_ptr(ov_addr); e(0x28, 0x02, 0x00, 0x45, 0x04, VOID)
                    lget(l_tmp_b); mem_ptr(ov_addr); call(f_long_as); lset(l_i64_b)
                    mem_ptr(ov_addr); e(0x28, 0x02, 0x00, 0x45, 0x04, VOID)
                    if base_op == NB_ADD:
                        lget(l_i64_a); lget(l_i64_b); e(0x7C); ltee(l_i64_c)
                        lget(l_i64_a); e(0x85); lget(l_i64_c); lget(l_i64_b); e(0x85, 0x83)
                        i64c(0); e(0x59, 0x04, VOID)  # >= 0 => no overflow
                        lget(l_i64_c); call(f_long_from); lset(l_tmp_c)
                        e(0x0B)
                    elif base_op == NB_SUB:
                        lget(l_i64_a); lget(l_i64_b); e(0x7D); ltee(l_i64_c)
                        lget(l_i64_a); e(0x85); lget(l_i64_a); lget(l_i64_b); e(0x85, 0x83)
                        i64c(0); e(0x59, 0x04, VOID)
                        lget(l_i64_c); call(f_long_from); lset(l_tmp_c)
                        e(0x0B)
                    else:  # NB_MUL (safe fast range: |a|,|b| < 2^30)
                        lget(l_i64_a); i64c(1 << 30); e(0x7C); i64c(1 << 31); e(0x54)
                        lget(l_i64_b); i64c(1 << 30); e(0x7C); i64c(1 << 31); e(0x54, 0x71)
                        e(0x04, VOID)
                        lget(l_i64_a); lget(l_i64_b); e(0x7E); call(f_long_from); lset(l_tmp_c)
                        e(0x0B)
                    e(0x0B, 0x0B, 0x0B)
                    # If fast path did not produce result, call generic PyNumber_*
                    lget(l_tmp_c); e(0x45, 0x04, VOID)
                    lget(l_tmp_a); lget(l_tmp_b); call(imp_cache[cname]); lset(l_tmp_c)
                    e(0x0B)
                else:
                    lget(l_tmp_a); lget(l_tmp_b)
                    if is_pow:
                        gget(g_pynone)
                    call(imp_cache[cname]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); ltee(stk_slots[sp - 2]); br_if_null()
            elif op in ("UNARY_NEGATIVE", "UNARY_INVERT"):
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a)
                call(imp_cache["PyNumber_Negative" if op == "UNARY_NEGATIVE" else "PyNumber_Invert"])
                lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); ltee(stk_slots[sp - 1]); br_if_null()
            elif op == "UNARY_NOT":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); call(imp_cache["PyObject_Not"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); br_if_neg()
                lget(l_tmp_b); call(imp_cache["PyBool_FromLong"]); ltee(stk_slots[sp - 1]); br_if_null()
            elif op == "TO_BOOL":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); call(imp_cache["PyObject_IsTrue"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); br_if_neg()
                lget(l_tmp_b); call(imp_cache["PyBool_FromLong"]); ltee(stk_slots[sp - 1]); br_if_null()
            elif op == "COMPARE_OP":
                pop_stk(sp - 1); lset(l_tmp_b)
                pop_stk(sp - 2); lset(l_tmp_a)
                lget(l_tmp_a); lget(l_tmp_b); i32c(arg >> 5)
                call(imp_cache["PyObject_RichCompare"]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); ltee(stk_slots[sp - 2]); br_if_null()
            elif op == "IS_OP":
                pop_stk(sp - 1); lset(l_tmp_b)
                pop_stk(sp - 2); lset(l_tmp_a)
                lget(l_tmp_a); lget(l_tmp_b); e(0x47 if arg else 0x46); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); call(imp_cache["PyBool_FromLong"]); ltee(stk_slots[sp - 2]); br_if_null()
            elif op == "CONTAINS_OP":
                pop_stk(sp - 1); lset(l_tmp_b)  # container
                pop_stk(sp - 2); lset(l_tmp_a)  # item
                lget(l_tmp_b); lget(l_tmp_a); call(imp_cache["PySequence_Contains"]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); br_if_neg()
                lget(l_tmp_c)
                if arg:
                    e(0x45)
                call(imp_cache["PyBool_FromLong"]); ltee(stk_slots[sp - 2]); br_if_null()
            elif op == "LOAD_ATTR":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); lget(l_names); i32c(arg >> 1); call(f_tup_get)
                call(imp_cache["PyObject_GetAttr"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); ltee(stk_slots[sp - 1]); br_if_null()
                if arg & 1:
                    i32c(0); lset(stk_slots[sp])
            elif op == "STORE_ATTR":
                pop_stk(sp - 1); lset(l_tmp_a)  # obj
                pop_stk(sp - 2); lset(l_tmp_b)  # val
                lget(l_tmp_a); lget(l_names); i32c(arg); call(f_tup_get); lget(l_tmp_b)
                call(imp_cache["PyObject_SetAttr"]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); br_if_neg()
            elif op == "BINARY_SUBSCR":
                pop_stk(sp - 1); lset(l_tmp_b)  # key
                pop_stk(sp - 2); lset(l_tmp_a)  # container
                lget(l_tmp_a); lget(l_tmp_b); call(imp_cache["PyObject_GetItem"]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); ltee(stk_slots[sp - 2]); br_if_null()
            elif op == "STORE_SUBSCR":
                pop_stk(sp - 1); lset(l_tmp_c)  # key
                pop_stk(sp - 2); lset(l_tmp_b)  # container
                pop_stk(sp - 3); lset(l_tmp_a)  # val
                lget(l_tmp_b); lget(l_tmp_c); lget(l_tmp_a)
                call(imp_cache["PyObject_SetItem"]); lset(l_tmp_d)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref); lget(l_tmp_c); call(f_decref)
                lget(l_tmp_d); br_if_neg()
            elif op == "BINARY_SLICE":
                pop_stk(sp - 1); lset(l_tmp_c)  # stop
                pop_stk(sp - 2); lset(l_tmp_b)  # start
                pop_stk(sp - 3); lset(l_tmp_a)  # container
                lget(l_tmp_b); lget(l_tmp_c); gget(g_pynone); call(imp_cache["PySlice_New"]); lset(l_tmp_d)
                lget(l_tmp_b); call(f_decref); lget(l_tmp_c); call(f_decref)
                lget(l_tmp_d); e(0x45, 0x04, VOID); lget(l_tmp_a); call(f_decref); e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
                lget(l_tmp_a); lget(l_tmp_d); call(imp_cache["PyObject_GetItem"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_d); call(f_decref)
                lget(l_tmp_b); ltee(stk_slots[sp - 3]); br_if_null()
            elif op == "BUILD_SLICE":
                if arg == 3:
                    pop_stk(sp - 1); lset(l_tmp_c)
                    pop_stk(sp - 2); lset(l_tmp_b)
                    pop_stk(sp - 3); lset(l_tmp_a)
                    lget(l_tmp_a); lget(l_tmp_b); lget(l_tmp_c); call(imp_cache["PySlice_New"]); lset(l_tmp_d)
                    lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref); lget(l_tmp_c); call(f_decref)
                else:
                    pop_stk(sp - 1); lset(l_tmp_b)
                    pop_stk(sp - 2); lset(l_tmp_a)
                    lget(l_tmp_a); lget(l_tmp_b); gget(g_pynone); call(imp_cache["PySlice_New"]); lset(l_tmp_d)
                    lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_d); ltee(stk_slots[sp - arg]); br_if_null()
            elif op == "BUILD_LIST":
                i32c(arg); call(imp_cache["PyList_New"]); ltee(l_tmp_a); br_if_null()
                for k in range(arg):
                    lget(l_tmp_a); i32c(k); pop_stk(sp - arg + k)
                    call(imp_cache["PyList_SetItem"]); e(0x1A)
                lget(l_tmp_a); lset(stk_slots[sp - arg])
            elif op == "BUILD_TUPLE":
                i32c(arg); call(imp_cache["PyTuple_New"]); ltee(l_tmp_a); br_if_null()
                for k in range(arg):
                    lget(l_tmp_a); i32c(k); pop_stk(sp - arg + k)
                    call(imp_cache["PyTuple_SetItem"]); e(0x1A)
                lget(l_tmp_a); lset(stk_slots[sp - arg])
            elif op == "BUILD_STRING":
                i32c(arg); call(imp_cache["PyTuple_New"]); ltee(l_tmp_a); br_if_null()
                for k in range(arg):
                    lget(l_tmp_a); i32c(k); pop_stk(sp - arg + k)
                    call(imp_cache["PyTuple_SetItem"]); e(0x1A)
                mem_ptr(0); i32c(0); call(imp_cache["PyUnicode_FromStringAndSize"]); lset(l_tmp_b)
                lget(l_tmp_b); lget(l_tmp_a); call(imp_cache["PyUnicode_Join"]); lset(l_tmp_c)
                lget(l_tmp_b); call(f_decref); lget(l_tmp_a); call(f_decref)
                lget(l_tmp_c); ltee(stk_slots[sp - arg]); br_if_null()
            elif op == "BUILD_MAP":
                call(imp_cache["PyDict_New"]); ltee(l_tmp_a); br_if_null()
                for k in range(arg):
                    pop_stk(sp - 2 * arg + 2 * k); lset(l_tmp_b)
                    pop_stk(sp - 2 * arg + 2 * k + 1); lset(l_tmp_c)
                    lget(l_tmp_a); lget(l_tmp_b); lget(l_tmp_c)
                    call(imp_cache["PyDict_SetItem"]); lset(l_tmp_d)
                    lget(l_tmp_b); call(f_decref); lget(l_tmp_c); call(f_decref)
                    lget(l_tmp_d); i32c(0); e(0x48, 0x04, VOID)
                    lget(l_tmp_a); call(f_decref); e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
                lget(l_tmp_a); lset(stk_slots[sp - 2 * arg])
            elif op == "BUILD_CONST_KEY_MAP":
                pop_stk(sp - 1); lset(l_tmp_b)  # keys tuple
                call(imp_cache["PyDict_New"]); ltee(l_tmp_a)
                e(0x45, 0x04, VOID); lget(l_tmp_b); call(f_decref); e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
                for k in range(arg):
                    pop_stk(sp - arg - 1 + k); lset(l_tmp_c)
                    lget(l_tmp_a); lget(l_tmp_b); i32c(k); call(f_tup_get); lget(l_tmp_c)
                    call(imp_cache["PyDict_SetItem"]); lset(l_tmp_d)
                    lget(l_tmp_c); call(f_decref)
                    lget(l_tmp_d); i32c(0); e(0x48, 0x04, VOID)
                    lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                    e(0x0C); eb(uleb(br_exc + 1)); e(0x0B)
                lget(l_tmp_b); call(f_decref)
                lget(l_tmp_a); lset(stk_slots[sp - arg - 1])
            elif op == "LIST_APPEND":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(stk_slots[sp - 1 - arg]); lget(l_tmp_a)
                call(imp_cache["PyList_Append"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); br_if_neg()
            elif op == "LIST_EXTEND":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(stk_slots[sp - 1 - arg]); lget(l_tmp_a)
                call(imp_cache["PyList_Extend"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); br_if_neg()
            elif op == "MAP_ADD":
                pop_stk(sp - 1); lset(l_tmp_b)  # value
                pop_stk(sp - 2); lset(l_tmp_a)  # key
                lget(stk_slots[sp - 2 - arg]); lget(l_tmp_a); lget(l_tmp_b)
                call(imp_cache["PyDict_SetItem"]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); br_if_neg()
            elif op == "UNPACK_SEQUENCE":
                pop_stk(sp - 1); lset(l_tmp_a)
                nbytes = ((arg * 4 + 15) >> 4) << 4
                gget(g_sp); ltee(l_sp_save); i32c(nbytes); e(0x6B); ltee(l_tmp_c); gset(g_sp)
                # Writes downwards from the end, so that the first is on top
                lget(l_state); lget(l_tmp_a); i32c(arg); i32c(-1); lget(l_tmp_c); i32c(arg * 4); e(0x6A)
                call(imp_cache["_PyEval_UnpackIterable"]); lset(l_tmp_b)
                lget(l_sp_save); gset(g_sp)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); br_if_null()
                for k in range(arg):
                    field(l_tmp_c, 4 * k); lset(stk_slots[sp - 1 + k])
            elif op == "GET_ITER":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); call(imp_cache["PyObject_GetIter"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); ltee(stk_slots[sp - 1]); br_if_null()
            elif op == "FOR_ITER":
                lget(stk_slots[sp - 1]); call(imp_cache["PyIter_Next"]); ltee(l_tmp_a)
                e(0x45, 0x04, VOID)
                call(f_err_occ); e(0x0D); eb(uleb(br_exc + 1))
                gget(g_pynone); ltee(stk_slots[sp]); call(f_incref)
                emit_jmp(ins.jump_target, extra_d=1)  # type: ignore[arg-type]
                e(0x0B)
                lget(l_tmp_a); lset(stk_slots[sp])
            elif op in ("CALL", "CALL_KW"):
                is_kw = op == "CALL_KW"
                if is_kw:
                    pop_stk(sp - 1); lset(l_tmp_d)  # kwnames tuple
                    base = sp - arg - 3
                else:
                    i32c(0); lset(l_tmp_d)
                    base = sp - arg - 2
                # Allocate (arg + 1) * 4 bytes (16-byte aligned) on Wasm shadow stack
                nbytes = (((arg + 1) * 4 + 15) >> 4) << 4
                gget(g_sp); ltee(l_sp_save); i32c(nbytes); e(0x6B); ltee(l_tmp_c); gset(g_sp)
                pop_stk(base); lset(l_tmp_a)      # callable
                pop_stk(base + 1); lset(l_tmp_b)  # self or NULL
                # Store args into shadow stack; if self != NULL, put self at [0] and args at [1..arg]
                # For CALL_KW, PyObject_Vectorcall takes nargsf = pos_argc (total - len(kwnames))!
                lget(l_tmp_b); e(0x04, VOID)
                lget(l_tmp_c); lget(l_tmp_b); e(0x36, 0x02, 0x00)
                for k in range(arg):
                    lget(l_tmp_c); lget(stk_slots[base + 2 + k]); e(0x36, 0x02); eb(uleb((k + 1) * 4))
                lget(l_tmp_a); lget(l_tmp_c); i32c(arg + 1)
                if is_kw:
                    lget(l_tmp_d); call(imp_cache["PyTuple_Size"]); e(0x6B)
                lget(l_tmp_d)
                call(f_vec_call); lset(l_tmp_c)
                e(0x05)
                for k in range(arg):
                    lget(l_tmp_c); lget(stk_slots[base + 2 + k]); e(0x36, 0x02); eb(uleb(k * 4))
                lget(l_tmp_a); lget(l_tmp_c); i32c(arg)
                if is_kw:
                    lget(l_tmp_d); call(imp_cache["PyTuple_Size"]); e(0x6B)
                lget(l_tmp_d)
                call(f_vec_call); lset(l_tmp_c)
                e(0x0B)
                lget(l_sp_save); gset(g_sp)
                # Decref callable, self (if any), kwnames (if any), and all args
                lget(l_tmp_a); call(f_decref)
                emit_decref_if(l_tmp_b)
                emit_decref_if(l_tmp_d)
                for k in range(arg):
                    pop_stk(base + 2 + k); call(f_decref)
                lget(l_tmp_c); ltee(stk_slots[base]); br_if_null()
            elif op == "FORMAT_SIMPLE":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); i32c(0); call(imp_cache["PyObject_Format"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); ltee(stk_slots[sp - 1]); br_if_null()
            elif op == "FORMAT_WITH_SPEC":
                pop_stk(sp - 1); lset(l_tmp_b)  # spec
                pop_stk(sp - 2); lset(l_tmp_a)  # value
                lget(l_tmp_a); lget(l_tmp_b); call(imp_cache["PyObject_Format"]); lset(l_tmp_c)
                lget(l_tmp_a); call(f_decref); lget(l_tmp_b); call(f_decref)
                lget(l_tmp_c); ltee(stk_slots[sp - 2]); br_if_null()
            elif op == "CONVERT_VALUE":
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a)
                if arg == 1:
                    call(imp_cache["PyObject_Str"])
                elif arg == 2:
                    call(imp_cache["PyObject_Repr"])
                else:
                    call(imp_cache["PyObject_ASCII"])
                lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); ltee(stk_slots[sp - 1]); br_if_null()
            elif op in _UNCOND_JUMPS:
                emit_jmp(ins.jump_target)  # type: ignore[arg-type]
                terminated = True
            elif op in ("POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE"):
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); call(imp_cache["PyObject_IsTrue"]); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); br_if_neg()
                lget(l_tmp_b)
                if op == "POP_JUMP_IF_FALSE":
                    e(0x45)
                e(0x04, VOID)
                emit_jmp(ins.jump_target, extra_d=1)  # type: ignore[arg-type]
                e(0x0B)
            elif op in ("POP_JUMP_IF_NONE", "POP_JUMP_IF_NOT_NONE"):
                pop_stk(sp - 1); lset(l_tmp_a)
                lget(l_tmp_a); gget(g_pynone); e(0x46 if op == "POP_JUMP_IF_NONE" else 0x47); lset(l_tmp_b)
                lget(l_tmp_a); call(f_decref)
                lget(l_tmp_b); e(0x04, VOID)
                emit_jmp(ins.jump_target, extra_d=1)  # type: ignore[arg-type]
                e(0x0B)

        if not terminated:
            if bi + 1 < N:
                i32c(bi + 1); lset(l_pc)
                e(0x0C); eb(uleb(br_dispatch))
            else:
                gget(g_pynone); ltee(l_ret); call(f_incref)
                e(0x0C); eb(uleb(br_exit))

    e(0x0B)  # end loop $dispatch
    e(0x0B)  # end block $exc -> exception path
    # The traceback gets a frame that is at the instruction
    call(f_take_exc); lset(l_tmp_a)
    lget(l_state); lget(l_code); lget(l_globals); i32c(0); call(f_frame); ltee(l_tmp_b)
    e(0x04, VOID)
    field(l_tmp_b, FRAME_FRAME); lget(l_code); i32c(CODE_CODE); e(0x6A); lget(l_at); e(0x6A, 0x36, 0x02); eb(uleb(FRAME_INSTRUCTION))
    e(0x05); call(f_clear); e(0x0B)
    lget(l_tmp_a); call(f_give_exc)
    lget(l_tmp_b); e(0x04, VOID); lget(l_tmp_b); call(f_here); e(0x1A); lget(l_tmp_b); call(f_decref); e(0x0B)
    i32c(0); lset(l_ret)
    e(0x0B)  # end block $exit -> unified cleanup

    for loc in loc_slots:
        emit_decref_if(loc)
    for slot in stk_slots:
        emit_decref_if(slot)
    lget(l_state); field(l_state, TS_RECURSION); i32c(1); e(0x6A, 0x36, 0x02); eb(uleb(TS_RECURSION))
    call(f_leave_rec)
    lget(l_ret)

    m.define_func(widx, _group_locals(w_locals), bytes(wcode))

    # _attach(function) -> whether calls of it come here from now on
    slot = m.add_table_func(widx)
    at = bytearray()
    code_of = bytes([0x20, 1, 0x28, 0x02, 0x00, 0x28, 0x02]) + uleb(FUNC_CODE)

    def data_at(off: int) -> bytes:
        return bytes([0x23]) + uleb(g_mem_base) + bytes([0x41]) + sleb(off) + bytes([0x6A])
    at += data_at(version_off) + bytes([0x10]) + uleb(f_state) + bytes([0x28, 0x02]) + uleb(TS_BREAKER) + bytes([0x41]) + sleb(-256) + bytes([0x71, 0x36, 0x02, 0x00])
    at += bytes([0x02, VOID])
    for n in range(_MAX_CODES):
        here = data_at(codes_off + 4 * n)
        at += here + bytes([0x28, 0x02, 0x00]) + code_of + bytes([0x46, 0x0D, 0])
        at += here + bytes([0x28, 0x02, 0x00, 0x45, 0x04, VOID]) + here + code_of + bytes([0x36, 0x02, 0x00]) + code_of + bytes([0x10]) + uleb(f_incref) + bytes([0x0C, 1, 0x0B])
    at += bytes([0x41, 0, 0x10]) + uleb(f_bool) + bytes([0x0F, 0x0B])
    at += bytes([0x20, 1, 0x28, 0x02, 0x00, 0x23]) + uleb(g_tbl_base) + bytes([0x41]) + sleb(slot) + bytes([0x6A, 0x10]) + uleb(f_set_call)
    at += bytes([0x41, 1, 0x10]) + uleb(f_bool)
    m.define_func(setup_idx, [], bytes(at))

    _emit_pymodule_init(m, mod_name, [], [], setup_idx, pyinit_idx, g_mem_base, g_tbl_base, f_mod_create, setup_name="_attach")
    return m.build(g_mem_base, g_tbl_base), {"name": fn.__name__, "tier": 2, "nlocals": nlocals, "nargs": nargs}


# ---------------------------------------------------------------------------
# Content-addressed disk cache in /tmp/.chronolog-jit/ + Module Loading
# ---------------------------------------------------------------------------

_CACHE_DIR = os.environ.get("CHRONOLOG_JIT_CACHE", "/tmp/.chronolog-jit")
_CACHE_DIR_BROKEN = False
_LOADED_MODULES: dict[str, types.ModuleType] = {}
_STATS: dict[str, Any] = {"compiled": 0, "tier1": 0, "tier2": 0, "cache_hits": 0, "wasm_bytes": 0, "functions": {}}


def _load_or_cache_so(mod_name: str, wasm_bytes: bytes) -> types.ModuleType:
    global _CACHE_DIR_BROKEN
    if _CACHE_DIR_BROKEN:
        raise CompileError("JIT cache directory unavailable")
    try:
        os.makedirs(_CACHE_DIR, exist_ok=True)
        # Named by its content, and written only where it isn't there as it should be (the host has it compiled then)
        so_path = os.path.join(_CACHE_DIR, f"{mod_name}-{hashlib.sha256(wasm_bytes).hexdigest()[:24]}.so")
        try:
            with open(so_path, "rb") as fp:
                there = fp.read() == wasm_bytes
        except FileNotFoundError:
            there = False
        if not there:
            with open(f"{so_path}.{os.getpid()}", "wb") as fp:
                fp.write(wasm_bytes)
            os.replace(f"{so_path}.{os.getpid()}", so_path)
    except OSError as exc:
        _CACHE_DIR_BROKEN = True
        raise CompileError(f"JIT cache unwritable: {exc}") from exc
    loader = importlib.machinery.ExtensionFileLoader(mod_name, so_path)
    spec = importlib.util.spec_from_loader(mod_name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def compile_functions(fns: list[Callable[..., Any]], hints: list[dict[str, str]] | None = None) -> list[Callable[..., Any]]:
    """Compile functions that may call each other in the fast tier, as one module."""
    import chronolog_kernels
    given = hints or [{} for _ in fns]
    chronolog_kernels.compile_kernels(fns, [chronolog_kernels.guess(fn, hint) for fn, hint in zip(fns, given)])
    return fns


def _compile_general(fn: types.FunctionType) -> None:
    code = fn.__code__
    # What the compiled function has in it; everything else it takes from the function it is called for
    said = (code.co_code, code.co_varnames, code.co_freevars, code.co_argcount, code.co_flags, list(code.co_lines()), len(code.co_names) and _FRAME_USERS & set(code.co_names))
    key = hashlib.sha256(repr(said).encode()).hexdigest()[:24]
    mod = _LOADED_MODULES.get(key)
    if mod is not None:
        _STATS["cache_hits"] += 1
    else:
        wasm_bytes, info = _build_tier2_wasm("_cjit2", fn)
        mod = _LOADED_MODULES[key] = _load_or_cache_so("_cjit2", wasm_bytes)
        _STATS["compiled"] += 1
        _STATS["tier2"] += 1
        _STATS["wasm_bytes"] += len(wasm_bytes)
        _STATS["functions"][fn.__qualname__] = info
    if not mod._attach(fn):  # type: ignore[attr-defined]
        raise CompileError("Tier 2: too many functions of the same code")


def compile_fn(fn: Callable[..., Any], types_hint: dict[str, str] | None = None) -> Callable[..., Any]:
    """Compile a function, in the fast tier where it can. It stays the same object; CompileError leaves it as it is."""
    if not isinstance(fn, types.FunctionType):
        raise CompileError("not a Python function")
    try:
        compile_functions([fn], [types_hint or {}])
    except CompileError:
        _compile_general(fn)
    return fn


def jit(fn: Callable[..., Any] | None = None, *, types: dict[str, str] | None = None) -> Any:
    """Decorator: compiles a function, for the types its annotations, `types` or its code say."""
    def wrap(target: Callable[..., Any]) -> Callable[..., Any]:
        return compile_fn(target, types)
    return wrap(fn) if fn is not None else wrap


def compile_module(ns: dict[str, Any]) -> list[str]:
    """Compile the public functions in `ns`: together where they are for the fast tier, since they may call each other. Returns the names."""
    import chronolog_kernels
    fast: dict[str, types.FunctionType] = {}
    names: list[str] = []
    functions = {name: value for name, value in ns.items() if isinstance(value, types.FunctionType) and not name.startswith("_")}
    for name, fn in functions.items():
        try:
            chronolog_kernels.analyse([fn], [chronolog_kernels.guess(fn, {})])
            fast[name] = fn
        except CompileError:
            pass
    try:
        if fast:
            compile_functions(list(fast.values()))
            names += fast
    except CompileError:
        pass
    for name, fn in functions.items():
        if name not in names:
            try:
                compile_fn(fn)
                names.append(name)
            except CompileError:
                pass
    return names


def stats() -> dict[str, Any]:
    """What was compiled, and `runs`, how many calls of the fast tier ran to their end."""
    kernels = sys.modules.get("chronolog_kernels")
    return {**_STATS, "runs": kernels.runs() if kernels is not None else 0}


# ---------------------------------------------------------------------------
# Compiling by itself: chronolog_hot finds the functions
# ---------------------------------------------------------------------------

def find_function(code: types.CodeType, frame: types.FrameType) -> types.FunctionType | None:
    """The function whose call `frame` is: a global one, or one of a class. None for one that is elsewhere."""
    thing: Any = frame.f_globals.get(code.co_qualname.partition(".")[0])
    for name in code.co_qualname.split(".")[1:]:
        thing = thing.__dict__.get(name) if isinstance(thing, type) else None
    if isinstance(thing, (staticmethod, classmethod)):
        thing = thing.__func__
    return thing if isinstance(thing, types.FunctionType) and thing.__code__ is code else None


def tier_up(code: types.CodeType, frame: types.FrameType) -> bool:
    """Compile the function that `frame` calls, for the types of its arguments now. Later calls run it."""
    fn = find_function(code, frame) if _STATS["compiled"] < _MAX_UNASKED else None
    if fn is None or sys.gettrace() is not None or sys.getprofile() is not None:
        return False
    import chronolog_kernels
    kinds: list[str] = []
    for name in code.co_varnames[: code.co_argcount]:
        kind = TY_NONE if frame.f_locals[name] is None else _runtime_val_to_type(frame.f_locals[name])
        if kind is None:
            return False
        kinds.append(chronolog_kernels.SCALARS.get(kind, kind))
    try:
        chronolog_kernels.compile_kernels([fn], [kinds])
    except CompileError:
        return False
    return True


def run_file(path: str, argv: list[str] | None = None) -> dict[str, Any]:
    """Execute a Python script with auto-JIT enabled."""
    with open(path, "r", encoding="utf-8") as fp:
        source = fp.read()
    ns: dict[str, Any] = {"__name__": "__main__", "__file__": path}
    old_argv = sys.argv
    if argv is not None:
        sys.argv = argv
    try:
        enable()
        exec(compile(source, path, "exec"), ns)
    finally:
        sys.argv = old_argv
    return ns


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.stderr.write("usage: python3 -m chronolog_jit <script.py> [args...]\n")
        sys.exit(2)
    run_file(sys.argv[1], sys.argv[1:])
