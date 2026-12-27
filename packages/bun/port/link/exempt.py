#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""exempt.py <llvm-nm> <out> --exempt <obj-or-archive>... --other <obj-or-archive>...:
exact defined function symbol names from libraries exempt from GC stack spilling (ICU, SQLite, BoringSSL).

Why exact symbol extraction (and set difference against non-exempt objects):
- Never relies on fragile symbol-prefix guessing (e.g. `u_*` or `sqlite*`).
- Collects both mangled and demangled names from `llvm-nm --defined-only` so C functions and
  `wasm-ld`-demangled C++ functions (e.g. `icu_77::...`, `bssl::...`) match the Wasm `name` section.
- Subtracts every function name defined in any non-exempt object/archive (`--other`), so a local
  (`static`) or weak COMDAT function in an exempt library can never collide with a same-named
  function in Bun, JSC, WTF, or Rust.
- Explicitly excludes C++ standard library / runtime symbols (`std::`, `operator new`, `operator delete`,
  `__cxa_`, `__clang_call_terminate`) as defense-in-depth."""
import subprocess, sys

BLOCKED_PREFIXES = (
    'std::',
    '_ZNSt',
    '_ZNKSt',
    '_ZSt',
    'operator new',
    'operator delete',
    '_Znw',
    '_Zna',
    '_Zdl',
    '_Zda',
    '__cxa_',
    '__clang_call_terminate',
)


def parse_nm_functions(output: str) -> set[str]:
    """Extract defined function names (type T/t/W/w) from BSD-format `llvm-nm` output."""
    funcs = set()
    for line in output.splitlines():
        # BSD format: `<addr-or-spaces> <type> <name>` (name may contain spaces when demangled).
        s = line.lstrip()
        if not s or s.endswith(':'):
            continue
        parts = s.split(None, 2)
        if len(parts) == 2:
            kind, name = parts
        elif len(parts) == 3:
            # First column is hex address (or undefined placeholder).
            _, kind, name = parts
        else:
            continue
        if kind in ('T', 't', 'W', 'w') and name:
            funcs.add(name)
    return funcs


def is_blocked_symbol(name: str) -> bool:
    return any(name.startswith(prefix) for prefix in BLOCKED_PREFIXES) or 'std::__' in name


def filter_exempt(exempt_funcs: set[str], other_funcs: set[str]) -> list[str]:
    """Return sorted exempt function names guaranteed not to collide with any non-exempt object."""
    return sorted(name for name in (exempt_funcs - other_funcs) if not is_blocked_symbol(name))


def collect_functions(llvm_nm: str, paths: list[str]) -> set[str]:
    if not paths:
        return set()
    funcs = set()
    # Both raw and demangled: C symbols match raw, C++ symbols in wasm-ld's `name` section match demangled.
    for extra in ([], ['--demangle']):
        proc = subprocess.run(
            [llvm_nm, '--defined-only', *extra, *paths],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        funcs |= parse_nm_functions(proc.stdout)
    return funcs


def main(argv: list[str]) -> None:
    if len(argv) < 4 or '--exempt' not in argv:
        sys.exit('usage: exempt.py <llvm-nm> <out> --exempt <files...> [--other <files...>]')
    llvm_nm, out = argv[1], argv[2]
    exempt_paths, other_paths = [], []
    target = None
    for arg in argv[3:]:
        if arg == '--exempt':
            target = exempt_paths
        elif arg == '--other':
            target = other_paths
        elif target is not None:
            target.append(arg)
        else:
            sys.exit(f'exempt.py: unexpected argument {arg}')
    exempt_funcs = collect_functions(llvm_nm, exempt_paths)
    other_funcs = collect_functions(llvm_nm, other_paths)
    safe = filter_exempt(exempt_funcs, other_funcs)
    with open(out, 'w', encoding='utf8') as f:
        f.write('# Exact function symbols from ICU, SQLite, and BoringSSL exempt from GC pointer spilling\n')
        for name in safe:
            f.write(f'{name}\n')
    print(f'exempt.py: {len(safe)} exempt library symbols ({len(exempt_funcs & other_funcs)} collisions excluded)')


if __name__ == '__main__':
    main(sys.argv)
