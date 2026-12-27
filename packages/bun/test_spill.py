#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Unit tests for spill.py and port/link/exempt.py (Part 1.2.4: ICU/SQLite/BoringSSL spill exemption)."""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, 'port', 'link'))

import spill  # noqa: E402
import exempt as exempt_mod  # noqa: E402


def section(sid: int, payload: bytes) -> bytes:
    return bytes([sid]) + spill.enc(len(payload)) + payload


def encode_str(s: str) -> bytes:
    b = s.encode('utf8')
    return spill.enc(len(b)) + b


def encode_body(locals_decls: list[tuple[int, int]], code: bytes) -> bytes:
    out = bytearray(spill.enc(len(locals_decls)))
    for count, valtype in locals_decls:
        out += spill.enc(count) + bytes([valtype])
    out += code + b'\x0b'  # end
    return bytes(out)


def parse_instructions(body: bytes) -> list[tuple[int, bytes]]:
    """Decode a Wasm function body into (opcode, raw_instruction_bytes) pairs."""
    n, i = spill.uleb(body, 0)
    for _ in range(n):
        i = spill.skip_leb(body, i) + 1
    insns = []
    while i < len(body):
        op = body[i]
        nxt = spill.skip_instruction(body, i)
        insns.append((op, body[i:nxt]))
        i = nxt
    return insns


def extract_bodies_by_name(wasm: bytes) -> dict[str, bytes]:
    mod = spill.Module(wasm)
    code_sec = next(s for sid, s in mod.sections if sid == 10)
    n, i = spill.uleb(code_sec, 0)
    result = {}
    for k in range(n):
        sz, i = spill.uleb(code_sec, i)
        body = code_sec[i:i + sz]
        i += sz
        idx = mod.n_imported_funcs + k
        result[mod.names[idx]] = body
    return result


def count_spill_stores(body: bytes) -> int:
    """Count i32.store (0x36), i64.store (0x37), f64.store (0x39) instructions in a function body."""
    return sum(1 for op, _ in parse_instructions(body) if op in (0x36, 0x37, 0x39))


def has_stack_frame(body: bytes, sp_global: int = 0) -> bool:
    """Check whether the function adjusts and restores __stack_pointer (recursion guard frame)."""
    insns = parse_instructions(body)
    sp_gets = sum(1 for op, raw in insns if op == 0x23 and spill.uleb(raw, 1)[0] == sp_global)
    sp_sets = sum(1 for op, raw in insns if op == 0x24 and spill.uleb(raw, 1)[0] == sp_global)
    return sp_gets >= 1 and sp_sets >= 2


def build_synthetic_module() -> bytes:
    """Build a minimal valid Wasm module exercising exempt libraries, wrappers, JSC/Bun funcs, and leaves.

    Function indices:
      0: (import) env.gc_host () -> ()
      1: u_strToUpper_77 (i32, i64) -> i64                           [ICU C]
      2: icu_77::Collator::compare(char16_t const*, int) const       [ICU C++]
      3: sqlite3_step (i32, i64) -> i64                              [SQLite C, calls call_indirect]
      4: sqlite3VdbeExec (i32, i64) -> i64                           [SQLite static C, calls call_indirect]
      5: EVP_DigestInit_ex (i32, i64) -> i64                         [BoringSSL C, calls call_indirect]
      6: bssl::ssl_handshake(bssl::SSL_HANDSHAKE*)                   [BoringSSL C++, calls call_indirect]
      7: JSC::JSObject::get(JSC::JSGlobalObject*, unsigned int)      [JSC C++, non-exempt]
      8: bun_jsc::JSValue::call                                      [cell-holding Rust, non-exempt]
      9: bun_format::print                                           [plain Rust, non-holding]
     10: Bun::SQLite::customFunctionTrampoline                       [wrapper calling sqlite3_step + holding JSValue]
     11: Bun::USockets::verifyCallback                               [wrapper calling bssl::ssl_handshake + call_indirect]
     12: std::__2::vector<void*>::push_back(void* const&)            [blocked std:: symbol, must NEVER be exempt]
     13: leaf_add (i32, i32) -> i32                                  [no calls: no frame, no spills]
     14: _start () -> ()                                             [NO_FRAME]
    """
    # Types:
    # 0: () -> ()
    # 1: (i32, i64) -> i64
    # 2: (i32, i32) -> i32
    types = [
        ((), ()),
        ((spill.I32, spill.I64), (spill.I64,)),
        ((spill.I32, spill.I32), (spill.I32,)),
    ]
    type_sec = bytearray(spill.enc(len(types)))
    for params, results in types:
        type_sec += b'\x60' + spill.enc(len(params)) + bytes(params) + spill.enc(len(results)) + bytes(results)

    # Import 0: env.gc_host : type 0
    import_sec = spill.enc(1) + encode_str('env') + encode_str('gc_host') + b'\x00' + spill.enc(0)

    # Defined functions: 1..14
    defined = [
        ('u_strToUpper_77', 1),
        ('icu_77::Collator::compare(char16_t const*, int) const', 1),
        ('sqlite3_step', 1),
        ('sqlite3VdbeExec', 1),
        ('EVP_DigestInit_ex', 1),
        ('bssl::ssl_handshake(bssl::SSL_HANDSHAKE*)', 1),
        ('JSC::JSObject::get(JSC::JSGlobalObject*, unsigned int)', 1),
        ('bun_jsc::JSValue::call', 1),
        ('bun_format::print', 1),
        ('Bun::SQLite::customFunctionTrampoline', 1),
        ('Bun::USockets::verifyCallback', 1),
        ('std::__2::vector<void*>::push_back(void* const&)', 1),
        ('leaf_add', 2),
        ('_start', 0),
    ]
    func_sec = spill.enc(len(defined)) + b''.join(spill.enc(t) for _, t in defined)

    # Table 0: funcref min 1
    table_sec = spill.enc(1) + bytes([spill.FUNCREF, 0x00]) + spill.enc(1)
    # Memory 0: min 1 page
    mem_sec = spill.enc(1) + b'\x00' + spill.enc(1)
    # Global 0: mutable i32 = 65536 (__stack_pointer)
    global_sec = spill.enc(1) + bytes([spill.I32, 0x01, 0x41]) + spill.senc(65536) + b'\x0b'
    # Export __stack_pointer -> global 0
    export_sec = spill.enc(1) + encode_str('__stack_pointer') + b'\x03' + spill.enc(0)

    # Body helper: calls call_indirect type 0 (index 0) while holding params 0 (i32) and 1 (i64) live after the call.
    # local.get 0; drop; i32.const 0; call_indirect type=0 table=0; local.get 1; local.get 0; i64.extend_i32_u; i64.add
    collecting_indirect_body = encode_body(
        [],
        b'\x41\x00'        # i32.const 0 (table index)
        b'\x11\x00\x00'    # call_indirect (type 0, table 0)
        b'\x20\x01'        # local.get 1 (i64 param live across call!)
        b'\x20\x00'        # local.get 0 (i32 param live across call!)
        b'\xad'            # i64.extend_i32_u
        b'\x7c'            # i64.add
    )

    # Wrapper calling sqlite3_step (func index 3) while holding param 0 (i32) and param 1 (i64) live across the call.
    # Because sqlite3_step executes call_indirect, may_collect[3] is True, so this wrapper MUST spill!
    wrapper_calls_sqlite_body = encode_body(
        [],
        b'\x20\x00'        # local.get 0
        b'\x20\x01'        # local.get 1
        b'\x10\x03'        # call 3 (sqlite3_step)
        b'\x20\x00'        # local.get 0 (live after call!)
        b'\xad'            # i64.extend_i32_u
        b'\x7c'            # i64.add
    )

    # Wrapper calling bssl::ssl_handshake (func index 6) and then call_indirect while holding live pointers.
    wrapper_calls_bssl_body = encode_body(
        [],
        b'\x20\x00'        # local.get 0
        b'\x20\x01'        # local.get 1
        b'\x10\x06'        # call 6 (bssl::ssl_handshake)
        b'\x41\x00'        # i32.const 0
        b'\x11\x00\x00'    # call_indirect
        b'\x20\x00'        # local.get 0 (live after both calls!)
        b'\xad'            # i64.extend_i32_u
        b'\x7c'            # i64.add
    )

    leaf_body = encode_body([], b'\x20\x00\x20\x01\x6a')
    start_body = encode_body([], b'\x10\x00')  # call env.gc_host

    bodies = [
        collecting_indirect_body,   # 1: u_strToUpper_77
        collecting_indirect_body,   # 2: icu_77::Collator::compare(...)
        collecting_indirect_body,   # 3: sqlite3_step
        collecting_indirect_body,   # 4: sqlite3VdbeExec
        collecting_indirect_body,   # 5: EVP_DigestInit_ex
        collecting_indirect_body,   # 6: bssl::ssl_handshake(...)
        collecting_indirect_body,   # 7: JSC::JSObject::get(...)
        collecting_indirect_body,   # 8: bun_jsc::JSValue::call
        collecting_indirect_body,   # 9: bun_format::print
        wrapper_calls_sqlite_body,  # 10: Bun::SQLite::customFunctionTrampoline
        wrapper_calls_bssl_body,    # 11: Bun::USockets::verifyCallback
        collecting_indirect_body,   # 12: std::__2::vector<void*>::push_back(...)
        leaf_body,                  # 13: leaf_add
        start_body,                 # 14: _start
    ]
    code_sec = bytearray(spill.enc(len(bodies)))
    for b in bodies:
        code_sec += spill.enc(len(b)) + b

    # Name section (custom section 0, name = "name", subsection 1 = function names)
    func_names = [(0, 'gc_host')] + [(1 + k, name) for k, (name, _) in enumerate(defined)]
    sub1 = bytearray(spill.enc(len(func_names)))
    for idx, name in func_names:
        sub1 += spill.enc(idx) + encode_str(name)
    name_payload = encode_str('name') + b'\x01' + spill.enc(len(sub1)) + bytes(sub1)

    return (
        b'\x00asm\x01\x00\x00\x00'
        + section(1, bytes(type_sec))
        + section(2, import_sec)
        + section(3, func_sec)
        + section(4, table_sec)
        + section(5, mem_sec)
        + section(6, global_sec)
        + section(7, export_sec)
        + section(10, bytes(code_sec))
        + section(0, name_payload)
    )


class TestSpillExemptions(unittest.TestCase):
    def setUp(self):
        self.wasm = build_synthetic_module()
        self.holding = {'bun_jsc'}
        self.exempt = {
            'u_strToUpper_77',
            'icu_77::Collator::compare(char16_t const*, int) const',
            'sqlite3_step',
            'sqlite3VdbeExec',
            'EVP_DigestInit_ex',
            'bssl::ssl_handshake(bssl::SSL_HANDSHAKE*)',
            # Intentionally include a blocked C++ stdlib symbol to verify defense-in-depth rejects it.
            'std::__2::vector<void*>::push_back(void* const&)',
        }

    def test_exempt_libraries_omit_spills_but_keep_recursion_frame(self):
        out, stats = spill.process_module(self.wasm, holding=self.holding, exempt=self.exempt)
        bodies = extract_bodies_by_name(out)

        exempt_names = [
            'u_strToUpper_77',
            'icu_77::Collator::compare(char16_t const*, int) const',
            'sqlite3_step',
            'sqlite3VdbeExec',
            'EVP_DigestInit_ex',
            'bssl::ssl_handshake(bssl::SSL_HANDSHAKE*)',
        ]
        for name in exempt_names:
            self.assertEqual(count_spill_stores(bodies[name]), 0, f'{name} must not emit GC spill stores')
            self.assertTrue(has_stack_frame(bodies[name]), f'{name} must keep recursion stack-guard frame')

        self.assertEqual(stats['exempt'], len(exempt_names))
        self.assertEqual(stats['plain'], 1)  # bun_format::print
        self.assertEqual(count_spill_stores(bodies['bun_format::print']), 0)
        self.assertTrue(has_stack_frame(bodies['bun_format::print']))

    def test_non_exempt_jsc_and_bun_functions_still_spill(self):
        out, _ = spill.process_module(self.wasm, holding=self.holding, exempt=self.exempt)
        bodies = extract_bodies_by_name(out)

        for name in (
            'JSC::JSObject::get(JSC::JSGlobalObject*, unsigned int)',
            'bun_jsc::JSValue::call',
        ):
            self.assertGreaterEqual(
                count_spill_stores(bodies[name]), 2,
                f'{name} must spill both live i32 and i64 pointer locals',
            )
            self.assertTrue(has_stack_frame(bodies[name]))

    def test_wrappers_calling_exempt_libraries_and_js_callbacks_still_spill(self):
        out, _ = spill.process_module(self.wasm, holding=self.holding, exempt=self.exempt)
        bodies = extract_bodies_by_name(out)

        # Wrapper calling sqlite3_step (which reaches call_indirect) must spill its live pointers!
        self.assertGreaterEqual(
            count_spill_stores(bodies['Bun::SQLite::customFunctionTrampoline']), 2,
            'SQLite wrapper calling into exempt sqlite3_step must still spill live pointers',
        )
        # Wrapper calling bssl::ssl_handshake and call_indirect must spill its live pointers!
        self.assertGreaterEqual(
            count_spill_stores(bodies['Bun::USockets::verifyCallback']), 2,
            'BoringSSL wrapper calling bssl::ssl_handshake + JS callback must still spill live pointers',
        )

    def test_stdlib_symbol_never_exempted_even_if_listed(self):
        out, _ = spill.process_module(self.wasm, holding=self.holding, exempt=self.exempt)
        bodies = extract_bodies_by_name(out)

        name = 'std::__2::vector<void*>::push_back(void* const&)'
        self.assertGreaterEqual(
            count_spill_stores(bodies[name]), 2,
            'C++ stdlib symbol must never be exempted from GC spilling',
        )

    def test_leaf_and_no_frame_untouched(self):
        out, _ = spill.process_module(self.wasm, holding=self.holding, exempt=self.exempt)
        orig = extract_bodies_by_name(self.wasm)
        after = extract_bodies_by_name(out)

        self.assertEqual(after['leaf_add'], orig['leaf_add'])
        self.assertEqual(after['_start'], orig['_start'])

    def test_a_vector_that_may_hold_pointers_is_stored_whole(self):
        i32, v128, enc = spill.I32, spill.V128, spill.enc
        types = [((i32, i32), (i32,)), ((), ())]
        call = b'\x41\x00\x11\x01\x00'  # call_indirect of type 1: may collect
        def run(value: bytes) -> list[tuple[int, bytes]]:
            # v = value; call(); return v's first lane + the second parameter
            code = value + b'\x21\x02' + call + b'\x20\x02\xfd\x1b\x00\x20\x01\x6a'
            wasm = b'\0asm\x01\0\0\0' + section(1, enc(2) + b''.join(b'\x60' + enc(len(p)) + bytes(p) + enc(len(r)) + bytes(r) for p, r in types)) \
                + section(3, b'\x01\x00') + section(4, b'\x01\x70\x00\x01') + section(5, b'\x01\x00\x01') + section(6, b'\x01\x7f\x01\x41\x80\x80\x04\x0b') \
                + section(7, b'\x01' + encode_str('__stack_pointer') + b'\x03\x00') + section(10, b'\x01' + (lambda b: enc(len(b)) + b)(encode_body([(1, v128)], code)))
            out, _ = spill.process_module(wasm)
            section_ = next(s for sid, s in spill.Module(out).sections if sid == 10)
            size, at = spill.uleb(section_, 1)
            return parse_instructions(section_[at:at + size])
        def stores(insns: list[tuple[int, bytes]]) -> list[tuple[int, int]]:
            """(slot, slots) of each store before the call"""
            found = []
            for op, raw in insns:
                if op == 0x11: break
                if op == 0x36: found.append((spill.uleb(raw, 2)[0] // 8, 1))
                if op == 0xFD and raw[1] == 0x0B: found.append((spill.uleb(raw, 3)[0] // 8, 2))
            return found
        two_pointers = stores(run(b'\x20\x00\xfd\x11\x20\x01\xfd\x1c\x01'))  # splat a, then b into lane 1
        self.assertEqual(sorted(two for _, two in two_pointers), [1, 2])
        taken = [slot + k for slot, n in two_pointers for k in range(n)]
        self.assertEqual(len(taken), len(set(taken)), 'slots overlap')
        # bytes that were compared are no pointers, and a constant is none
        self.assertEqual([n for _, n in stores(run(b'\xfd\x0c' + bytes(16)))], [1])

    def test_cli_end_to_end_and_dash_for_no_crates(self):
        with tempfile.TemporaryDirectory() as tmp:
            in_p = os.path.join(tmp, 'in.wasm')
            out_p = os.path.join(tmp, 'out.wasm')
            crates_p = os.path.join(tmp, 'crates.txt')
            exempt_p = os.path.join(tmp, 'exempt.txt')
            with open(in_p, 'wb') as f:
                f.write(self.wasm)
            with open(crates_p, 'w', encoding='utf8') as f:
                f.write('bun_jsc\n')
            with open(exempt_p, 'w', encoding='utf8') as f:
                f.write('# comment line\n' + '\n'.join(sorted(self.exempt)) + '\n')

            proc = subprocess.run(
                [sys.executable, os.path.join(HERE, 'spill.py'), in_p, out_p, crates_p, exempt_p],
                check=True, capture_output=True, text=True,
            )
            self.assertIn('6 exempt library', proc.stdout)
            with open(out_p, 'rb') as f:
                bodies = extract_bodies_by_name(f.read())
            self.assertEqual(count_spill_stores(bodies['sqlite3_step']), 0)
            self.assertGreaterEqual(count_spill_stores(bodies['Bun::SQLite::customFunctionTrampoline']), 2)

            # Passing '-' for crates still applies exempt list while spilling bun_format::print.
            out2_p = os.path.join(tmp, 'out2.wasm')
            subprocess.run(
                [sys.executable, os.path.join(HERE, 'spill.py'), in_p, out2_p, '-', exempt_p],
                check=True, capture_output=True, text=True,
            )
            with open(out2_p, 'rb') as f:
                bodies2 = extract_bodies_by_name(f.read())
            self.assertEqual(count_spill_stores(bodies2['sqlite3_step']), 0)
            self.assertGreaterEqual(count_spill_stores(bodies2['bun_format::print']), 2)


class TestExemptHelper(unittest.TestCase):
    def test_parse_nm_and_collision_subtraction(self):
        exempt_nm = """
libicui18n.a[coll.o]:
00000001 T icu_77::Collator::compare(char16_t const*, int) const
         W icu_77::UMemory::operator new(unsigned long)
         T u_strToUpper_77
         D icudt77_dat

sqlite3.c.o:
         T sqlite3_step
         t sqlite3VdbeExec
         t helper_collision
         W std::__2::vector<void*>::push_back(void* const&)
         W operator new(unsigned long)

boringssl.o:
         T EVP_DigestInit_ex
         t bssl::ssl_handshake(bssl::SSL_HANDSHAKE*)
"""
        other_nm = """
bun_sqlite.o:
         T Bun::SQLite::customFunctionTrampoline
         t helper_collision
"""
        exempt_syms = exempt_mod.parse_nm_functions(exempt_nm)
        other_syms = exempt_mod.parse_nm_functions(other_nm)
        safe = set(exempt_mod.filter_exempt(exempt_syms, other_syms))

        self.assertIn('icu_77::Collator::compare(char16_t const*, int) const', safe)
        self.assertIn('u_strToUpper_77', safe)
        self.assertIn('sqlite3_step', safe)
        self.assertIn('sqlite3VdbeExec', safe)
        self.assertIn('EVP_DigestInit_ex', safe)
        self.assertIn('bssl::ssl_handshake(bssl::SSL_HANDSHAKE*)', safe)

        # Data symbol ignored:
        self.assertNotIn('icudt77_dat', safe)
        # Colliding static helper excluded:
        self.assertNotIn('helper_collision', safe)
        # Blocked stdlib / runtime symbols excluded:
        self.assertNotIn('std::__2::vector<void*>::push_back(void* const&)', safe)
        self.assertNotIn('operator new(unsigned long)', safe)


if __name__ == '__main__':
    unittest.main(verbosity=2)
