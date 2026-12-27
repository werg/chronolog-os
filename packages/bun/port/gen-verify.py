# Compare what `libc`'s wasi module declares by hand with the headers the program links against:
# the size of each struct and the value of each integer constant.
import glob, os, re, subprocess, sys
libc, sdk, include = sys.argv[1:4]  # out: argv[4]
src = open(f'{libc}/src/wasi/mod.rs').read()
flags = ['--target=wasm32-wasip1-threads', f'--sysroot={sdk}/share/wasi-sysroot', '-pthread', '-D_GNU_SOURCE', '-D_BSD_SOURCE',
         '-D_WASI_EMULATED_SIGNAL', '-D_WASI_EMULATED_MMAN', '-D_WASI_EMULATED_PROCESS_CLOCKS', '-D_WASI_EMULATED_GETPID', '-isystem', include, '-I.']
structs = sorted(set(re.findall(r'\bstruct\s+([A-Za-z_]\w*)', src)))
consts = re.findall(r'^\s*pub const ([A-Z_][A-Z0-9_]*)\s*:\s*([\w:]+)\s*=', src, re.M)
def compiles(line):
    return not subprocess.run([f'{sdk}/bin/clang', *flags, '-fsyntax-only', '-x', 'c', '-'], input='#include "wrapper.h"\n' + line + '\n', capture_output=True, text=True).returncode
def value(expr):
    out = subprocess.run([f'{sdk}/bin/clang', *flags, '-S', '-emit-llvm', '-o', '-', '-x', 'c', '-'], input=f'#include "wrapper.h"\nconst long long v = (long long)({expr});\n', capture_output=True, text=True)
    m = re.search(r'@v = .*constant i64 (-?\d+)', out.stdout)
    return int(m[1]) if m else None
lines, unknown = [], []
for s in structs:
    for spelling in (f'struct {s}', s):
        n = value(f'sizeof({spelling})')
        if n is not None:
            lines.append(f'const _: () = assert!(core::mem::size_of::<crate::{s}>() == {n}, "{s}: C has {n} bytes");')
            break
    else: unknown.append(s)
for name, ty in consts:
    n = value(name)
    if n is None: unknown.append(name); continue
    lines.append(f'const _: () = assert!(crate::{name} as i64 == {n}i64 as {ty} as i64, "{name}: C has {n}");')
open(sys.argv[4], 'w').write('// gen-verify.py\nuse crate::prelude::*;\nuse crate::*;\n' + '\n'.join(lines) + '\n')
print(len(lines), 'checks;', len(unknown), 'names not found in C:', *unknown[:60])
