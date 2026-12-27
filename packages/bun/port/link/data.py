#!/usr/bin/env python3
"""data.py <codegen dir> <out.s>: what InternalModuleRegistryConstants.S and builtin_sources/archive.S put into the
program, in wasm's assembly."""
import os, sys

codegen, out = sys.argv[1:]
modules = os.path.join(codegen, 'InternalModuleRegistryConstants.bin')
# the header's size, as the generated assembly has it
with open(os.path.join(codegen, 'InternalModuleRegistryConstants.S')) as f:
    header = int(f.read().split('.incbin "InternalModuleRegistryConstants.bin", 0, ')[1].split()[0])


def symbol(f, name, size):
    f.write(f'\t.globl {name}\n\t.type {name},@object\n\t.size {name}, {size}\n{name}:\n')


with open(out, 'w') as f:
    f.write('.section .rodata.bun_internal_modules,"",@\n\t.p2align 4\n')
    symbol(f, 'bun_internal_modules_header', header)
    f.write(f'\t.incbin "{modules}", 0, {header}\n')
    symbol(f, 'bun_internal_modules_data', os.path.getsize(modules) - header)
    f.write(f'\t.incbin "{modules}", {header}\n')
    f.write('.section .rodata.bun_builtin_sources,"",@\n\t.p2align 4\n')
    # An archive of built-ins' sources is what the compiler reads: there is none, so it is empty.
    symbol(f, 'bun_builtin_sources_start', 1)
    symbol(f, 'bun_builtin_sources_end', 1)
    f.write('\t.int8 0\n')
