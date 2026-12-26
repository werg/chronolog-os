# SPDX-License-Identifier: MIT
"""
chronolog_kernels: the fast tier of chronolog_jit. It compiles Python functions that calculate with
numbers, and with arrays and lists of numbers, to WebAssembly.

A compiled function does what the interpreter does: the same value, of the same type, the same
exception with the same traceback, the same changes to its arguments. Only the identity of an equal
number (`is`) can differ. What makes it so:

- The function object stays. Only its vectorcall changes (`PyFunction_SetVectorcall`), so its code,
  defaults, signature and name, `inspect`, pickling and methods are as before.
- A kernel is made for the types of its arguments, and looked up names (`range`, `len`, `math.sqrt`, a
  global number) are guarded. Where the guards don't hold the interpreter runs the call.
- Whatever a kernel can't do as Python does (a result beyond 64 bits, an index out of range, a
  division by zero, an unbound variable) ends it: what it stored is undone and the interpreter runs
  the call from its start, and raises what there is to raise.
- A variable that is an int here and a float there, or None, or unbound, carries its type along.
- Under a tracer, profiler or debugger, or where a function falls back again and again, it goes back
  to the interpreter for good. Long loops look for signals and waiting threads.

The layouts read here are those of CPython 3.13 on wasm32 (Include/cpython); `_check` compares two of
them with the running interpreter before anything is compiled.
"""

from __future__ import annotations

import array
import builtins
import dis
import hashlib
import math
import sys
import types
from typing import Any, Callable

import chronolog_jit as jit
from chronolog_jit import F64, I32, I64, VOID, CompileError, WasmSideModule, f64_bytes, sleb, uleb

# Types of numbers, one letter each: f float, i int, b bool, n None, u unbound. Several letters: known
# only while it runs, where a tag says which. Sequences have their names in chronolog_jit (TY_*).
TAGS = {"f": 0, "i": 1, "b": 2, "n": 3, "u": 4}
SCALARS = {jit.TY_INT: "i", jit.TY_FLOAT: "f", jit.TY_BOOL: "b", jit.TY_NONE: "n"}
NAMES = {letter: name for name, letter in SCALARS.items()}
RAW = {jit.TY_BYTEARRAY: 1, jit.TY_BYTES: 1, jit.TY_BUF_U8: 1, jit.TY_BUF_I32: 4, jit.TY_BUF_I64: 8, jit.TY_BUF_F64: 8}
BUFFERS = {jit.TY_BUF_U8: "B", jit.TY_BUF_I32: "i", jit.TY_BUF_I64: "q", jit.TY_BUF_F64: "d"}
LISTS = (jit.TY_LIST_INT, jit.TY_LIST_FLOAT)

MAX_DEPTH = 900  # nested calls of a kernel; a deeper recursion is the interpreter's
MAX_BLOCKS = 256
MAX_CODES = 8  # functions made of equal code that share a kernel
POLL_EVERY = 1 << 16
LONG_POLLS = 64  # polls with a thread waiting after which a kernel with sequences gives way
FALLBACK_COST, FALLBACK_LIMIT = 16, 128

# struct offsets
OB_TYPE, OB_SIZE = 4, 8
LIST_ITEMS, TUPLE_ITEMS, BYTES_ITEMS, FLOAT_VALUE, LONG_TAG, LONG_DIGIT, DICT_VERSION = 12, 12, 16, 8, 8, 12, 16
FN_GLOBALS, FN_BUILTINS, FN_CODE, FN_DEFAULTS = 8, 12, 24, 28
TS_BREAKER, TS_RECURSION, TS_RECURSION_LIMIT, TS_PROFILE, TS_TRACE = 12, 28, 32, 56, 60
BUF_LEN, BUF_NDIM, BUF_FORMAT = 8, 20, 24
PYBUF_FORMAT_ND, PYBUF_WRITABLE = 12, 1

BUILTINS = ("range", "len", "int", "float", "bool", "abs", "min", "max")
MATH_ONE = ("sin", "cos", "exp", "log", "sqrt", "fabs", "floor", "ceil", "trunc")

_JUMPS = ("JUMP_FORWARD", "JUMP_BACKWARD", "JUMP_BACKWARD_NO_INTERRUPT")
_BRANCHES = ("POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE", "POP_JUMP_IF_NONE", "POP_JUMP_IF_NOT_NONE")
_OPS = frozenset(_JUMPS + _BRANCHES + (
    "RESUME", "NOP", "EXTENDED_ARG", "LOAD_CONST", "RETURN_CONST", "RETURN_VALUE", "LOAD_FAST", "LOAD_FAST_CHECK", "LOAD_FAST_LOAD_FAST",
    "STORE_FAST", "STORE_FAST_STORE_FAST", "STORE_FAST_LOAD_FAST", "LOAD_GLOBAL", "PUSH_NULL", "LOAD_ATTR", "CALL", "GET_ITER",
    "FOR_ITER", "END_FOR", "POP_TOP", "COPY", "SWAP", "BINARY_OP", "UNARY_NEGATIVE", "UNARY_INVERT", "UNARY_NOT", "TO_BOOL",
    "COMPARE_OP", "IS_OP", "BINARY_SUBSCR", "STORE_SUBSCR",
))


# ---------------------------------------------------------------------------
# Assembler
# ---------------------------------------------------------------------------

def _named(**ops: int) -> dict[str, bytes]:
    return {name: bytes([op]) for name, op in ops.items()}


OPS = _named(
    drop=0x1A, select=0x1B, ret=0x0F,
    eqz=0x45, eq=0x46, ne=0x47, lt_s=0x48, lt_u=0x49, gt_s=0x4A, gt_u=0x4B, le_s=0x4C, ge_u=0x4F, ge_s=0x4E,
    leqz=0x50, leq=0x51, lne=0x52, llt=0x53, llt_u=0x54, lgt=0x55, lgt_u=0x56, lle=0x57, lge=0x59, lge_u=0x5A,
    deq=0x61, dne=0x62, dlt=0x63, dgt=0x64, dle=0x65, dge=0x66,
    add=0x6A, sub=0x6B, mul=0x6C, and_=0x71, or_=0x72, shl=0x74, shr_u=0x76,
    ladd=0x7C, lsub=0x7D, lmul=0x7E, ldiv=0x7F, ldiv_u=0x80, lrem=0x81, land=0x83, lor=0x84, lxor=0x85, lshl=0x86, lshr=0x87,
    dabs=0x99, dneg=0x9A, dceil=0x9B, dfloor=0x9C, dtrunc=0x9D, dsqrt=0x9F, dadd=0xA0, dsub=0xA1, dmul=0xA2, ddiv=0xA3, dcopysign=0xA6,
    wrap=0xA7, extend=0xAC, extend_u=0xAD, trunc=0xB0, convert=0xB9, bits=0xBD, from_bits=0xBF,
)
MEMORY = {"load": 0x28, "lload": 0x29, "dload": 0x2B, "load8": 0x2D, "lload8": 0x31, "lload32": 0x34, "store": 0x36, "lstore": 0x37, "dstore": 0x39, "lstore8": 0x3C, "lstore32": 0x3E}


class Asm:
    """The body of one function. Blocks are named by the depth they were opened at, so a branch needs no counting."""

    def __init__(self, params: int) -> None:
        self.code, self.params, self.locals, self.depth = bytearray(), params, [], 0
        self.free: dict[int, list[int]] = {}

    def local(self, kind: int) -> int:
        self.locals.append(kind)
        return self.params + len(self.locals) - 1

    def ops(self, names: str) -> None:
        for name in names.split():
            self.code += OPS[name]

    def get(self, *locals_: int) -> None:
        for local in locals_:
            self.code += b"\x20" + uleb(local)

    def set(self, local: int) -> None: self.code += b"\x21" + uleb(local)
    def tee(self, local: int) -> None: self.code += b"\x22" + uleb(local)
    def gget(self, index: int) -> None: self.code += b"\x23" + uleb(index)
    def gset(self, index: int) -> None: self.code += b"\x24" + uleb(index)
    def i32(self, value: int) -> None: self.code += b"\x41" + sleb(value)
    def i64(self, value: int) -> None: self.code += b"\x42" + sleb(value)
    def f64(self, value: float) -> None: self.code += b"\x44" + f64_bytes(value)
    def call(self, index: int) -> None: self.code += b"\x10" + uleb(index)
    def mem(self, op: str, offset: int = 0) -> None: self.code += bytes([MEMORY[op], 0]) + uleb(offset)

    def _open(self, op: int, kind: int) -> int:
        self.code += bytes([op, kind])
        self.depth += 1
        return self.depth

    def block(self, kind: int = VOID) -> int: return self._open(0x02, kind)
    def loop(self) -> int: return self._open(0x03, VOID)
    def if_(self, kind: int = VOID) -> int: return self._open(0x04, kind)
    def else_(self) -> None: self.code += b"\x05"

    def end(self) -> None:
        self.code += b"\x0b"
        self.depth -= 1

    def br(self, label: int) -> None: self.code += b"\x0c" + uleb(self.depth - label)
    def br_if(self, label: int) -> None: self.code += b"\x0d" + uleb(self.depth - label)


class NoAsm:
    """Takes what `Asm` takes and writes nothing: the first passes over a function only find its types."""
    depth = 0

    def local(self, _kind: int) -> int: return 0
    def _nothing(self, *_args: Any) -> int: return 0
    ops = get = set = tee = gget = gset = i32 = i64 = f64 = call = mem = block = loop = if_ = else_ = end = br = br_if = _nothing


# ---------------------------------------------------------------------------
# One function: its types, then its kernel
# ---------------------------------------------------------------------------

def _join(a: str, b: str) -> str:
    return a if a == b else "".join(sorted(set(a + b)))


class Stop(Exception):
    """The path ends here: a call whose result isn't known yet, or an instruction that always raises."""


class Kernel:
    """
    What is on the stack while compiling: ("V", type, place) a number, whose place is a stack slot ("s", depth), a
    variable ("v", index), a temporary ("t", {part: local}) or a constant ("c", value); ("S", parameter) a sequence;
    ("R", slot, step) a range; ("B", name) a builtin; ("M",) math; ("F", name) of math; ("K", index) a compiled function; ("0",) NULL.
    A number has up to three parts: "I" its int or bool, "F" its float (an int's too, where both occur), "T" its tag.
    """

    def __init__(self, fn: types.FunctionType, params: list[str], group: list[types.FunctionType]) -> None:
        code = fn.__code__
        if code.co_freevars or code.co_cellvars or code.co_kwonlyargcount or code.co_flags & 0x2AC or code.co_exceptiontable:
            raise CompileError("closures, generators, * parameters and try stay in the interpreter")
        self.fn, self.code, self.params, self.group = fn, code, params, group
        self.insns = [ins for ins in dis.get_instructions(code)]
        for ins in self.insns:
            if ins.opname not in _OPS:
                raise CompileError(f"{ins.opname} stays in the interpreter")
        self.ret = ""  # the letters returned so far
        self.guards: dict[tuple[str, str], Any] = {}
        self.stores: set[int] = set()  # parameters stored into
        self.calls = False
        self._blocks()
        self._liveness()
        self.pins: dict[int, Any] = {}
        self.states: dict[int, Any] = {}

    # -- blocks ---------------------------------------------------------------

    def _blocks(self) -> None:
        insns = self.insns
        at = {ins.offset: i for i, ins in enumerate(insns)}
        starts = {0}
        for i, ins in enumerate(insns):
            if ins.opname in _JUMPS or ins.opname in _BRANCHES or ins.opname == "FOR_ITER":
                starts |= {at[ins.jump_target], i + 1}
            elif ins.opname.startswith("RETURN"):
                starts.add(i + 1)
        order = sorted(s for s in starts if s < len(insns))
        if len(order) > MAX_BLOCKS:
            raise CompileError("too many basic blocks")
        self.blocks = list(zip(order, order[1:] + [len(insns)]))
        self.block_at = {start: n for n, start in enumerate(order)}
        self.jumps: list[int | None] = []
        self.falls: list[bool] = []
        for start, end in self.blocks:
            last = insns[end - 1]
            target = last.opname in _JUMPS or last.opname in _BRANCHES or last.opname == "FOR_ITER"
            self.jumps.append(self.block_at[at[last.jump_target]] if target else None)
            self.falls.append(last.opname not in _JUMPS and not last.opname.startswith("RETURN"))
        self.headers = {t for n, t in enumerate(self.jumps) if t is not None and t <= n}

    def _liveness(self) -> None:
        reads: list[set[int]] = []
        writes: list[set[int]] = []
        for start, end in self.blocks:
            read: set[int] = set()
            write: set[int] = set()
            for ins in self.insns[start:end]:
                op, arg = ins.opname, ins.arg or 0
                pair = {"LOAD_FAST": ((0, arg),), "LOAD_FAST_CHECK": ((0, arg),), "STORE_FAST": ((1, arg),), "LOAD_FAST_LOAD_FAST": ((0, arg >> 4), (0, arg & 15)),
                        "STORE_FAST_STORE_FAST": ((1, arg >> 4), (1, arg & 15)), "STORE_FAST_LOAD_FAST": ((1, arg >> 4), (0, arg & 15))}.get(op, ())
                for stored, v in pair:
                    if stored:
                        write.add(v)
                    elif v not in write:
                        read.add(v)
            reads.append(read)
            writes.append(write)
        self.live = [set(r) for r in reads]
        changed = True
        while changed:
            changed = False
            for n in range(len(self.blocks) - 1, -1, -1):
                out: set[int] = set()
                if self.jumps[n] is not None:
                    out |= self.live[self.jumps[n]]
                if self.falls[n] and n + 1 < len(self.blocks):
                    out |= self.live[n + 1]
                now = reads[n] | (out - writes[n])
                if now != self.live[n]:
                    self.live[n], changed = now, True

    # -- types ----------------------------------------------------------------

    def analyse(self) -> bool:
        """Find the types at the start of every block. Whether something new was found out about what it returns."""
        before = self.ret
        self.a: Any = NoAsm()
        self.lib: Any = None
        for _ in range(24):
            ret, self.changed = self.ret, False
            self.states = dict(self.pins)
            self._start()
            for n in range(len(self.blocks)):
                if n in self.states:
                    if n in self.headers:
                        self.pins[n] = self.states[n]
                    self._block(n)
            if not self.changed and ret == self.ret:
                return before != self.ret
        raise CompileError("types don't settle")

    def _start(self) -> None:
        count = self.code.co_argcount
        variables = [("S", v) if self.params[v] in jit.SEQ_TYPES else ("V", self.params[v]) if v < count else ("V", "u") for v in range(count)]
        variables += [("V", "u")] * (self.code.co_nlocals - count)
        self.states[0] = self._merge(self.states.get(0), ([], variables), 0)

    def _merge(self, old: Any, new: Any, block: int) -> Any:
        stack, variables = new
        live = self.live[block]
        stack = [("V", item[1], ("s", d)) if item[0] == "V" else item for d, item in enumerate(stack)]
        variables = [item if v in live else ("V", "u") for v, item in enumerate(variables)]
        if old is None:
            return stack, variables
        if len(old[0]) != len(stack):
            raise CompileError("stack depths differ")

        def one(a: Any, b: Any) -> Any:
            if a == b:
                return a
            if a[0] != "V" or b[0] != "V":
                raise CompileError(f"{a[0]} or {b[0]}, depending on the path")
            return ("V", _join(a[1], b[1]), *a[2:])
        return [one(a, b) for a, b in zip(old[0], stack)], [one(a, b) for a, b in zip(old[1], variables)]

    # -- numbers and where they are -------------------------------------------

    def slot(self, part: str, place: tuple[Any, ...]) -> int:
        if place[0] == "t":
            return place[1][part]
        key = (part, place)
        local = self.slots.get(key)
        if local is None:
            local = self.slots[key] = self.a.local({"I": I64, "F": F64, "T": I32}[part])
        return local

    def temp(self, name: str, kind: int) -> int:
        local = self.slots.get((name, kind))
        if local is None:
            local = self.slots[(name, kind)] = self.a.local(kind)
        return local

    @staticmethod
    def parts(kind: str) -> str:
        return ("I" if "i" in kind or "b" in kind else "") + ("F" if "f" in kind else "") + ("T" if len(kind) > 1 else "")

    def read(self, item: Any, part: str) -> None:
        """Put one part of a number on the Wasm stack."""
        _, kind, place = item
        a = self.a
        if place[0] == "c":
            value = place[1]
            if part == "T":
                a.i32(TAGS[kind])
            elif part == "F":
                a.f64(float(value))
            else:
                a.i64(int(value))
        elif part == "T" and len(kind) == 1:
            a.i32(TAGS[kind])
        elif part == "F" and "f" not in kind:
            a.get(self.slot("I", place))
            a.ops("convert")
        else:
            a.get(self.slot(part, place))

    def put(self, item: Any, place: tuple[Any, ...], kind: str) -> None:
        """Make `place` hold the number `item` in the form of `kind`, which has its letters and perhaps more."""
        _, have, where = item
        if have == "u" or kind == "u":
            if kind != "u" and len(kind) > 1:
                self.a.i32(TAGS["u"])
                self.a.set(self.slot("T", place))
            return
        for part in self.parts(kind):
            if part in "IF" and have == "n" or part == "I" and not set(have) & {"i", "b"}:
                continue
            if where == place and part in self.parts(have):
                continue
            self.read(item, part)
            self.a.set(self.slot(part, place))

    def claim(self, place: tuple[Any, ...]) -> None:
        """`place` is about to be written: what still stands on the stack as being there moves to a temporary."""
        for d, item in enumerate(self.stack):
            if item[0] == "V" and item[2] == place:
                home = ("t", {part: self.a.local({"I": I64, "F": F64, "T": I32}[part]) for part in self.parts(item[1])})
                for part in self.parts(item[1]):
                    self.read(item, part)
                    self.a.set(home[1][part])
                self.stack[d] = ("V", item[1], home)

    def push(self, kind: str) -> None:
        """What is on the Wasm stack, a number of one type, is the next item."""
        place = ("s", len(self.stack))
        self.claim(place)
        self.a.set(self.slot("F" if kind == "f" else "I", place))
        self.stack.append(("V", kind, place))

    def push_const(self, value: Any) -> None:
        kind = "b" if type(value) is bool else "i" if type(value) is int else "f" if type(value) is float else "n" if value is None else None
        if kind is None or kind == "i" and not -(1 << 63) <= value < 1 << 63:
            raise CompileError(f"constant {type(value).__name__}")
        self.stack.append(("V", kind, ("c", value)))

    def pop(self) -> Any:
        item = self.stack.pop()
        if item[0] != "V":
            raise CompileError("a sequence, range or function used as a number")
        return item

    def give_up_if(self) -> None:
        """Bail out where the Wasm stack's top says so."""
        self.a.br_if(self.bail)

    def always_raises(self) -> None:
        self.a.br(self.bail)
        raise Stop

    def without(self, item: Any, letter: str) -> Any:
        """`item` where it isn't None (or unbound); bail out where it is."""
        _, kind, place = item
        if letter not in kind:
            return item
        if kind == letter:
            self.always_raises()
        self.read(item, "T")
        self.a.i32(TAGS[letter])
        self.a.ops("eq")
        self.give_up_if()
        return ("V", kind.replace(letter, ""), place)

    def one_type(self, item: Any) -> Any:
        """`item` as a number of one type ("i" also for bool), the likelier one, bailing out for the other."""
        item = self.without(item, "n")
        _, kind, place = item
        if kind == "b" or "f" not in kind:
            return ("V", "i", place if place[0] != "c" else ("c", int(place[1])))
        if kind != "f":
            self.read(item, "T")
            self.give_up_if()
        return ("V", "f", place)

    def as_int(self, item: Any) -> Any:
        """`item` where it is an int or a bool; bail out where it isn't."""
        item = self.without(self.without(item, "n"), "f")
        return ("V", "i", item[2] if item[2][0] != "c" else ("c", int(item[2][1])))

    def exact_float(self, item: Any) -> None:
        """A number as a float, bailing out for an int that no float is equal to."""
        kind = item[1]
        if "i" in kind and item[2][0] != "c":
            a = self.a
            self.read(item, "I")
            a.i64(1 << 53)
            a.ops("ladd")
            a.i64(1 << 54)
            a.ops("lgt_u")
            if "f" in kind:
                self.read(item, "T")
                a.i32(TAGS["i"])
                a.ops("eq and_")
            self.give_up_if()
        elif "i" in kind and abs(item[2][1]) > 1 << 53:
            raise CompileError("a large int beside a float")
        self.read(item, "F")

    # -- arithmetic -----------------------------------------------------------

    def binary(self, arg: int, left: Any, right: Any) -> None:
        a, op = self.a, arg - 13 if arg >= 13 else arg
        for item in (left, right):
            if item[1] == "n":
                self.always_raises()
        if op == jit.NB_MATMUL:
            self.always_raises()
        left, right = self.without(left, "n"), self.without(right, "n")
        kinds = left[1], right[1]
        x, y = self.temp("x", F64), self.temp("y", F64)
        if op in (jit.NB_AND, jit.NB_OR, jit.NB_XOR, jit.NB_LSHIFT, jit.NB_RSHIFT):
            if "f" in kinds:
                self.always_raises()
            out = "b" if kinds == ("b", "b") and op not in (jit.NB_LSHIFT, jit.NB_RSHIFT) else "i"
            for item in (left, right):
                if len(item[1]) > 1:
                    self.read(item, "T")
                    a.i32(TAGS["i"])
                    a.ops("ne")
                    self.give_up_if()
            self.read(left, "I")
            self.read(right, "I")
            if op == jit.NB_LSHIFT:
                self.shift_left()
            elif op == jit.NB_RSHIFT:
                self.shift_right()
            else:
                a.ops({jit.NB_AND: "land", jit.NB_OR: "lor", jit.NB_XOR: "lxor"}[op])
            return self.push(out)
        if op == jit.NB_TRUEDIV:
            both = "f" not in kinds
            for item, local in ((left, x), (right, y)):
                self.exact_float(item) if both else self.read(item, "F")
                a.set(local)
            a.get(y)
            a.f64(0.0)
            a.ops("deq")
            self.give_up_if()
            a.get(x, y)
            a.ops("ddiv")
            return self.push("f")
        if "f" not in kinds and "f" in kinds[0] + kinds[1]:
            if op in (jit.NB_ADD, jit.NB_SUB, jit.NB_MUL):
                return self.either(op, left, right)
            left, right = (self.one_type(item) if "f" in item[1] else item for item in (left, right))
            kinds = left[1], right[1]
        if "f" in kinds:
            self.read(left, "F")
            self.read(right, "F")
            self.float_op(op)
            return self.push("f")
        self.read(left, "I")
        self.read(right, "I")
        self.int_op(op)
        self.push("i")

    def either(self, op: int, left: Any, right: Any) -> None:
        """+, - or * where only the tags say whether it is one of ints or of floats."""
        a, place = self.a, ("s", len(self.stack))
        self.claim(place)
        self.read(left, "T")
        a.i32(0)
        a.ops("ne")
        self.read(right, "T")
        a.i32(0)
        a.ops("ne and_")
        a.if_()
        self.read(left, "I")
        self.read(right, "I")
        self.int_op(op)
        a.tee(self.slot("I", place))
        a.ops("convert")
        a.set(self.slot("F", place))
        a.i32(TAGS["i"])
        a.set(self.slot("T", place))
        a.else_()
        self.read(left, "F")
        self.read(right, "F")
        self.float_op(op)
        a.set(self.slot("F", place))
        a.i32(TAGS["f"])
        a.set(self.slot("T", place))
        a.end()
        self.stack.append(("V", "fi", place))

    def shift_left(self) -> None:
        a, x, n, r = self.a, self.temp("p", I64), self.temp("q", I64), self.temp("r", I64)
        a.set(n)
        a.set(x)
        a.get(n)
        a.i64(62)
        a.ops("lgt_u")
        self.give_up_if()
        a.get(x, n)
        a.ops("lshl")
        a.tee(r)
        a.get(n)
        a.ops("lshr")
        a.get(x)
        a.ops("lne")
        self.give_up_if()
        a.get(r)

    def shift_right(self) -> None:
        a, n = self.a, self.temp("q", I64)
        a.tee(n)
        a.i64(0)
        a.ops("llt")
        self.give_up_if()
        a.i64(63)
        a.get(n, n)
        a.i64(63)
        a.ops("lgt select lshr")

    def int_op(self, op: int) -> None:
        a, x, y, r = self.a, self.temp("p", I64), self.temp("q", I64), self.temp("r", I64)
        a.set(y)
        a.set(x)
        if op in (jit.NB_ADD, jit.NB_SUB):
            a.get(x, y)
            a.ops("ladd" if op == jit.NB_ADD else "lsub")
            a.tee(r)
            a.get(x)
            a.ops("lxor")
            a.get(r if op == jit.NB_ADD else x, y)
            a.ops("lxor land")
            a.i64(0)
            a.ops("llt")
            self.give_up_if()
            a.get(r)
        elif op == jit.NB_MUL:
            self.times(x, y)
        elif op == jit.NB_FLOORDIV:
            a.get(y)
            a.ops("leqz")
            a.get(x)
            a.i64(-(1 << 63))
            a.ops("leq")
            a.get(y)
            a.i64(-1)
            a.ops("leq and_ or_")
            self.give_up_if()
            a.get(x, y)
            a.ops("ldiv")
            a.tee(r)
            a.get(r, y)
            a.ops("lmul")
            a.get(x)
            a.ops("lne")
            a.get(x, y)
            a.ops("lxor")
            a.i64(0)
            a.ops("llt and_ extend_u lsub")
        elif op == jit.NB_REM:
            a.get(y)
            a.ops("leqz")
            self.give_up_if()
            a.get(x, y)
            a.ops("lrem")
            a.tee(r)
            a.get(y)
            a.i64(0)
            a.get(r)
            a.i64(0)
            a.ops("lne")
            a.get(r, y)
            a.ops("lxor")
            a.i64(0)
            a.ops("llt and_ select ladd")
        elif op == jit.NB_POW:
            power = self.temp("w", I64)
            a.get(y)
            a.i64(0)
            a.ops("llt")
            self.give_up_if()
            a.i64(1)
            a.set(power)
            base, exponent = self.temp("base", I64), self.temp("exponent", I64)
            a.get(x)
            a.set(base)
            a.get(y)
            a.set(exponent)
            done = a.block()
            again = a.loop()
            a.get(exponent)
            a.i64(1)
            a.ops("land wrap")
            a.if_()
            a.get(power)
            a.set(x)
            a.get(base)
            a.set(y)
            self.times(x, y)
            a.set(power)
            a.end()
            a.get(exponent)
            a.i64(1)
            a.ops("lshr")
            a.tee(exponent)
            a.ops("leqz")
            a.br_if(done)
            a.get(base)
            a.tee(x)
            a.set(y)
            self.times(x, y)
            a.set(base)
            a.br(again)
            a.end()
            a.end()
            a.get(power)
        else:
            raise CompileError(f"operator {op}")

    def times(self, x: int, y: int) -> None:
        a, r = self.a, self.temp("r", I64)
        a.get(x, y)
        a.ops("lmul")
        a.set(r)
        # Two numbers of 32 bits can't overflow; others are divided back
        a.get(x)
        a.i64(1 << 31)
        a.ops("ladd")
        a.get(y)
        a.i64(1 << 31)
        a.ops("ladd lor")
        a.i64((1 << 32) - 1)
        a.ops("lgt_u")
        a.if_()
        a.get(x)
        a.ops("leqz eqz")
        a.if_()
        a.get(x)
        a.i64(-1)
        a.ops("leq")
        a.get(y)
        a.i64(-(1 << 63))
        a.ops("leq and_")
        self.give_up_if()
        a.get(r, x)
        a.ops("ldiv")
        a.get(y)
        a.ops("lne")
        self.give_up_if()
        a.end()
        a.end()
        a.get(r)

    def float_op(self, op: int) -> None:
        a, x, y, r, q = self.a, self.temp("x", F64), self.temp("y", F64), self.temp("z", F64), self.temp("quotient", F64)
        if op in (jit.NB_ADD, jit.NB_SUB, jit.NB_MUL):
            return a.ops({jit.NB_ADD: "dadd", jit.NB_SUB: "dsub", jit.NB_MUL: "dmul"}[op])
        a.set(y)
        a.set(x)
        if op == jit.NB_POW:
            return self.power(x, y)
        if op not in (jit.NB_REM, jit.NB_FLOORDIV):
            raise CompileError(f"operator {op}")
        # float_rem and _float_div_mod of Objects/floatobject.c
        a.get(y)
        a.f64(0.0)
        a.ops("deq")
        self.give_up_if()
        a.get(x, y)
        a.call(self.imported("fmod"))
        a.set(r)
        a.get(x, r)
        a.ops("dsub")
        a.get(y)
        a.ops("ddiv")
        a.set(q)
        a.get(r)
        a.f64(0.0)
        a.ops("dne")
        a.if_()
        a.get(y)
        a.f64(0.0)
        a.ops("dlt")
        a.get(r)
        a.f64(0.0)
        a.ops("dlt ne")
        a.if_()
        a.get(r, y)
        a.ops("dadd")
        a.set(r)
        a.get(q)
        a.f64(1.0)
        a.ops("dsub")
        a.set(q)
        a.end()
        a.else_()
        a.get(r, y)
        a.ops("dcopysign")
        a.set(r)
        a.end()
        if op == jit.NB_REM:
            return a.get(r)
        a.get(q)
        a.f64(0.0)
        a.ops("dne")
        a.if_(F64)
        a.get(q)
        a.ops("dfloor")
        a.tee(r)
        a.f64(1.0)
        a.ops("dadd")
        a.get(r)
        a.get(q, r)
        a.ops("dsub")
        a.f64(0.5)
        a.ops("dgt select")
        a.else_()
        a.f64(0.0)
        a.get(x, y)
        a.ops("ddiv dcopysign")
        a.end()

    def finite(self, *locals_: int) -> None:
        """Bail out unless they are finite."""
        for local in locals_:
            self.a.get(local, local)
            self.a.ops("dsub")
            self.a.f64(0.0)
            self.a.ops("dne")
            self.give_up_if()

    def power(self, x: int, y: int) -> None:
        """Python has rules of its own for infinities, a zero base and complex results, and raises for an overflow."""
        a, r = self.a, self.temp("z", F64)
        self.finite(x, y)
        a.get(x, y)
        a.call(self.imported("pow"))
        a.set(r)
        self.finite(r)
        a.get(r)

    # -- comparisons ----------------------------------------------------------

    def compare(self, kind: int, left: Any, right: Any) -> str:
        """Leaves 0 or 1 on the Wasm stack."""
        a = self.a
        if "n" in (left[1], right[1]):
            if kind not in (2, 3):
                self.always_raises()
            other = right if left[1] == "n" else left
            if other[1] != "n" and "n" in other[1]:
                self.read(other, "T")
                a.i32(TAGS["n"])
                return a.ops("eq" if kind == 2 else "ne")
            return a.i32(int((other[1] == "n") == (kind == 2)))
        left, right = self.without(left, "n"), self.without(right, "n")
        if "f" in left[1] + right[1]:
            # An int beside a float is compared by value, not after rounding
            for item in (left, right):
                self.exact_float(item) if item[1] != "f" else self.read(item, "F")
            return a.ops(("dlt", "dle", "deq", "dne", "dgt", "dge")[kind])
        self.read(left, "I")
        self.read(right, "I")
        a.ops(("llt", "lle", "leq", "lne", "lgt", "lge")[kind])

    def truth(self, item: Any) -> None:
        """Leaves 0 or 1 on the Wasm stack."""
        a, kind = self.a, item[1]
        if kind == "n":
            return a.i32(0)
        if "f" in kind:
            self.read(item, "F")
            a.f64(0.0)
            a.ops("dne")
        else:
            self.read(item, "I")
            a.ops("leqz eqz")
        if "n" in kind:
            self.read(item, "T")
            a.i32(TAGS["n"])
            a.ops("ne and_")

    # -- calls ----------------------------------------------------------------

    def builtin(self, name: str, args: list[Any]) -> None:
        a = self.a
        if name == "len":
            if len(args) != 1 or args[0][0] != "S":
                raise CompileError("len of something else")
            a.get(self.lengths[args[0][1]])
            a.ops("extend_u")
            return self.push("i")
        if any(item[0] != "V" for item in args):
            raise CompileError(f"{name} of something else")
        if name == "range":
            if not 1 <= len(args) <= 3:
                self.always_raises()
            for n, item in enumerate(args):
                args[n] = self.as_int(item)
            start = args[0] if len(args) > 1 else ("V", "i", ("c", 0))
            stop, step = args[min(1, len(args) - 1)], args[2] if len(args) > 2 else ("V", "i", ("c", 1))
            fixed = int(step[2][1]) if step[2][0] == "c" else None
            if fixed == 0:
                self.always_raises()
            slot = len(self.stack)
            for item, part in ((start, "cur"), (stop, "stop"), (step, "step")):
                if item[2][0] == "c":
                    if not -(1 << 62) <= item[2][1] < 1 << 62:
                        raise CompileError("a large range")
                else:
                    # Small enough that no addition below overflows
                    self.read(item, "I")
                    a.i64(1 << 62)
                    a.ops("ladd")
                    a.i64(0)
                    a.ops("llt")
                    self.give_up_if()
                self.read(item, "I")
                a.set(self.temp(f"{part}{slot}", I64))
            if fixed is None:
                a.get(self.temp(f"step{slot}", I64))
                a.ops("leqz")
                self.give_up_if()
            return self.stack.append(("R", slot, fixed))
        if name in ("min", "max"):
            kinds = {item[1] for item in args}
            if len(args) < 2 or len(kinds) != 1 or len(args[0][1]) != 1 or args[0][1] == "n":
                raise CompileError(f"{name} of numbers of several types")
            kind = args[0][1]
            part, wide = ("F", F64) if kind == "f" else ("I", I64)
            best, now = self.temp(f"best{part}", wide), self.temp(f"now{part}", wide)
            self.read(args[0], part)
            a.set(best)
            for item in args[1:]:
                self.read(item, part)
                a.tee(now)
                a.get(best, now, best)
                a.ops({("min", "F"): "dlt", ("max", "F"): "dgt", ("min", "I"): "llt", ("max", "I"): "lgt"}[name, part] + " select")
                a.set(best)
            a.get(best)
            return self.push(kind)
        if len(args) != 1:
            raise CompileError(f"{name} with {len(args)} arguments")
        item = args[0]
        if name == "bool":
            self.truth(item)
            a.ops("extend_u")
            return self.push("b")
        item = self.without(item, "n")
        if name == "float":
            self.read(item, "F")
            return self.push("f")
        item = self.one_type(item)
        if name == "int":
            if item[1] == "f":
                self.read(item, "F")
                self.to_int()
            else:
                self.read(item, "I")
            return self.push("i")
        # abs
        if item[1] == "f":
            self.read(item, "F")
            a.ops("dabs")
            return self.push("f")
        self.absolute(item)
        self.push("i")

    def absolute(self, item: Any) -> None:
        a, x = self.a, self.temp("p", I64)
        self.read(item, "I")
        a.tee(x)
        a.i64(-(1 << 63))
        a.ops("leq")
        self.give_up_if()
        a.get(x)
        a.i64(0)
        a.get(x)
        a.ops("lsub")
        a.get(x)
        a.i64(0)
        a.ops("lge select")

    def to_int(self) -> None:
        a, x = self.a, self.temp("x", F64)
        a.tee(x)
        a.ops("dabs")
        a.f64(9223372036854775808.0)
        a.ops("dlt eqz")
        self.give_up_if()
        a.get(x)
        a.ops("trunc")

    def math(self, name: str, args: list[Any]) -> None:
        a, x, y = self.a, self.temp("x", F64), self.temp("y", F64)
        if any(item[0] != "V" for item in args) or len(args) != (2 if name == "pow" else 1):
            raise CompileError(f"math.{name} of something else")
        args = [self.without(item, "n") for item in args]
        if name in ("floor", "ceil", "trunc"):
            item = self.one_type(args[0])
            if item[1] == "f":
                self.read(item, "F")
                a.ops({"floor": "dfloor", "ceil": "dceil", "trunc": "dtrunc"}[name])
                self.to_int()
            else:
                self.read(item, "I")
            return self.push("i")
        for item, local in zip(args, (x, y)):
            self.read(item, "F")
            a.set(local)
        if name == "pow":
            self.power(x, y)
        elif name == "fabs":
            a.get(x)
            a.ops("dabs")
        elif name in ("sqrt", "log"):
            a.get(x)
            a.f64(0.0)
            a.ops("dlt" if name == "sqrt" else "dle")
            self.give_up_if()
            a.get(x)
            a.ops("dsqrt") if name == "sqrt" else a.call(self.imported("log"))
        else:
            self.finite(x)
            a.get(x)
            a.call(self.imported(name))
            if name == "exp":
                a.set(x)
                self.finite(x)
                a.get(x)
        self.push("f")

    def imported(self, name: str) -> int:
        return 0 if self.lib is None else self.lib.imports[name]

    def call(self, index: int, args: list[Any]) -> None:
        a, other = self.a, self.lib.kernels[index] if self.lib is not None else self.family[index]
        self.calls = True
        if len(args) != len(other.params):
            raise CompileError("a call that uses defaults")
        for item, want in zip(args, other.params):
            if want in jit.SEQ_TYPES:
                if item[0] != "S" or self.params[item[1]] != want:
                    raise CompileError("another kind of sequence in a call")
                a.get(self.pointers[item[1]], self.lengths[item[1]])
            else:
                if item[0] != "V" or want not in item[1]:
                    raise CompileError("another type in a call")
                if item[1] != want:
                    self.read(item, "T")
                    a.i32(TAGS[want])
                    a.ops("ne")
                    self.give_up_if()
                if want != "n":
                    self.read(("V", want, item[2]), "F" if want == "f" else "I")
        if other.ret == "":
            raise Stop
        a.call(self.shared(index))
        kind, place = other.ret, ("s", len(self.stack))
        self.claim(place)
        if kind == "n":
            a.ops("drop")
        elif len(kind) == 1:
            a.set(self.slot("F" if kind == "f" else "I", place))
        else:
            value = self.temp("p", I64)
            a.set(value)
            a.gget(self.glob("tag"))
            a.set(self.slot("T", place))
            if "I" in self.parts(kind):
                a.get(value)
                a.set(self.slot("I", place))
            if "f" in kind:
                a.get(value)
                a.ops("convert" if "I" in self.parts(kind) else "from_bits")
                if "I" in self.parts(kind):
                    a.get(value)
                    a.ops("from_bits")
                    a.gget(self.glob("tag"))
                    a.ops("select")
                a.set(self.slot("F", place))
        a.gget(self.glob("deopt"))
        a.br_if(self.passing)
        self.stack.append(("V", kind, place) if kind != "n" else ("V", "n", ("c", None)))

    def shared(self, name: Any) -> int:
        return 0 if self.lib is None else self.lib.functions[name]

    def glob(self, name: str) -> int:
        return 0 if self.lib is None else self.lib.globals[name]

    # -- sequences ------------------------------------------------------------

    def index(self, param: int, item: Any) -> None:
        """Leaves the address of an element on the Wasm stack."""
        a, at, length = self.a, self.temp("at", I64), self.temp("length", I64)
        item = self.as_int(item)
        a.get(self.lengths[param])
        a.ops("extend_u")
        a.set(length)
        self.read(item, "I")
        a.tee(at)
        if item[2][0] != "c" or item[2][1] < 0:
            a.get(length)
            a.i64(0)
            a.get(at)
            a.i64(0)
            a.ops("llt select ladd")
            a.tee(at)
        a.get(length)
        a.ops("lge_u")
        self.give_up_if()
        a.get(self.pointers[param], at)
        a.ops("wrap")
        size = RAW.get(self.params[param], 4)
        if size > 1:
            a.i32({4: 2, 8: 3}[size])
            a.ops("shl")
        a.ops("add")

    def subscript(self, param: int, item: Any) -> None:
        a, kind = self.a, self.params[param]
        self.index(param, item)
        if kind in LISTS:
            thing = self.temp("thing", I32)
            a.mem("load")
            a.tee(thing)
            a.mem("load", OB_TYPE)
            a.gget(self.glob("PyLong_Type" if kind == jit.TY_LIST_INT else "PyFloat_Type"))
            a.ops("ne")
            self.give_up_if()
            a.get(thing)
            if kind == jit.TY_LIST_FLOAT:
                a.mem("dload", FLOAT_VALUE)
                return self.push("f")
            a.call(self.shared("to_int"))
            a.gget(self.glob("overflow"))
            self.give_up_if()
            return self.push("i")
        a.mem({jit.TY_BUF_F64: "dload", jit.TY_BUF_I64: "lload", jit.TY_BUF_I32: "lload32"}.get(kind, "lload8"))
        self.push("f" if kind == jit.TY_BUF_F64 else "i")

    def store(self, param: int, index: Any, value: Any) -> None:
        a, kind = self.a, self.params[param]
        if kind == jit.TY_BYTES:
            self.always_raises()
        self.stores.add(param)
        address, word = self.temp("address", I32), self.temp("word", I64)
        if kind in LISTS:
            old, new = self.temp("old", I32), self.temp("new", I32)
            self.index(param, index)
            a.tee(address)
            a.mem("load")
            a.tee(old)
            a.call(self.shared("plain"))
            a.ops("eqz")
            self.give_up_if()
            self.box(value)
            a.tee(new)
            a.ops("eqz")
            self.give_up_if()
            a.get(address)
            a.i32(0)
            a.get(old)
            a.ops("extend_u")
            a.call(self.shared("log"))
            self.give_up_if()
            a.get(address, new)
            return a.mem("store")
        real = kind == jit.TY_BUF_F64
        value = self.without(value, "n") if real else self.as_int(value)
        self.index(param, index)
        a.set(address)
        low, high = {jit.TY_BUF_I32: (1 << 31, (1 << 32) - 1), jit.TY_BUF_I64: (0, 0), jit.TY_BUF_F64: (0, 0)}.get(kind, (0, 255))
        if not real:
            self.read(value, "I")
            a.set(word)
        if high:
            a.get(word)
            a.i64(low)
            a.ops("ladd")
            a.i64(high)
            a.ops("lgt_u")
            self.give_up_if()
        size = RAW[kind]
        a.gget(self.glob("snapped"))
        a.ops("eqz")
        a.if_()
        a.get(address)
        a.i32(size)
        a.get(address)
        a.mem({1: "lload8", 4: "lload32", 8: "lload"}[size])
        a.call(self.shared("log"))
        self.give_up_if()
        a.end()
        a.get(address)
        if real:
            self.read(value, "F")
            a.mem("dstore")
        else:
            a.get(word)
            a.mem({1: "lstore8", 4: "lstore32", 8: "lstore"}[size])

    def box(self, item: Any) -> None:
        """A number as a Python object."""
        kind = item[1]
        if len(kind) > 1:
            self.read(item, "T")
            self.value_bits(item)
            self.a.call(self.shared("box"))
        else:
            self.a.i32(TAGS[kind])
            self.a.i64(0) if kind == "n" else self.value_bits(item)
            self.a.call(self.shared("box"))

    def value_bits(self, item: Any) -> None:
        """A number in 64 bits: its int, or the bits of its float where its tag says float."""
        a, parts = self.a, self.parts(item[1])
        if "F" in parts:
            self.read(item, "F")
            a.ops("bits")
            if "I" in parts:
                bits = self.temp("p", I64)
                a.set(bits)
                self.read(item, "I")
                a.get(bits)
                self.read(item, "T")
                a.ops("select")
        elif "I" in parts:
            self.read(item, "I")
        else:
            a.i64(0)

    # -- control flow ---------------------------------------------------------

    def edge(self, target: int, branch: bool = False) -> None:
        """Bring everything into the form that block `target` starts with, and go there. The caller's view of the stack stays."""
        if self.lib is None:
            back = target in self.pins and target <= self.now
            new = self._merge(self.pins[target] if back else self.states.get(target), (self.stack, self.variables), target)
            if back:
                if new != self.pins[target]:
                    self.pins[target], self.changed = new, True
            else:
                self.states[target] = new
            return
        stack, variables = self.states[target]
        kept = list(self.stack)
        for d, item in enumerate(stack):
            if item[0] == "V" and self.stack[d][2] != ("s", d):
                self.claim(("s", d))
                self.put(self.stack[d], ("s", d), self.stack[d][1])
                self.stack[d] = ("V", self.stack[d][1], ("s", d))
            if item[0] == "V":
                self.put(self.stack[d], ("s", d), item[1])
        for v, item in enumerate(variables):
            if item[0] == "V" and item[1] != "u":
                self.put(("V", self.variables[v][1], ("v", v)), ("v", v), item[1])
        self.stack = kept
        if target <= self.now:
            self.poll()
        if branch or target != self.now + 1:
            self.a.br(self.labels[target])

    def poll(self) -> None:
        a = self.a
        a.get(self.left)
        a.i32(1)
        a.ops("sub")
        a.tee(self.left)
        a.ops("eqz")
        a.if_()
        a.i32(POLL_EVERY)
        a.set(self.left)
        a.call(self.lib.functions["poll"])
        a.br_if(self.passing)
        a.end()

    def leave(self, item: Any) -> None:
        """Return a number."""
        kind = item[1]
        if self.lib is None:
            self.ret = _join(self.ret, kind) if self.ret else kind
            return
        a = self.a
        if self.ret == "f":
            self.read(item, "F")
        elif len(self.ret) == 1:
            a.i64(0) if kind == "n" else self.read(item, "I")
        else:
            self.read(item, "T")
            a.gset(self.glob("tag"))
            a.i64(0) if kind == "n" else self.value_bits(item)
        self.rise()
        a.ops("ret")

    def rise(self) -> None:
        if self.calls:
            self.a.gget(self.glob("depth"))
            self.a.i32(1)
            self.a.ops("sub")
            self.a.gset(self.glob("depth"))

    # -- instructions ---------------------------------------------------------

    def load(self, v: int, check: bool = False) -> None:
        item = self.variables[v]
        if item[0] == "S":
            return self.stack.append(item)
        item = ("V", item[1], ("v", v))
        if check:
            item = self.without(item, "u")
        elif item[1] == "u":
            raise CompileError("an unbound variable")
        self.stack.append(("V", item[1].replace("u", ""), item[2]))

    def assign(self, v: int) -> None:
        item = self.stack.pop()
        if item[0] == "S":
            self.claim(("v", v))
            self.variables[v] = item
            return
        if item[0] != "V":
            raise CompileError("a range or function in a variable")
        if item[2] != ("v", v):
            self.claim(("v", v))
            self.put(item, ("v", v), item[1])
        self.variables[v] = ("V", item[1])

    def _global(self, name: str) -> None:
        namespace = self.fn.__globals__
        if name not in namespace:
            if name in BUILTINS and self.fn.__builtins__.get(name) is getattr(builtins, name):
                self.guards["B", name] = getattr(builtins, name)
                return self.stack.append(("B", name))
            raise CompileError(f"global {name}")
        value = namespace[name]
        self.guards["S" if value is self.fn else "G", name] = value
        for index, fn in enumerate(self.group):
            if value is fn:
                return self.stack.append(("K", index))
        if value is math:
            return self.stack.append(("M",))
        for known in (*MATH_ONE, "pow"):
            if value is getattr(math, known):
                return self.stack.append(("F", known))
        if type(value) in (int, float, bool):
            return self.push_const(value)
        raise CompileError(f"global {name}")

    def _block(self, n: int) -> None:
        self.now = n
        start, end = self.blocks[n]
        stack, variables = self.states[n]
        self.stack, self.variables = list(stack), list(variables)
        try:
            for i in range(start, end):
                self._step(self.insns[i], self.insns[i + 1].opname if i + 1 < end else "")
            if self.insns[end - 1].opname in _BRANCHES or self.insns[end - 1].opname == "FOR_ITER" or self.jumps[n] is None and self.falls[n]:
                self.edge(n + 1)
        except Stop:
            pass

    def _step(self, ins: dis.Instruction, following: str) -> None:
        op, arg, a, stack = ins.opname, ins.arg or 0, self.a, self.stack
        if op in ("RESUME", "NOP", "EXTENDED_ARG"):
            return
        if op == "LOAD_FAST":
            self.load(arg)
        elif op == "LOAD_FAST_CHECK":
            self.load(arg, True)
        elif op == "LOAD_FAST_LOAD_FAST":
            self.load(arg >> 4)
            self.load(arg & 15)
        elif op == "STORE_FAST":
            self.assign(arg)
        elif op == "STORE_FAST_STORE_FAST":
            self.assign(arg >> 4)
            self.assign(arg & 15)
        elif op == "STORE_FAST_LOAD_FAST":
            self.assign(arg >> 4)
            self.load(arg & 15)
        elif op == "LOAD_CONST":
            self.push_const(ins.argval)
        elif op == "RETURN_CONST":
            self.push_const(ins.argval)
            self.leave(self.pop())
        elif op == "RETURN_VALUE":
            self.leave(self.pop())
        elif op == "PUSH_NULL":
            stack.append(("0",))
        elif op == "LOAD_GLOBAL":
            self._global(str(ins.argval))
            if arg & 1:
                stack.append(("0",))
        elif op == "LOAD_ATTR":
            name = str(ins.argval)
            if stack.pop() != ("M",) or not hasattr(math, name):
                raise CompileError(f"attribute {name}")
            value = self.guards["M", name] = getattr(math, name)
            if name in (*MATH_ONE, "pow"):
                stack.append(("F", name))
                if arg & 1:
                    stack.append(("0",))
            elif type(value) is float:
                self.push_const(value)
            else:
                raise CompileError(f"math.{name}")
        elif op == "CALL":
            args = [stack.pop() for _ in range(arg)][::-1]
            if stack.pop() != ("0",):
                raise CompileError("a method")
            callee = stack.pop()
            if callee[0] == "B":
                self.builtin(callee[1], args)
            elif callee[0] == "F":
                self.math(callee[1], args)
            elif callee[0] == "K":
                self.call(callee[1], args)
            else:
                raise CompileError("a call of something else")
        elif op == "GET_ITER":
            if stack[-1][0] != "R":
                raise CompileError("a loop over something else than a range")
        elif op == "FOR_ITER":
            if stack[-1][0] != "R":
                raise CompileError("a loop over something else than a range")
            _, slot, fixed = stack[-1]
            now, stop, step = (self.temp(f"{part}{slot}", I64) for part in ("cur", "stop", "step"))
            if fixed is None:
                a.get(now, stop)
                a.ops("lge")
                a.get(now, stop)
                a.ops("lle")
                a.get(step)
                a.i64(0)
                a.ops("lgt select")
            else:
                a.get(now, stop)
                a.ops("lge" if fixed > 0 else "lle")
            a.if_()
            stack.append(("V", "n", ("c", None)))
            self.edge(self.jumps[self.now], True)
            stack = self.stack
            stack.pop()
            a.end()
            a.get(now)
            self.push("i")
            a.get(now)
            a.i64(fixed) if fixed is not None else a.get(step)
            a.ops("ladd")
            a.set(now)
        elif op in ("END_FOR", "POP_TOP"):
            stack.pop()
        elif op == "COPY":
            stack.append(stack[-arg])
        elif op == "SWAP":
            stack[-1], stack[-arg] = stack[-arg], stack[-1]
        elif op == "BINARY_OP":
            right = self.pop()
            self.binary(arg, self.pop(), right)
        elif op == "UNARY_NEGATIVE":
            item = self.one_type(self.pop())
            if item[1] == "f":
                self.read(item, "F")
                a.ops("dneg")
                return self.push("f")
            x = self.temp("p", I64)
            self.read(item, "I")
            a.tee(x)
            a.i64(-(1 << 63))
            a.ops("leq")
            self.give_up_if()
            a.i64(0)
            a.get(x)
            a.ops("lsub")
            self.push("i")
        elif op == "UNARY_INVERT":
            item = self.pop()
            if item[1] != "i":
                raise CompileError("~ of something else than an int")
            self.read(item, "I")
            a.i64(-1)
            a.ops("lxor")
            self.push("i")
        elif op in ("TO_BOOL", "UNARY_NOT"):
            item = self.pop()
            if op == "TO_BOOL" and item[1] == "b":
                return stack.append(item)
            self.truth(item)
            a.ops("extend_u" if op == "TO_BOOL" else "eqz extend_u")
            self.push("b")
        elif op in ("COMPARE_OP", "IS_OP"):
            right, left = self.pop(), self.pop()
            if op == "IS_OP":
                if "n" not in (left[1], right[1]):
                    raise CompileError("is")
                self.compare(3 if arg else 2, left, right)
            else:
                self.compare(arg >> 5, left, right)
            if following in ("POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE"):
                stack.append(("C",))
            else:
                a.ops("extend_u")
                self.push("b")
        elif op in _BRANCHES:
            item = stack.pop()
            if item[0] == "C":
                pass
            elif item[0] != "V":
                raise CompileError("a condition that isn't a number")
            elif op.endswith("NONE"):
                if "n" in item[1] and len(item[1]) > 1:
                    self.read(item, "T")
                    a.i32(TAGS["n"])
                    a.ops("eq")
                else:
                    a.i32(int(item[1] == "n"))
            else:
                self.truth(item)
            if op in ("POP_JUMP_IF_FALSE", "POP_JUMP_IF_NOT_NONE"):
                a.ops("eqz")
            a.if_()
            self.edge(self.jumps[self.now], True)
            a.end()
        elif op in _JUMPS:
            self.edge(self.jumps[self.now])
        elif op == "BINARY_SUBSCR":
            index, sequence = self.pop(), stack.pop()
            if sequence[0] != "S":
                raise CompileError("a subscript of something else")
            self.subscript(sequence[1], index)
        elif op == "STORE_SUBSCR":
            index, sequence, value = self.pop(), stack.pop(), self.pop()
            if sequence[0] != "S":
                raise CompileError("a subscript of something else")
            self.store(sequence[1], index, value)
        else:
            raise CompileError(op)

    # -- the kernel -----------------------------------------------------------

    def signature(self) -> tuple[tuple[int, ...], tuple[int, ...]]:
        given: list[int] = []
        for kind in self.params:
            given += [I32, I32] if kind in jit.SEQ_TYPES else [] if kind == "n" else [F64 if kind == "f" else I64]
        return tuple(given), (F64 if self.ret == "f" else I64,)

    def _scopes(self) -> list[list[tuple[int, str, int]]]:
        """For every block, the scopes to open before it, outermost first: (the block they end before, "loop" or "block", target)."""
        reached = [n for n in range(len(self.blocks)) if n in self.states]
        loops: dict[int, int] = {}
        forward: dict[int, int] = {}
        for n in reached:
            target = self.jumps[n]
            if target is None or target not in self.states:
                continue
            if target <= n:
                loops[target] = max(loops.get(target, 0), n + 1)
            elif target != n + 1 or self.falls[n]:
                forward[target] = min(forward.get(target, n), n)
        changed = True
        while changed:
            changed = False
            for h, e in loops.items():
                for h2, e2 in loops.items():
                    if h < h2 < e < e2:
                        loops[h], e, changed = e2, e2, True
            for t, s in forward.items():
                for h, e in loops.items():
                    if s < h < t < e:
                        raise CompileError("a jump into a loop")
                    if h < s < e <= t:
                        forward[t], s, changed = h, h, True
                for t2, s2 in forward.items():
                    if s2 < s < t2 < t:
                        forward[t], s, changed = s2, s2, True
        opens: list[list[tuple[int, str, int]]] = [[] for _ in self.blocks]
        for h, e in loops.items():
            opens[h].append((e, "loop", h))
        for t, s in forward.items():
            opens[s].append((t, "block", t))
        for scopes in opens:
            scopes.sort(key=lambda scope: (-scope[0], scope[1] == "loop"))
        return opens

    def build(self, lib: Any) -> tuple[list[tuple[int, int]], bytes]:
        given = self.signature()[0]
        self.lib, self.a, self.slots, self.labels = lib, Asm(len(given)), {}, {}
        a = self.a
        self.pointers, self.lengths = {}, {}
        local = 0
        for v, kind in enumerate(self.params):
            if kind in jit.SEQ_TYPES:
                self.pointers[v], self.lengths[v], local = local, local + 1, local + 2
            elif kind != "n":
                self.slots["F" if kind == "f" else "I", ("v", v)], local = local, local + 1
        opens = self._scopes()
        if self.headers:
            self.left = a.local(I32)
        self.passing = a.block()
        self.bail = a.block()
        if self.headers:
            a.i32(POLL_EVERY)
            a.set(self.left)
        if self.calls:
            a.gget(lib.globals["depth"])
            a.i32(1)
            a.ops("add")
            a.gset(lib.globals["depth"])
            a.gget(lib.globals["depth"])
            a.gget(lib.globals["limit"])
            a.ops("gt_s")
            a.if_()
            a.i32(1)
            a.gset(lib.globals["deep"])
            a.br(self.bail)
            a.end()
            a.gget(lib.globals["turns"])
            a.i32(1)
            a.ops("sub")
            depth = a.local(I32)
            a.tee(depth)
            a.gset(lib.globals["turns"])
            a.get(depth)
            a.ops("eqz")
            a.if_()
            a.i32(POLL_EVERY)
            a.gset(lib.globals["turns"])
            a.call(lib.functions["poll"])
            a.br_if(self.passing)
            a.end()
        # The first block starts with what the parameters are
        self.now = -1
        self.stack, self.variables = [], [("S", v) if self.params[v] in jit.SEQ_TYPES else ("V", self.params[v]) for v in range(len(self.params))]
        self.variables += [("V", "u")] * (self.code.co_nlocals - len(self.params))
        self.edge(0)
        scopes: list[tuple[int, int]] = []
        for n in range(len(self.blocks)):
            while scopes and scopes[-1][0] == n:
                scopes.pop()
                a.end()
            for until, kind, target in opens[n]:
                self.labels[target] = a.loop() if kind == "loop" else a.block()
                scopes.append((until, n))
            if n in self.states:
                self._block(n)
        while scopes:
            scopes.pop()
            a.end()
        a.code += b"\x00"
        a.end()  # bail
        a.i32(1)
        a.gset(lib.globals["deopt"])
        a.end()  # passing
        self.rise()
        a.f64(0.0) if self.ret == "f" else a.i64(0)
        return jit._group_locals(a.locals), bytes(a.code)


# ---------------------------------------------------------------------------
# The module around the kernels
# ---------------------------------------------------------------------------

_IMPORTS: dict[str, tuple[tuple[int, ...], tuple[int, ...]]] = {
    "PyModule_Create2": ((I32, I32), (I32,)), "PyLong_AsLongLongAndOverflow": ((I32, I32), (I64,)), "PyLong_FromLongLong": ((I64,), (I32,)),
    "PyFloat_FromDouble": ((F64,), (I32,)), "PyBool_FromLong": ((I32,), (I32,)), "PyErr_Clear": ((), ()), "PyErr_SetString": ((I32, I32), ()),
    "_PyFunction_Vectorcall": ((I32, I32, I32, I32), (I32,)), "PyFunction_SetVectorcall": ((I32, I32), ()), "PyFunction_GetCode": ((I32,), (I32,)),
    "PyThreadState_GetUnchecked": ((), (I32,)), "PyDict_GetItemWithError": ((I32, I32), (I32,)), "PyObject_CallOneArg": ((I32, I32), (I32,)),
    "PyByteArray_AsString": ((I32,), (I32,)), "PyObject_GetBuffer": ((I32, I32, I32), (I32,)), "PyBuffer_Release": ((I32,), ()),
    "Py_IncRef": ((I32,), ()), "Py_DecRef": ((I32,), ()), "Py_MakePendingCalls": ((), (I32,)), "PyEval_SaveThread": ((), (I32,)), "PyEval_RestoreThread": ((I32,), ()),
    "malloc": ((I32,), (I32,)), "realloc": ((I32, I32), (I32,)), "free": ((I32,), ()), "memcpy": ((I32, I32, I32), (I32,)),
    "fmod": ((F64, F64), (F64,)), "pow": ((F64, F64), (F64,)), "sin": ((F64,), (F64,)), "cos": ((F64,), (F64,)), "exp": ((F64,), (F64,)), "log": ((F64,), (F64,)),
}
_TYPES = ("PyLong_Type", "PyFloat_Type", "PyByteArray_Type", "PyBytes_Type", "PyList_Type", "PyMemoryView_Type", "_Py_NoneStruct", "_Py_TrueStruct", "_Py_FalseStruct", "PyExc_SystemError")
# Of each thread: whether a kernel gives up (1) or an exception is set (3), its depth and how deep it may go, the tag of what it returned, the log of its stores
_GLOBALS = ("deopt", "depth", "limit", "deep", "turns", "tag", "overflow", "waits", "snapped", "log", "logged", "room", "enough")


class Library:
    """A side module with the kernels of a group of functions, what they share, and the function that Python calls for each."""

    def __init__(self, kernels: list[Kernel], no_fallback: bool = False) -> None:
        self.kernels = kernels
        self.no_fallback = no_fallback
        m = self.m = WasmSideModule()
        m.import_memory()
        m.import_table()
        self.globals = {name: m.import_global("env", name, I32, False) for name in ("__memory_base", "__table_base")}
        self.globals |= {name: m.import_global("GOT.mem", name, I32, True) for name in _TYPES}
        self.globals["interpret"] = m.import_global("GOT.func", "_PyFunction_Vectorcall", I32, True)
        self.imports = {name: m.import_func("env", name, *kind) for name, kind in _IMPORTS.items()}
        self.globals |= {name: m.add_global(I32, True, b"\x41\x00") for name in _GLOBALS}
        self.stores = any(k.stores for k in kernels)
        self.sequences = max((sum(kind in jit.SEQ_TYPES for kind in k.params) for k in kernels), default=0)
        self.functions: dict[Any, int] = {}
        wrapped = (I32, I32, I32, I32), (I32,)
        shared = {"to_int": ((I32,), (I64,)), "box": ((I32, I64), (I32,)), "plain": ((I32,), (I32,)), "log": ((I32, I32, I64), (I32,)), "snapshot": ((), (I32,)), "undo": ((), ()),
                  "commit": ((), ()), "poll": ((), (I32,)), "watched": ((I32,), (I32,)), "setup": ((I32, I32, I32), (I32,)), "runs": ((I32, I32, I32), (I32,)), "init": ((), (I32,))}
        for name, kind in shared.items():
            self.functions[name] = m.reserve_func(*kind)
        for index, kernel in enumerate(kernels):
            self.functions[index] = m.reserve_func(*kernel.signature())
            self.functions["guards", index] = m.reserve_func((I32,), (I32,))
            self.functions["wrapper", index] = m.reserve_func(*wrapped)
            self.functions["attach", index] = m.reserve_func((I32, I32, I32), (I32,))
        # What `_setup` is given, in this order
        self.given: list[Any] = [array.array, sys.monitoring.get_tool, "chronolog_jit", math.__dict__]
        for kernel in kernels:
            for (_, name), value in kernel.guards.items():
                self.given += [sys.intern(name), value]
        self.members = len(self.given)
        for kernel in kernels:
            self.given += [kernel.fn, kernel.code]
        self.slots = m.alloc_data(bytes(4 * len(self.given)))
        self.scratch, self.version, self.ran = m.alloc_data(bytes(4)), m.alloc_data(bytes(4)), m.alloc_data(bytes(4))
        self.table = m.alloc_data(bytes(16 * (self.sequences + 1)))  # pointer, bytes, kind (0 a list, 1 not, -1 the end), copy
        self.formats = {letter: m.alloc_cstr(letter) for letter in "Biqd"}

    # -- pieces ---------------------------------------------------------------

    def at(self, a: Asm, offset: int) -> None:
        a.gget(self.globals["__memory_base"])
        a.i32(offset)
        a.ops("add")

    def held(self, a: Asm, index: int) -> None:
        self.at(a, self.slots + 4 * index)
        a.mem("load")

    def define(self, name: Any, a: Asm) -> None:
        self.m.define_func(self.functions[name], jit._group_locals(a.locals), bytes(a.code))

    def each(self, a: Asm, body: Callable[[int], None]) -> None:
        """`body(entry)` for every sequence in the table."""
        entry = a.local(I32)
        self.at(a, self.table)
        a.set(entry)
        out = a.block()
        again = a.loop()
        a.get(entry)
        a.mem("load", 8)
        a.i32(0)
        a.ops("lt_s")
        a.br_if(out)
        body(entry)
        a.get(entry)
        a.i32(16)
        a.ops("add")
        a.set(entry)
        a.br(again)
        a.end()
        a.end()

    def every_word(self, a: Asm, entry: int, body: Callable[[int], None]) -> None:
        """`body(offset)` for every 4 bytes of the sequence at `entry` of the table."""
        offset = a.local(I32)
        a.i32(0)
        a.set(offset)
        out = a.block()
        again = a.loop()
        a.get(offset, entry)
        a.mem("load", 4)
        a.ops("ge_u")
        a.br_if(out)
        body(offset)
        a.get(offset)
        a.i32(4)
        a.ops("add")
        a.set(offset)
        a.br(again)
        a.end()
        a.end()

    # -- shared functions -----------------------------------------------------

    def _numbers(self) -> None:
        g, f = self.globals, self.imports
        # to_int(object) -> its value; `overflow` says whether it has more than 64 bits
        a = Asm(1)
        tag = a.local(I32)
        a.i32(0)
        a.gset(g["overflow"])
        a.get(0)
        a.mem("load", LONG_TAG)
        a.tee(tag)
        a.i32(16)
        a.ops("lt_u")
        a.if_()
        a.i32(1)
        a.get(tag)
        a.i32(3)
        a.ops("and_ sub")
        a.get(0)
        a.mem("load", LONG_DIGIT)
        a.ops("mul extend ret")
        a.end()
        a.get(0)
        self.at(a, self.scratch)
        a.call(f["PyLong_AsLongLongAndOverflow"])
        self.at(a, self.scratch)
        a.mem("load")
        a.gset(g["overflow"])
        self.define("to_int", a)
        # box(tag, bits)
        a = Asm(2)
        for letter, make in (("f", "from_bits"), ("i", ""), ("b", "wrap")):
            a.get(0)
            a.i32(TAGS[letter])
            a.ops("eq")
            a.if_()
            a.get(1)
            a.ops(make)
            a.call(f[{"f": "PyFloat_FromDouble", "i": "PyLong_FromLongLong", "b": "PyBool_FromLong"}[letter]])
            a.ops("ret")
            a.end()
        a.gget(g["_Py_NoneStruct"])
        a.call(f["Py_IncRef"])
        a.gget(g["_Py_NoneStruct"])
        self.define("box", a)
        # plain(object): a number or None, so that letting go of it runs nothing
        a = Asm(1)
        kind = a.local(I32)
        a.get(0)
        a.mem("load", OB_TYPE)
        a.tee(kind)
        a.gget(g["PyLong_Type"])
        a.ops("eq")
        a.get(kind)
        a.gget(g["PyFloat_Type"])
        a.ops("eq or_")
        for name in ("_Py_NoneStruct", "_Py_TrueStruct", "_Py_FalseStruct"):
            a.get(0)
            a.gget(g[name])
            a.ops("eq or_")
        self.define("plain", a)

    def _undo(self) -> None:
        """
        What a kernel overwrites is logged, and once the log is as large as the sequences themselves they are copied instead. A list's old
        objects are held by the log (or the copy) until the kernel is through.
        """
        g, f = self.globals, self.imports
        a = Asm(3)
        room, log = a.local(I32), a.local(I32)
        if not self.stores:
            a.i32(0)
            self.define("log", a)
            a = Asm(0)
            a.i32(0)
            self.define("snapshot", a)
            self.define("undo", Asm(0))
            self.define("commit", Asm(0))
            return

        def let_go() -> None:
            a.get(1)
            a.ops("eqz")
            a.if_()
            a.get(2)
            a.ops("wrap")
            a.call(f["Py_DecRef"])
            a.end()
            a.i32(0)
            a.ops("ret")
        # log(address, size or 0 for an object, what is there) -> 1 where there is no memory for it
        a.gget(g["snapped"])
        a.if_()
        let_go()
        a.end()
        a.gget(g["logged"])
        a.gget(g["room"])
        a.ops("eq")
        a.if_()
        a.gget(g["logged"])
        a.gget(g["enough"])
        a.ops("ge_u")
        a.if_()
        a.call(self.functions["snapshot"])
        a.if_()
        a.i32(1)
        a.ops("ret")
        a.end()
        let_go()
        a.end()
        a.gget(g["log"])
        a.gget(g["room"])
        a.i32(1)
        a.ops("shl")
        a.i32(64)
        a.gget(g["room"])
        a.ops("select")
        a.tee(room)
        a.i32(4)
        a.ops("shl")
        a.call(f["realloc"])
        a.tee(log)
        a.ops("eqz")
        a.if_()
        a.i32(1)
        a.ops("ret")
        a.end()
        a.get(log)
        a.gset(g["log"])
        a.get(room)
        a.gset(g["room"])
        a.end()
        a.gget(g["log"])
        a.gget(g["logged"])
        a.i32(4)
        a.ops("shl add")
        a.tee(log)
        a.get(0)
        a.mem("store")
        a.get(log, 1)
        a.mem("store", 4)
        a.get(log, 2)
        a.mem("lstore", 8)
        a.gget(g["logged"])
        a.i32(1)
        a.ops("add")
        a.gset(g["logged"])
        a.i32(0)
        self.define("log", a)

        # snapshot() -> 1 where there is no memory for it
        a = Asm(0)
        short = a.local(I32)

        def take(entry: int) -> None:
            a.get(entry)
            a.get(entry)
            a.mem("load", 4)
            a.i32(4)
            a.ops("add")
            a.call(f["malloc"])
            a.mem("store", 12)
            a.get(entry)
            a.mem("load", 12)
            a.ops("eqz")
            a.get(short)
            a.ops("or_")
            a.set(short)

        def drop(entry: int) -> None:
            a.get(entry)
            a.mem("load", 12)
            a.call(f["free"])

        def copy(entry: int) -> None:
            a.get(entry)
            a.mem("load", 12)
            a.get(entry)
            a.mem("load")
            a.get(entry)
            a.mem("load", 4)
            a.call(f["memcpy"])
            a.ops("drop")
            a.get(entry)
            a.mem("load", 8)
            a.ops("eqz")
            a.if_()

            def hold(offset: int) -> None:
                a.get(entry)
                a.mem("load", 12)
                a.get(offset)
                a.ops("add")
                a.mem("load")
                a.call(f["Py_IncRef"])
            self.every_word(a, entry, hold)
            a.end()
        self.each(a, take)
        a.get(short)
        a.if_()
        self.each(a, drop)
        a.i32(1)
        a.ops("ret")
        a.end()
        self.each(a, copy)
        a.i32(1)
        a.gset(g["snapped"])
        a.i32(0)
        self.define("snapshot", a)

        def finish() -> None:
            a.i32(0)
            a.gset(g["snapped"])
            a.i32(0)
            a.gset(g["logged"])
            a.gget(g["room"])
            a.i32(4096)
            a.ops("gt_u")
            a.if_()
            a.gget(g["log"])
            a.call(f["free"])
            a.i32(0)
            a.gset(g["log"])
            a.i32(0)
            a.gset(g["room"])
            a.end()

        def entries(body: Callable[[int], None]) -> None:
            entry = a.local(I32)
            out = a.block()
            again = a.loop()
            a.gget(g["logged"])
            a.ops("eqz")
            a.br_if(out)
            a.gget(g["logged"])
            a.i32(1)
            a.ops("sub")
            a.gset(g["logged"])
            a.gget(g["log"])
            a.gget(g["logged"])
            a.i32(4)
            a.ops("shl add")
            a.set(entry)
            body(entry)
            a.br(again)
            a.end()
            a.end()

        # undo()
        a = Asm(0)
        now = a.local(I32)

        def back(entry: int) -> None:
            a.get(entry)
            a.mem("load", 8)
            a.if_()
            a.get(entry)
            a.mem("load")
            a.get(entry)
            a.mem("load", 12)
            a.get(entry)
            a.mem("load", 4)
            a.call(f["memcpy"])
            a.ops("drop")
            a.else_()

            def swap(offset: int) -> None:
                a.get(entry)
                a.mem("load")
                a.get(offset)
                a.ops("add")
                a.mem("load")
                a.set(now)
                a.get(entry)
                a.mem("load")
                a.get(offset)
                a.ops("add")
                a.get(entry)
                a.mem("load", 12)
                a.get(offset)
                a.ops("add")
                a.mem("load")
                a.mem("store")
                a.get(now)
                a.call(f["Py_DecRef"])
            self.every_word(a, entry, swap)
            a.end()
            drop(entry)

        def restore(entry: int) -> None:
            a.get(entry)
            a.mem("load", 4)
            a.ops("eqz")
            a.if_()
            a.get(entry)
            a.mem("load")
            a.mem("load")
            a.set(now)
            a.get(entry)
            a.mem("load")
            a.get(entry)
            a.mem("load", 8)
            a.mem("store")
            a.get(now)
            a.call(f["Py_DecRef"])
            a.end()
            for size, op in ((1, "lstore8"), (4, "lstore32"), (8, "lstore")):
                a.get(entry)
                a.mem("load", 4)
                a.i32(size)
                a.ops("eq")
                a.if_()
                a.get(entry)
                a.mem("load")
                a.get(entry)
                a.mem("lload", 8)
                a.mem(op)
                a.end()
        a.gget(g["snapped"])
        a.if_()
        self.each(a, back)
        a.end()
        entries(restore)
        finish()
        self.define("undo", a)

        # commit()
        a = Asm(0)

        def forget(entry: int) -> None:
            a.get(entry)
            a.mem("load", 8)
            a.ops("eqz")
            a.if_()

            def release(offset: int) -> None:
                a.get(entry)
                a.mem("load", 12)
                a.get(offset)
                a.ops("add")
                a.mem("load")
                a.call(f["Py_DecRef"])
            self.every_word(a, entry, release)
            a.end()
            drop(entry)

        def let_old_go(entry: int) -> None:
            a.get(entry)
            a.mem("load", 4)
            a.ops("eqz")
            a.if_()
            a.get(entry)
            a.mem("load", 8)
            a.call(f["Py_DecRef"])
            a.end()
        a.gget(g["snapped"])
        a.if_()
        self.each(a, forget)
        a.end()
        entries(let_old_go)
        finish()
        self.define("commit", a)

    def _poll(self) -> None:
        """poll() -> 1 where the kernel has to end: for a signal or an exception from outside, or for threads that wait."""
        g, f = self.globals, self.imports
        a = Asm(0)
        bits = a.local(I32)
        a.call(f["PyThreadState_GetUnchecked"])
        a.mem("load", TS_BREAKER)
        a.i32(15)
        a.ops("and_")
        a.tee(bits)
        a.ops("eqz")
        a.if_()
        a.i32(0)
        a.ops("ret")
        a.end()

        def end(code: int) -> None:
            a.i32(code)
            a.gset(g["deopt"])
            a.i32(1)
            a.ops("ret")
        if self.sequences:
            # Nobody may touch them while a kernel works on them, so it gives way as a whole
            a.gget(g["waits"])
            a.i32(1)
            a.ops("add")
            a.gset(g["waits"])
            a.get(bits)
            a.i32(14)
            a.ops("and_")
            a.gget(g["waits"])
            a.i32(LONG_POLLS)
            a.ops("gt_s or_")
            a.if_()
            end(1)
            a.end()
            a.i32(0)
            return self.define("poll", a)
        saved = [(g[name], a.local(I32)) for name in ("depth", "limit")]
        for index, local in saved:
            a.gget(index)
            a.set(local)
        a.call(f["Py_MakePendingCalls"])
        a.i32(0)
        a.ops("lt_s")
        a.if_()
        end(3)
        a.end()
        a.call(f["PyEval_SaveThread"])
        a.call(f["PyEval_RestoreThread"])
        for index, local in saved:
            a.get(local)
            a.gset(index)
        a.i32(0)
        a.gset(g["deopt"])
        a.get(bits)
        a.i32(8)
        a.ops("and_")
        a.if_()
        end(1)
        a.end()
        a.i32(0)
        self.define("poll", a)

    def _watched(self) -> None:
        """watched(thread state) -> whether a tracer, profiler or debugger is there. Called when Python's version of what is monitored changed."""
        g, f = self.globals, self.imports
        a = Asm(1)
        tool, number, found = a.local(I32), a.local(I32), a.local(I32)
        for i in range(6):
            a.i64(i)
            a.call(f["PyLong_FromLongLong"])
            a.set(number)
            self.held(a, 1)
            a.get(number)
            a.call(f["PyObject_CallOneArg"])
            a.set(tool)
            a.get(number)
            a.call(f["Py_DecRef"])
            a.get(tool)
            a.ops("eqz")
            a.if_()
            a.call(f["PyErr_Clear"])
            a.i32(1)
            a.ops("ret")
            a.end()
            a.get(tool)
            a.gget(g["_Py_NoneStruct"])
            a.ops("ne")
            a.get(tool)
            self.held(a, 2)
            a.ops("ne and_")
            a.get(found)
            a.ops("or_")
            a.set(found)
            a.get(tool)
            a.call(f["Py_DecRef"])
        a.get(found)
        a.if_()
        a.i32(1)
        a.ops("ret")
        a.end()
        self.at(a, self.version)
        a.get(0)
        a.mem("load", TS_BREAKER)
        a.i32(-256)
        a.ops("and_")
        a.mem("store")
        a.i32(0)
        self.define("watched", a)

    # -- one function ---------------------------------------------------------

    def _guards(self, index: int, first: int) -> None:
        """guards(function) -> whether a name means something else than it did. The versions of the dicts save looking again."""
        a, f = Asm(1), self.imports
        kinds = [kind for kind, _ in self.kernels[index].guards]
        if not kinds:
            a.i32(0)
            return self.define(("guards", index), a)
        cache = self.m.alloc_data(bytes(40), align=8)

        def dicts() -> list[Callable[[], None]]:
            out: list[Callable[[], None]] = [lambda: (a.get(0), a.mem("load", FN_GLOBALS)), lambda: (a.get(0), a.mem("load", FN_BUILTINS))]
            return out + [lambda: self.held(a, 3)] if "M" in kinds else out
        version = a.local(I64)
        a.i32(1)
        for n, where in enumerate(dicts()):
            where()
            a.mem("lload", DICT_VERSION)
            a.tee(version)
            self.at(a, cache + 8 * n)
            a.mem("lload")
            a.ops("leq and_")
            # The low bits are the watchers'; a copied dict has version 0 until it changes
            a.get(version)
            a.i64(4095)
            a.ops("lgt_u and_")
        a.if_()
        a.i32(0)
        a.ops("ret")
        a.end()
        value = a.local(I32)
        differs = a.block()
        for n, kind in enumerate(kinds):
            name, expected = first + 2 * n, first + 2 * n + 1
            if kind == "B":
                a.get(0)
                a.mem("load", FN_GLOBALS)
                self.held(a, name)
                a.call(f["PyDict_GetItemWithError"])
                a.br_if(differs)
            if kind == "M":
                self.held(a, 3)
            else:
                a.get(0)
                a.mem("load", FN_BUILTINS if kind == "B" else FN_GLOBALS)
            self.held(a, name)
            a.call(f["PyDict_GetItemWithError"])
            a.tee(value)
            a.get(0) if kind == "S" else self.held(a, expected)
            a.ops("ne")
            a.br_if(differs)
        for n, where in enumerate(dicts()):
            self.at(a, cache + 8 * n)
            where()
            a.mem("lload", DICT_VERSION)
            a.mem("lstore")
        a.i32(0)
        a.ops("ret")
        a.end()
        a.i32(1)
        self.define(("guards", index), a)

    def _wrapper(self, index: int) -> None:
        """What Python calls: (function, arguments, their number, keywords)."""
        kernel, g, f, m = self.kernels[index], self.globals, self.imports, self.m
        codes, score = m.alloc_data(bytes(4 * MAX_CODES)), m.alloc_data(bytes(4))
        self.codes = codes
        params = kernel.params
        buffers = {n: m.alloc_data(bytes(44)) for n, kind in enumerate(params) if kind in BUFFERS}
        a = Asm(4)
        state, thing, count = a.local(I32), a.local(I32), a.local(I32)
        result = a.local(F64 if kernel.ret == "f" else I64)
        locals_: list[tuple[int, ...]] = []

        def release() -> None:
            for slot in buffers.values():
                self.at(a, slot)
                a.call(f["PyBuffer_Release"])

        def detach() -> None:
            a.get(0)
            a.gget(g["interpret"])
            a.call(f["PyFunction_SetVectorcall"])

        def interpret() -> None:
            a.get(0, 1, 2, 3)
            a.call(f["_PyFunction_Vectorcall"])
            a.ops("ret")
        fallback = a.block()
        away = a.block()
        a.get(3)
        a.br_if(fallback)
        # Another thing under the same function object, or somebody watching
        for n in range(MAX_CODES):
            self.at(a, codes + 4 * n)
            a.mem("load")
            a.get(0)
            a.mem("load", FN_CODE)
            a.ops("ne")
            a.if_()
        a.br(away)
        for n in range(MAX_CODES):
            a.end()
        a.call(f["PyThreadState_GetUnchecked"])
        a.tee(state)
        a.mem("load", TS_PROFILE)
        a.get(state)
        a.mem("load", TS_TRACE)
        a.ops("or_")
        a.br_if(away)
        a.get(state)
        a.mem("load", TS_BREAKER)
        a.i32(-256)
        a.ops("and_")
        self.at(a, self.version)
        a.mem("load")
        a.ops("ne")
        a.if_()
        a.get(state)
        a.call(self.functions["watched"])
        a.br_if(away)
        a.end()
        # As deep as the interpreter would go
        a.get(state)
        a.mem("load", TS_RECURSION)
        a.i32(1)
        a.ops("sub")
        a.tee(count)
        a.i32(1)
        a.ops("lt_s")
        a.br_if(fallback)
        a.get(count)
        a.i32(MAX_DEPTH)
        a.get(count)
        a.i32(MAX_DEPTH)
        a.ops("lt_s select")
        a.gset(g["limit"])
        a.get(0)
        a.call(self.functions["guards", index])
        a.br_if(fallback)
        for other in range(len(self.kernels)) if kernel.calls else ():
            if other != index:
                # The ones it may call are what they were, and so is what they look up
                self.held(a, self.members + 2 * other)
                a.tee(thing)
                a.mem("load", FN_CODE)
                self.held(a, self.members + 2 * other + 1)
                a.ops("ne")
                a.br_if(fallback)
                a.get(thing)
                a.call(self.functions["guards", other])
                a.br_if(fallback)
        a.get(2)
        a.i32(0x7FFFFFFF)
        a.ops("and_")
        a.tee(count)
        a.i32(len(params))
        a.ops("gt_u")
        a.br_if(fallback)
        failed = a.block()
        for n, kind in enumerate(params):
            # An argument, or its default
            a.get(count)
            a.i32(n)
            a.ops("gt_u")
            a.if_(I32)
            a.get(1)
            a.mem("load", 4 * n)
            a.else_()
            a.get(0)
            a.mem("load", FN_DEFAULTS)
            a.tee(thing)
            a.ops("eqz")
            a.br_if(failed)
            a.get(thing)
            a.mem("load", OB_SIZE)
            a.i32(len(params) - n)
            a.ops("lt_s")
            a.br_if(failed)
            a.get(thing, thing)
            a.mem("load", OB_SIZE)
            a.i32(len(params) - n)
            a.ops("sub")
            a.i32(2)
            a.ops("shl add")
            a.mem("load", TUPLE_ITEMS)
            a.end()
            a.set(thing)

            def must_be(name: str) -> None:
                a.get(thing)
                a.mem("load", OB_TYPE)
                a.gget(g[name])
                a.ops("ne")
                a.br_if(failed)
            if kind == "i":
                must_be("PyLong_Type")
                a.get(thing)
                a.call(self.functions["to_int"])
                locals_.append((a.local(I64),))
                a.set(locals_[-1][0])
                a.gget(g["overflow"])
                a.br_if(failed)
            elif kind == "b":
                a.get(thing)
                a.gget(g["_Py_TrueStruct"])
                a.ops("ne")
                a.get(thing)
                a.gget(g["_Py_FalseStruct"])
                a.ops("ne and_")
                a.br_if(failed)
                locals_.append((a.local(I64),))
                a.get(thing)
                a.gget(g["_Py_TrueStruct"])
                a.ops("eq extend_u")
                a.set(locals_[-1][0])
            elif kind == "f":
                must_be("PyFloat_Type")
                locals_.append((a.local(F64),))
                a.get(thing)
                a.mem("dload", FLOAT_VALUE)
                a.set(locals_[-1][0])
            elif kind == "n":
                a.get(thing)
                a.gget(g["_Py_NoneStruct"])
                a.ops("ne")
                a.br_if(failed)
                locals_.append(())
            else:
                pointer, length = a.local(I32), a.local(I32)
                locals_.append((pointer, length))
                if kind in BUFFERS:
                    a.get(thing)
                    a.mem("load", OB_TYPE)
                    a.gget(g["PyMemoryView_Type"])
                    a.ops("ne")
                    a.get(thing)
                    a.mem("load", OB_TYPE)
                    self.held(a, 0)
                    a.ops("ne and_")
                    a.br_if(failed)
                    slot = buffers[n]
                    a.get(thing)
                    self.at(a, slot)
                    a.i32(PYBUF_FORMAT_ND | (PYBUF_WRITABLE if n in kernel.stores or kernel.calls and self.stores else 0))
                    a.call(f["PyObject_GetBuffer"])
                    a.if_()
                    a.call(f["PyErr_Clear"])
                    a.br(failed)
                    a.end()
                    self.at(a, slot)
                    a.mem("load", BUF_NDIM)
                    a.i32(1)
                    a.ops("ne")
                    a.br_if(failed)
                    # One letter and a zero
                    self.at(a, slot)
                    a.mem("load", BUF_FORMAT)
                    a.tee(thing)
                    a.ops("eqz")
                    a.br_if(failed)
                    for offset in (0, 1):
                        a.get(thing)
                        a.mem("load8", offset)
                        a.i32(ord(BUFFERS[kind]) if offset == 0 else 0)
                        a.ops("ne")
                        a.br_if(failed)
                    self.at(a, slot)
                    a.mem("load")
                    a.set(pointer)
                    self.at(a, slot)
                    a.mem("load", BUF_LEN)
                    a.i32({1: 0, 4: 2, 8: 3}[RAW[kind]])
                    a.ops("shr_u")
                    a.set(length)
                    continue
                must_be("PyByteArray_Type" if kind == jit.TY_BYTEARRAY else "PyBytes_Type" if kind == jit.TY_BYTES else "PyList_Type")
                a.get(thing)
                if kind == jit.TY_BYTEARRAY:
                    a.call(f["PyByteArray_AsString"])
                elif kind == jit.TY_BYTES:
                    a.i32(BYTES_ITEMS)
                    a.ops("add")
                else:
                    a.mem("load", LIST_ITEMS)
                a.set(pointer)
                a.get(thing)
                a.mem("load", OB_SIZE)
                a.set(length)
        if self.stores:
            entry = 0
            a.i32(64)
            a.gset(g["enough"])
            for kind, local in zip(params, locals_):
                if kind not in jit.SEQ_TYPES or kind == jit.TY_BYTES:
                    continue
                size = RAW.get(kind, 4)
                at = self.table + 16 * entry
                entry += 1
                self.at(a, at)
                a.get(local[0])
                a.mem("store")
                self.at(a, at + 8)
                a.i32(0 if kind in LISTS else 1)
                a.mem("store")
                self.at(a, at + 4)
                a.get(local[1])
                a.i32({1: 0, 4: 2, 8: 3}[size])
                a.ops("shl")
                a.tee(thing)
                a.mem("store")
                a.gget(g["enough"])
                a.get(thing)
                a.i32(4)
                a.ops("shr_u add")
                a.gset(g["enough"])
            self.at(a, self.table + 16 * entry + 8)
            a.i32(-1)
            a.mem("store")
        for name in ("deopt", "depth", "deep", "waits"):
            a.i32(0)
            a.gset(g[name])
        a.i32(POLL_EVERY)
        a.gset(g["turns"])
        a.get(*(local for given in locals_ for local in given))
        a.call(self.functions[index])
        a.set(result)
        a.gget(g["deopt"])
        a.if_()
        if self.stores:
            a.call(self.functions["undo"])
        release()
        a.gget(g["deopt"])
        a.i32(3)
        a.ops("eq")
        a.if_()
        a.i32(0)
        a.ops("ret")
        a.end()
        a.gget(g["deep"])
        a.br_if(away)
        a.br(fallback)
        a.end()
        if self.stores:
            a.call(self.functions["commit"])
        release()
        self.at(a, self.ran)
        self.at(a, self.ran)
        a.mem("load")
        a.i32(1)
        a.ops("add")
        a.mem("store")
        self.at(a, score)
        a.mem("load")
        a.tee(thing)
        a.if_()
        self.at(a, score)
        a.get(thing)
        a.i32(1)
        a.ops("sub")
        a.mem("store")
        a.end()
        if len(kernel.ret) == 1:
            a.i32(TAGS[kernel.ret])
            a.get(result)
            if kernel.ret == "f":
                a.ops("bits")
        else:
            a.gget(g["tag"])
            a.get(result)
        a.call(self.functions["box"])
        a.ops("ret")
        a.end()  # failed
        release()
        a.br(fallback)
        a.end()  # away
        if self.no_fallback:
            a.gget(g["_Py_FalseStruct"])
            a.call(f["Py_IncRef"])
            a.gget(g["_Py_FalseStruct"])
            a.ops("ret")
        else:
            detach()
            interpret()
        a.end()  # fallback
        if self.no_fallback:
            a.gget(g["_Py_FalseStruct"])
            a.call(f["Py_IncRef"])
            a.gget(g["_Py_FalseStruct"])
        else:
            self.at(a, score)
            self.at(a, score)
            a.mem("load")
            a.i32(FALLBACK_COST)
            a.ops("add")
            a.tee(thing)
            a.mem("store")
            a.get(thing)
            a.i32(FALLBACK_LIMIT)
            a.ops("ge_s")
            a.if_()
            detach()
            a.end()
            a.get(0, 1, 2, 3)
            a.call(f["_PyFunction_Vectorcall"])
        self.define(("wrapper", index), a)

    def _attach(self, index: int, slot: int) -> None:
        """_attach(function, recursion limit): from now on calls of it come here."""
        g, f = self.globals, self.imports
        a = Asm(3)
        fn, code = a.local(I32), a.local(I32)
        a.get(1)
        a.mem("load")
        a.tee(fn)
        a.call(f["PyFunction_GetCode"])
        a.tee(code)
        a.get(fn)
        a.mem("load", FN_CODE)
        a.ops("ne")
        a.get(1)
        a.mem("load", 4)
        a.call(self.functions["to_int"])
        a.ops("wrap")
        a.call(f["PyThreadState_GetUnchecked"])
        a.mem("load", TS_RECURSION_LIMIT)
        a.ops("ne or_")
        a.if_()
        self._fail(a, "another layout")
        a.end()
        done = a.block()
        for n in range(MAX_CODES):
            self.at(a, self.codes + 4 * n)
            a.mem("load")
            a.get(code)
            a.ops("eq")
            a.br_if(done)
            self.at(a, self.codes + 4 * n)
            a.mem("load")
            a.ops("eqz")
            a.if_()
            self.at(a, self.codes + 4 * n)
            a.get(code)
            a.mem("store")
            a.get(code)
            a.call(f["Py_IncRef"])
            a.br(done)
            a.end()
        self._fail(a, "too many functions")
        a.end()
        a.get(fn)
        a.gget(g["__table_base"])
        a.i32(slot)
        a.ops("add")
        a.call(f["PyFunction_SetVectorcall"])
        self._none(a)
        self.define(("attach", index), a)

    def _fail(self, a: Asm, message: str) -> None:
        a.gget(self.globals["PyExc_SystemError"])
        a.mem("load")
        self.at(a, self.m.alloc_cstr(message))
        a.call(self.imports["PyErr_SetString"])
        a.i32(0)
        a.ops("ret")

    def _none(self, a: Asm) -> None:
        a.gget(self.globals["_Py_NoneStruct"])
        a.call(self.imports["Py_IncRef"])
        a.gget(self.globals["_Py_NoneStruct"])

    def build(self, name: str) -> bytes:
        m, f = self.m, self.functions
        self._numbers()
        self._undo()
        self._poll()
        self._watched()
        methods = [("_setup", m.add_table_func(f["setup"])), ("_runs", m.add_table_func(f["runs"]))]
        first = 4
        for index, kernel in enumerate(self.kernels):
            m.define_func(f[index], *kernel.build(self))
            self._guards(index, first)
            first += 2 * len(kernel.guards)
            self._wrapper(index)
            self._attach(index, m.add_table_func(f["wrapper", index]))
            methods.append((f"_attach{index}", m.add_table_func(f["attach", index])))
        a = Asm(3)
        for n in range(len(self.given)):
            self.at(a, self.slots + 4 * n)
            a.get(1)
            a.mem("load", 4 * n)
            a.mem("store")
        self._none(a)
        self.define("setup", a)
        a = Asm(3)
        self.at(a, self.ran)
        a.mem("load")
        a.ops("extend_u")
        a.call(self.imports["PyLong_FromLongLong"])
        self.define("runs", a)
        # PyInit_<name>
        table, module = m.alloc_data(bytes(jit.PYMETHODDEF_SIZE * (len(methods) + 1))), m.alloc_data(bytes(jit.PYMODULEDEF_SIZE))
        a = Asm(0)

        def fill(offset: int, value: Callable[[], None]) -> None:
            self.at(a, offset)
            value()
            a.mem("store")
        for n, (method, slot) in enumerate(methods):
            at, text = table + jit.PYMETHODDEF_SIZE * n, m.alloc_cstr(method)
            fill(at, lambda: self.at(a, text))
            fill(at + 4, lambda: (a.gget(self.globals["__table_base"]), a.i32(slot), a.ops("add")))
            fill(at + 8, lambda: a.i32(jit.METH_FASTCALL))
        text = m.alloc_cstr(name)
        fill(module, lambda: a.i32(1))
        fill(module + jit.PYMODULEDEF_M_NAME, lambda: self.at(a, text))
        fill(module + jit.PYMODULEDEF_M_SIZE, lambda: a.i32(-1))
        fill(module + jit.PYMODULEDEF_M_METHODS, lambda: self.at(a, table))
        self.at(a, module)
        a.i32(jit.PYTHON_API_VERSION)
        a.call(self.imports["PyModule_Create2"])
        self.define("init", a)
        m.export_func(f"PyInit_{name}", f["init"])
        return m.build(self.globals["__memory_base"], self.globals["__table_base"])


# ---------------------------------------------------------------------------
# Compiling
# ---------------------------------------------------------------------------

_KEPT: list[Any] = []
_MODULES: list[types.ModuleType] = []
_LIBRARIES: dict[str, tuple[types.ModuleType, list[dict[str, Any]]]] = {}


def runs() -> int:
    """How many calls ran in kernels to their end, so far."""
    return sum(module._runs() for module in _MODULES)


def _check() -> None:
    if sys.version_info[:2] != (3, 13) or sys.maxsize != (1 << 31) - 1 or sys.int_info.bits_per_digit != 30:
        raise CompileError("made for CPython 3.13 on wasm32")


def guess(fn: types.FunctionType, hints: dict[str, str]) -> list[str]:
    """The types to compile for: the hints, what the function's annotations say, else what its code does with a parameter."""
    code, insns, notes = fn.__code__, list(dis.get_instructions(fn)), fn.__annotations__
    read: set[int] = set()
    written: set[int] = set()
    for i, ins in enumerate(insns):
        if ins.opname in ("STORE_SUBSCR", "BINARY_SUBSCR"):
            # The sequence is pushed before the index: the first of a pair, or the variable before it
            back = [(prev.arg >> 4 if prev.opname == "LOAD_FAST_LOAD_FAST" else prev.arg, n) for n, prev in enumerate(insns[max(0, i - 5):i][::-1])
                    if prev.opname in ("LOAD_FAST", "LOAD_FAST_LOAD_FAST") and (prev.opname != "LOAD_FAST" or n > 0)]
            if back:
                (written if ins.opname == "STORE_SUBSCR" else read).add(back[0][0])
    out: list[str] = []
    for v, name in enumerate(code.co_varnames[: code.co_argcount]):
        kind = hints.get(name) or jit._ann_obj_to_type(notes.get(name))
        kind = kind or (jit.TY_BYTEARRAY if v in written else jit.TY_LIST_INT if v in read else jit.TY_INT)
        out.append(SCALARS.get(kind, kind))
    return out


def analyse(fns: list[types.FunctionType], params: list[list[str]]) -> list[Kernel]:
    """The kernels of `fns`, which may call each other, with all their types."""
    _check()
    kernels = [Kernel(fn, kinds, fns) for fn, kinds in zip(fns, params)]
    for kernel in kernels:
        kernel.family = kernels
        kernel.slots, kernel.labels = {}, {}
        kernel.pointers = kernel.lengths = dict.fromkeys(range(len(kernel.params)), 0)
        kernel.passing = kernel.bail = kernel.left = 0
    while any([kernel.analyse() for kernel in kernels]) and any(kernel.calls for kernel in kernels):
        pass
    for kernel in kernels:
        if kernel.ret == "":
            raise CompileError("never returns")
        if any(kernel.pins.get(n) != kernel.states.get(n) for n in kernel.headers if n in kernel.states):
            raise CompileError("types don't settle")
    return kernels


def _key(kernels: list[Kernel], no_fallback: bool = False) -> str:
    h = hashlib.sha256()
    for k in kernels:
        constants = [(type(c).__name__, repr(c)) for c in k.code.co_consts]
        guards = [(kind, name, type(value).__name__, repr(value) if type(value) in (int, float, bool) else "") for (kind, name), value in k.guards.items()]
        h.update(repr((k.fn.__name__, k.params, k.code.co_code, k.code.co_names, k.code.co_varnames, constants, guards, len(k.group), no_fallback)).encode())
    return h.hexdigest()[:24]


def compile_kernels(fns: list[types.FunctionType], params: list[list[str]], *, no_fallback: bool = False, osr: bool = False) -> list[dict[str, Any]]:
    """Compile `fns`, which may call each other, and let calls of them run what was compiled. CompileError leaves them as they are."""
    kernels = analyse(fns, params)
    key = _key(kernels, no_fallback=no_fallback) if len(fns) == 1 else ""
    known = _LIBRARIES.get(key)
    if known is not None:
        jit._STATS["cache_hits"] += 1
        module, infos = known
    else:
        library = Library(kernels, no_fallback=no_fallback)
        data = library.build("_cjit1")
        module = jit._load_or_cache_so("_cjit1", data)
        module._setup(*library.given)
        _KEPT.append(library.given)
        if not osr:
            _MODULES.append(module)
        infos = [{"name": k.fn.__qualname__, "tier": 1, "params": [(name, NAMES.get(kind, kind)) for name, kind in zip(k.code.co_varnames, k.params)],
                  "return": "|".join(NAMES[letter] for letter in k.ret)} for k in kernels]
        if key:
            _LIBRARIES[key] = module, infos
        if osr:
            jit._STATS["osr"] += len(fns)
            jit._STATS["wasm_bytes"] += len(data)
        else:
            jit._STATS["compiled"] += len(fns)
            jit._STATS["tier1"] += len(fns)
            jit._STATS["wasm_bytes"] += len(data)
            for info in infos:
                jit._STATS["functions"][info["name"]] = info
    for index, fn in enumerate(fns):
        try:
            getattr(module, f"_attach{index}")(fn, sys.getrecursionlimit())
        except SystemError as error:
            raise CompileError(str(error)) from None
    return infos
