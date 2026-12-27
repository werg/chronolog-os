#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""spill.py in.wasm out.wasm: make a WebAssembly program's native stack scannable by a conservative GC.

A collector that scans linear memory cannot see wasm locals or the operand stack. Around every call this stores
into a frame on the linear (C) stack every i32, i64 and f64 that the caller still holds: the locals that are
live after the call, and the whole operand stack, the call's arguments included. Stack values under a
block/loop/if/try_table are stored when it is entered. A pointer is held whole or as half of an i64; the frame
slots are 8 bytes, so a scan of 32-bit words sees both.

Needs the export __stack_pointer. Functions that set up the stack pointer themselves are left alone."""
import sys, time

I32, I64, F32, F64, V128 = 0x7F, 0x7E, 0x7D, 0x7C, 0x7B
FUNCREF, EXTERNREF, EXNREF = 0x70, 0x6F, 0x69
SPILLED = (I32, I64, F64)
NO_FRAME = {'_start', '_initialize', 'wasi_thread_start', '__wasi_thread_start', '__wasm_init_memory', '__wasm_init_tls',
            '__wasm_init_tls_memory', '__wasm_call_ctors', '__wasm_apply_data_relocs', '__wasm_apply_global_relocs'}

FRAME_BASE, FRAME_PER_LOCAL = 64, 8

def uleb(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1
        r |= (c & 0x7F) << s
        if c < 128: return r, i
        s += 7

def skip_leb(b, i):
    while b[i] >= 128: i += 1
    return i + 1

def enc(n):
    out = bytearray()
    while True:
        c = n & 0x7F; n >>= 7
        if n: out.append(c | 0x80)
        else: out.append(c); return bytes(out)

def senc(n):
    out = bytearray()
    while True:
        c = n & 0x7F; n >>= 7
        if (n == 0 and not c & 0x40) or (n == -1 and c & 0x40): out.append(c); return bytes(out)
        out.append(c | 0x80)

# numeric opcodes: (pops, result, may the result be a pointer)
NUM = {}
def _num(lo, hi, pops, res, ptr):
    for o in range(lo, hi + 1): NUM[o] = (pops, res, ptr)
_num(0x45, 0x45, 1, I32, False); _num(0x46, 0x4F, 2, I32, False); _num(0x50, 0x50, 1, I32, False); _num(0x51, 0x66, 2, I32, False)
_num(0x67, 0x69, 1, I32, False); _num(0x6A, 0x78, 2, I32, True); _num(0x79, 0x7B, 1, I64, False); _num(0x7C, 0x8A, 2, I64, True)
_num(0x8B, 0x91, 1, F32, False); _num(0x92, 0x98, 2, F32, False); _num(0x99, 0x9F, 1, F64, False); _num(0xA0, 0xA6, 2, F64, False)
_num(0xA7, 0xA7, 1, I32, True); _num(0xA8, 0xAB, 1, I32, False); _num(0xAC, 0xAD, 1, I64, True); _num(0xAE, 0xB1, 1, I64, False)
_num(0xB2, 0xB6, 1, F32, False); _num(0xB7, 0xBB, 1, F64, False); _num(0xBC, 0xBC, 1, I32, False); _num(0xBD, 0xBD, 1, I64, True)
_num(0xBE, 0xBE, 1, F32, False); _num(0xBF, 0xBF, 1, F64, True); _num(0xC0, 0xC1, 1, I32, False); _num(0xC2, 0xC4, 1, I64, False)
LOADS = {0x28: I32, 0x29: I64, 0x2A: F32, 0x2B: F64, 0x2C: I32, 0x2D: I32, 0x2E: I32, 0x2F: I32, 0x30: I64, 0x31: I64, 0x32: I64, 0x33: I64, 0x34: I64, 0x35: I64}
ATOMIC_T = (I32, I64, I32, I32, I64, I64, I64)

class Module:
    def __init__(self, data):
        assert data[:8] == b'\0asm\x01\0\0\0', 'not a wasm module'
        self.sections = []
        i = 8
        while i < len(data):
            sid = data[i]; n, j = uleb(data, i + 1)
            self.sections.append([sid, data[j:j + n]]); i = j + n
        self.types, self.func_types, self.global_types, self.table_types = [], [], [], []
        self.n_imported_funcs = 0
        self.sp = None
        self.names = {}
        for sid, s in self.sections:
            if sid == 1:
                n, i = uleb(s, 0)
                for _ in range(n):
                    assert s[i] == 0x60, 'only function types'
                    np, i = uleb(s, i + 1); p = tuple(s[i:i + np]); i += np
                    nr, i = uleb(s, i); r = tuple(s[i:i + nr]); i += nr
                    self.types.append((p, r))
            elif sid == 2:
                n, i = uleb(s, 0)
                for _ in range(n):
                    for _ in range(2):
                        l, i = uleb(s, i); i += l
                    kind = s[i]; i += 1
                    if kind == 0: t, i = uleb(s, i); self.func_types.append(t); self.n_imported_funcs += 1
                    elif kind == 1: self.table_types.append(s[i]); i = self.limits(s, i + 1)
                    elif kind == 2: i = self.limits(s, i)
                    elif kind == 3: self.global_types.append(s[i]); i += 2
                    elif kind == 4: i = skip_leb(s, i + 1)
                    else: raise ValueError('import kind %d' % kind)
            elif sid == 3:
                n, i = uleb(s, 0)
                for _ in range(n): t, i = uleb(s, i); self.func_types.append(t)
            elif sid == 4:
                n, i = uleb(s, 0)
                for _ in range(n): self.table_types.append(s[i]); i = self.limits(s, i + 1)
            elif sid == 6:
                n, i = uleb(s, 0)
                for _ in range(n):
                    self.global_types.append(s[i]); i += 2
                    while s[i] != 0x0B:
                        op = s[i]; i += 1
                        if op in (0x41, 0x42, 0x23, 0xD2): i = skip_leb(s, i)
                        elif op == 0x43: i += 4
                        elif op == 0x44: i += 8
                        elif op == 0xD0: i = skip_leb(s, i)
                        else: assert op in (0x6A, 0x6B, 0x6C, 0x7C, 0x7D, 0x7E), 'constant expression'
                    i += 1
            elif sid == 7:
                n, i = uleb(s, 0)
                for _ in range(n):
                    l, i = uleb(s, i); name = s[i:i + l]; i += l
                    kind = s[i]; idx, i = uleb(s, i + 1)
                    if kind == 3 and name == b'__stack_pointer': self.sp = idx
            elif sid == 0:
                l, i = uleb(s, 0)
                if s[i:i + l] == b'name':
                    i += l
                    while i < len(s):
                        sub = s[i]; size, i = uleb(s, i + 1)
                        if sub == 1:
                            n, j = uleb(s, i)
                            for _ in range(n):
                                idx, j = uleb(s, j); l2, j = uleb(s, j); self.names[idx] = s[j:j + l2].decode('utf8', 'replace'); j += l2
                        i += size
        assert self.sp is not None, 'the module must export __stack_pointer'

    @staticmethod
    def limits(s, i):
        flags = s[i]; i = skip_leb(s, i + 1)
        if flags & 1: i = skip_leb(s, i)
        return i

    def type_index(self, sig):
        if sig not in self.types: self.types.append(sig); self.types_changed = True
        return self.types.index(sig)

class Frame:
    __slots__ = ('op', 'params', 'results', 'height', 'dead', 'cont', 'header', 'catches', 'base', 'opener', 'has_call')
    def __init__(self, op, params, results, height, cont=None, header=None, catches=(), base=0, opener=None):
        self.op, self.params, self.results, self.height, self.cont, self.header, self.catches = op, params, results, height, cont, header, catches
        self.dead, self.base, self.opener, self.has_call = False, base, opener, False

def instrument(mod, type_index, body, stats):
    params, results = mod.types[type_index]
    n, i = uleb(body, 0)
    decls, local_types = [], list(params)
    for _ in range(n):
        c, i = uleb(body, i); t = body[i]; i += 1
        decls.append((c, t)); local_types += [t] * c
    code_start = i
    # Pass 1: stack types, control flow graph, and the places where something is to be stored.
    uses, defs, succ = [0], [0], [[]]
    def new_bb():
        uses.append(0); defs.append(0); succ.append([]); return len(uses) - 1
    bb = 0
    stack = []  # (type, may be a pointer)
    ctrl = [Frame(0x02, (), results, 0, cont=new_bb())]
    exit_bb = ctrl[0].cont
    calls = []    # [position, bb, entries, base]
    opens = {}    # position of block/loop/if/try_table -> (entries, base), if it has a call inside
    returns = []  # positions of return / return_call
    types, ftypes = mod.types, mod.func_types

    def pop(k=1):
        f = ctrl[-1]
        out = []
        for _ in range(k):
            if len(stack) > f.height: out.append(stack.pop())
            else:
                assert f.dead, 'stack underflow'
                out.append((None, False))
        return out
    def push(t, ptr=True): stack.append((t, ptr))
    def blocktype(j):
        b = body[j]
        if b == 0x40: return (), (), j + 1
        if b in (I32, I64, F32, F64, V128, FUNCREF, EXTERNREF, EXNREF): return (), (b,), j + 1
        t, j = uleb(body, j)
        return types[t][0], types[t][1], j
    def target(depth):
        f = ctrl[-1 - depth]
        return f.header if f.op == 0x03 else f.cont
    def label_arity(depth):
        f = ctrl[-1 - depth]
        return f.params if f.op == 0x03 else f.results
    def kill():
        nonlocal bb
        f = ctrl[-1]
        del stack[f.height:]; f.dead = True
        bb = new_bb()  # unreachable code
    def live_now(): return not ctrl[-1].dead
    def slots_of(entries): return sum(1 for t, p in entries if p and t in SPILLED)
    def exceptional(from_bb):
        for f in ctrl:
            for depth_target in f.catches: succ[from_bb].append(depth_target)
    def note_call():
        for f in ctrl: f.has_call = True

    size = len(body)
    while i < size:
        pos = i
        op = body[i]; i += 1
        if op == 0x20:
            x, i = uleb(body, i)
            if not defs[bb] >> x & 1: uses[bb] |= 1 << x
            push(local_types[x])
        elif op == 0x21 or op == 0x22:
            x, i = uleb(body, i); defs[bb] |= 1 << x
            v = pop()[0]
            if op == 0x22: stack.append((local_types[x], v[1]))
        elif op == 0x41: i = skip_leb(body, i); push(I32, False)
        elif op == 0x42: i = skip_leb(body, i); push(I64, False)
        elif op == 0x43: i += 4; push(F32, False)
        elif op == 0x44: i += 8; push(F64, False)
        elif op in LOADS:
            a = body[i]; i = skip_leb(body, i)
            if a & 0x40: i = skip_leb(body, i)
            i = skip_leb(body, i); pop(); push(LOADS[op], op in (0x28, 0x29, 0x2B))
        elif 0x36 <= op <= 0x3E:
            a = body[i]; i = skip_leb(body, i)
            if a & 0x40: i = skip_leb(body, i)
            i = skip_leb(body, i); pop(2)
        elif op in NUM:
            k, t, p = NUM[op]
            got = pop(k)
            # arithmetic on two constants is not a pointer
            push(t, p and any(g[1] for g in got))
        elif op == 0x23:
            x, i = uleb(body, i); push(mod.global_types[x], False)
        elif op == 0x24: i = skip_leb(body, i); pop()
        elif op == 0x02 or op == 0x03 or op == 0x04 or op == 0x1F:
            p, r, i = blocktype(i)
            catches = []
            if op == 0x1F:
                nc, i = uleb(body, i)
                for _ in range(nc):
                    kind = body[i]; i += 1
                    if kind < 2: i = skip_leb(body, i)
                    l, i = uleb(body, i); catches.append(target(l))
            entries = stack[ctrl[-1].height:]
            base = ctrl[-1].base
            cond_entries = entries
            if op == 0x04: pop()
            args = pop(len(p))[::-1]
            f = Frame(op, p, r, len(stack), cont=new_bb(), catches=catches, base=base, opener=pos)
            f.dead = False
            # what stays under the new block, and its parameters, stays stored
            f.base = base + slots_of(cond_entries)
            f_entries = (list(cond_entries), base)
            if live_now(): opens[pos] = [f_entries, f]
            dead_parent = ctrl[-1].dead
            if op == 0x03:
                f.header = new_bb(); succ[bb].append(f.header); bb = f.header
            elif op == 0x04:
                then = new_bb(); other = new_bb()
                succ[bb] += [then, other]; f.header = other; bb = then
            else:
                nxt = new_bb(); succ[bb].append(nxt); bb = nxt
            ctrl.append(f)
            f.dead = dead_parent
            for t, (at, ap) in zip(p, args): stack.append((t, ap))
        elif op == 0x05:
            f = ctrl[-1]
            succ[bb].append(f.cont)
            del stack[f.height:]
            for t in f.params: push(t)
            bb = f.header; f.header = None; f.op = 0x05
            f.dead = ctrl[-2].dead
        elif op == 0x0B:
            f = ctrl.pop()
            succ[bb].append(f.cont)
            if f.op == 0x04: succ[f.header].append(f.cont)  # an if without else
            del stack[f.height:]
            for t in f.results: push(t)
            bb = f.cont
            if not ctrl:
                assert i == size, 'code after the function end'
                break
        elif op == 0x0C:
            l, i = uleb(body, i); succ[bb].append(target(l)); kill()
        elif op == 0x0D:
            l, i = uleb(body, i); pop(); succ[bb].append(target(l))
            nxt = new_bb(); succ[bb].append(nxt); bb = nxt
        elif op == 0x0E:
            n_, i = uleb(body, i)
            pop()
            for _ in range(n_ + 1):
                l, i = uleb(body, i); succ[bb].append(target(l))
            kill()
        elif op == 0x0F:
            if live_now(): returns.append(pos)
            succ[bb].append(exit_bb); kill()
        elif op == 0x00: kill()
        elif op == 0x08:
            i = skip_leb(body, i); exceptional(bb); kill()
        elif op == 0x0A:
            exceptional(bb); kill()
        elif op in (0x10, 0x11, 0x12, 0x13):
            if op in (0x10, 0x12):
                x, i = uleb(body, i); sig = types[ftypes[x]]; extra = 0
            else:
                x, i = uleb(body, i); i = skip_leb(body, i); sig = types[x]; extra = 1
            if op >= 0x12:
                if live_now(): returns.append(pos)
                kill()
                continue
            if live_now():
                calls.append([pos, bb, stack[ctrl[-1].height:], ctrl[-1].base])
                note_call()
            pop(len(sig[0]) + extra)
            for t in sig[1]: push(t)
            exceptional(bb)
            nxt = new_bb(); succ[bb].append(nxt); bb = nxt
        elif op == 0x1A: pop()
        elif op == 0x1B or op == 0x1C:
            if op == 0x1C:
                nt, i = uleb(body, i); i += nt
            pop(); a, b = pop(2)
            stack.append((a[0] or b[0], a[1] or b[1]))
        elif op == 0x25:
            x, i = uleb(body, i); pop(); push(mod.table_types[x], False)
        elif op == 0x26: i = skip_leb(body, i); pop(2)
        elif op == 0x3F: i += 1; push(I32, False)
        elif op == 0x40: i += 1; pop(); push(I32, False)
        elif op == 0x01: pass
        elif op == 0xD0:
            t = body[i]; i += 1; push(t, False)
        elif op == 0xD1: pop(); push(I32, False)
        elif op == 0xD2: i = skip_leb(body, i); push(FUNCREF, False)
        elif op == 0xFC:
            sub, i = uleb(body, i)
            if sub < 8:
                pop(); push(I32 if sub < 4 else I64, False)
            elif sub == 8: i = skip_leb(body, skip_leb(body, i)); pop(3)
            elif sub == 9 or sub == 13: i = skip_leb(body, i)
            elif sub in (10, 12, 14): i = skip_leb(body, skip_leb(body, i)); pop(3)
            elif sub == 11: i = skip_leb(body, i); pop(3)
            elif sub == 15: i = skip_leb(body, i); pop(2); push(I32, False)
            elif sub == 16: i = skip_leb(body, i); push(I32, False)
            elif sub == 17: i = skip_leb(body, i); pop(3)
            else: raise ValueError('0xFC %d' % sub)
        elif op == 0xFE:
            sub, i = uleb(body, i)
            if sub == 3: i += 1; continue
            a = body[i]; i = skip_leb(body, i)
            if a & 0x40: i = skip_leb(body, i)
            i = skip_leb(body, i)
            if sub == 0: pop(2); push(I32, False)
            elif sub in (1, 2): pop(3); push(I32, False)
            elif 0x10 <= sub <= 0x16: pop(); push(ATOMIC_T[sub - 0x10])
            elif 0x17 <= sub <= 0x1D: pop(2)
            elif 0x1E <= sub <= 0x47: pop(2); push(ATOMIC_T[(sub - 0x1E) % 7])
            elif 0x48 <= sub <= 0x4E: pop(3); push(ATOMIC_T[(sub - 0x48) % 7])
            else: raise ValueError('0xFE %d' % sub)
        else:
            raise ValueError('opcode 0x%02x' % op)
    assert not ctrl, 'unbalanced blocks'
    if not calls: return body

    # Liveness of locals, backwards to a fixed point.
    nbb = len(uses)
    live_in = [0] * nbb
    preds = [[] for _ in range(nbb)]
    for a in range(nbb):
        for b in succ[a]: preds[b].append(a)
    work = list(range(nbb)); queued = [True] * nbb
    while work:
        a = work.pop(); queued[a] = False
        out = 0
        for b in succ[a]: out |= live_in[b]
        new = uses[a] | (out & ~defs[a])
        if new != live_in[a]:
            live_in[a] = new
            for p in preds[a]:
                if not queued[p]: queued[p] = True; work.append(p)
    mask = 0
    for x, t in enumerate(local_types):
        if t in SPILLED: mask |= 1 << x

    fp = len(local_types)
    temps = {}   # type -> list of temp local indices
    extra_locals = [I32]
    def temp(t, k):
        pool = temps.setdefault(t, [])
        while len(pool) <= k:
            pool.append(fp + len(extra_locals)); extra_locals.append(t)
        return pool[k]
    STORE = {I32: b'\x36\x02', I64: b'\x37\x03', F64: b'\x39\x03'}
    get_fp = b'\x20' + enc(fp)
    max_slots = 0

    def store(entries, base, live):
        """Code that stores the operand stack entries of the current block, then the live locals, from slot `base`."""
        nonlocal max_slots
        out = bytearray()
        slot = base
        want = [k for k, (t, p) in enumerate(entries) if p and t in SPILLED]
        if want:
            low = want[0]
            count = {}
            held = []  # temps, top of stack first
            for k in range(len(entries) - 1, low - 1, -1):
                t = entries[k][0]
                assert t is not None
                c = count.get(t, 0); count[t] = c + 1
                x = temp(t, c); held.append(x); out += b'\x21' + enc(x)
            for x, k in zip(reversed(held), range(low, len(entries))):
                t, p = entries[k]
                if p and t in SPILLED:
                    out += get_fp + b'\x20' + enc(x) + STORE[t] + enc(slot * 8); slot += 1
                out += b'\x20' + enc(x)
        while live:
            low_bit = live & -live
            x = low_bit.bit_length() - 1; live ^= low_bit
            out += get_fp + b'\x20' + enc(x) + STORE[local_types[x]] + enc(slot * 8); slot += 1
        max_slots = max(max_slots, slot)
        return bytes(out)

    inserts = []
    for pos, (f_entries, frame) in opens.items():
        if frame.has_call:
            entries, base = f_entries
            if any(p and t in SPILLED for t, p in entries):
                inserts.append((pos, 0, store(entries, base, 0)))
    for pos, cbb, entries, base in calls:
        live = 0
        for b in succ[cbb]: live |= live_in[b]
        inserts.append((pos, 0, store(entries, base, live & mask)))
    stats['calls'] += len(calls)
    # JSC finds out how deep it is from the linear stack alone (StackCheck), but recursion also takes the host engine's
    # stack, by frames that grow with a function's locals. So a function that calls takes linear stack by its locals too,
    # and a recursion meets JSC's limit (a RangeError) before the host's (a trap).
    pad = min(16384, FRAME_BASE + FRAME_PER_LOCAL * len(local_types)) if calls else 0
    if max_slots == 0 and not pad: return body
    stats['framed'] += 1
    stats['max_slots'] = max(stats['max_slots'], max_slots)
    bytes_ = (max(max_slots * 8, pad) + 15) & ~15

    # Pass 2: put it together.
    sp = enc(mod.sp)
    if not results: bt = b'\x40'
    elif len(results) == 1: bt = bytes([results[0]])
    else: bt = senc(mod.type_index(((), results)))
    restore = get_fp + b'\x41' + senc(bytes_) + b'\x6a\x24' + sp
    groups = list(decls)
    for t in extra_locals:
        if groups and groups[-1][1] == t: groups[-1] = (groups[-1][0] + 1, t)
        else: groups.append((1, t))
    out = bytearray(enc(len(groups)))
    for c, t in groups: out += enc(c) + bytes([t])
    out += b'\x23' + sp + b'\x41' + senc(bytes_) + b'\x6b\x22' + enc(fp) + b'\x24' + sp
    out += b'\x02' + bt
    # returns become branches to the wrapping block; their depth is that of the blocks around them
    edits = [(pos, 0, code) for pos, _, code in inserts]
    ret = set(returns)
    depth_at = {}
    if ret:
        depth_at = block_depths(body, code_start, ret)
    for pos in ret:
        if body[pos] == 0x0F: edits.append((pos, 1, b'\x0c' + enc(depth_at[pos])))
        else: edits.append((pos, 0, restore))
    edits.sort(key=lambda e: e[0])
    at = code_start
    for pos, cut, code in edits:
        out += body[at:pos]; out += code; at = pos + cut
    out += body[at:]      # ends with the function's end, which now ends the wrapping block
    out += restore + b'\x0b'
    return bytes(out)

def block_depths(body, start, wanted):
    """How many blocks enclose each of the wanted positions."""
    depth, i, found = 0, start, {}
    while i < len(body) and len(found) < len(wanted):
        if i in wanted: found[i] = depth
        op = body[i]; i = skip_instruction(body, i)
        if op in (0x02, 0x03, 0x04, 0x1F): depth += 1
        elif op == 0x0B: depth -= 1
    return found

def skip_instruction(b, i):
    op = b[i]; i += 1
    def memarg(i):
        a = b[i]; i = skip_leb(b, i)
        if a & 0x40: i = skip_leb(b, i)
        return skip_leb(b, i)
    if op in (0x02, 0x03, 0x04): return skip_leb(b, i)
    if op == 0x1F:
        i = skip_leb(b, i); n, i = uleb(b, i)
        for _ in range(n):
            kind = b[i]; i += 1
            if kind < 2: i = skip_leb(b, i)
            i = skip_leb(b, i)
        return i
    if op in (0x08, 0x0C, 0x0D, 0x10, 0x12, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x41, 0x42, 0xD0, 0xD2): return skip_leb(b, i)
    if op in (0x11, 0x13): return skip_leb(b, skip_leb(b, i))
    if op == 0x0E:
        n, i = uleb(b, i)
        for _ in range(n + 1): i = skip_leb(b, i)
        return i
    if op == 0x1C:
        n, i = uleb(b, i); return i + n
    if 0x28 <= op <= 0x3E: return memarg(i)
    if op in (0x3F, 0x40): return i + 1
    if op == 0x43: return i + 4
    if op == 0x44: return i + 8
    if op == 0xFC:
        sub, i = uleb(b, i)
        for _ in range({8: 2, 9: 1, 10: 2, 11: 1, 12: 2, 13: 1, 14: 2, 15: 1, 16: 1, 17: 1}.get(sub, 0)): i = skip_leb(b, i)
        return i
    if op == 0xFE:
        sub, i = uleb(b, i)
        return i + 1 if sub == 3 else memarg(i)
    return i

def main():
    start = time.time()
    data = open(sys.argv[1], 'rb').read()
    mod = Module(data)
    mod.types_changed = False
    stats = {'calls': 0, 'framed': 0, 'max_slots': 0}
    for section in mod.sections:
        if section[0] != 10: continue
        s = section[1]
        n, i = uleb(s, 0)
        out = bytearray(enc(n))
        for k in range(n):
            size, i = uleb(s, i)
            body = s[i:i + size]; i += size
            index = mod.n_imported_funcs + k
            name = mod.names.get(index, '')
            if name not in NO_FRAME:
                try:
                    body = instrument(mod, mod.func_types[index], body, stats)
                except Exception as e:
                    raise SystemExit('spill.py: function %d %s: %r' % (index, name, e))
            out += enc(len(body)) + body
        section[1] = bytes(out)
        stats['functions'] = n
    if mod.types_changed:
        for section in mod.sections:
            if section[0] == 1:
                section[1] = enc(len(mod.types)) + b''.join(b'\x60' + enc(len(p)) + bytes(p) + enc(len(r)) + bytes(r) for p, r in mod.types)
    with open(sys.argv[2], 'wb') as f:
        f.write(data[:8])
        for sid, s in mod.sections: f.write(bytes([sid]) + enc(len(s)) + s)
    print('spill.py: %(functions)d functions, %(framed)d with a frame, %(calls)d calls, at most %(max_slots)d slots' % stats,
          '%d -> %d bytes, %.0f s' % (len(data), sum(len(s) + 6 for _, s in mod.sections) + 8, time.time() - start))

if __name__ == '__main__':
    main()
