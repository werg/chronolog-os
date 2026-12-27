#!/usr/bin/env python3
"""absent.py <probe.wasm> <out.s> <names.txt>: a function for each name the link does not find, with the signature its
callers have (`--allow-undefined` makes an import from "env" of it in probe.wasm; the kernel's and WASI's imports come
from modules of their own names). Each says its name and ends the program."""
import sys

wasm, out, names_file = sys.argv[1:]
data = open(wasm, 'rb').read()
TYPES = {0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x70: 'funcref', 0x6f: 'externref', 0x69: 'exnref'}
pos = 8


def u():
    global pos
    n = shift = 0
    while True:
        b = data[pos]
        pos += 1
        n |= (b & 0x7f) << shift
        shift += 7
        if b < 0x80:
            return n


def name():
    global pos
    n = u()
    pos += n
    return data[pos - n:pos].decode()


def values():
    global pos
    n = u()
    pos += n
    return ', '.join(TYPES[t] for t in data[pos - n:pos])


types, imports = [], {}
while pos < len(data):
    section = data[pos]
    pos += 1
    size = u()
    end = pos + size
    if section == 1:
        for _ in range(u()):
            assert data[pos] == 0x60
            pos += 1
            types.append((values(), values()))
    elif section == 2:
        for _ in range(u()):
            module, field, kind = name(), name(), u()
            if kind == 0:
                t = types[u()]
                if module == 'env':
                    imports[field] = t
            elif kind == 1:  # table
                pos += 1
                if u():
                    u()
                u()
            elif kind == 2:  # memory
                flags = u()
                u()
                if flags & 1:
                    u()
            elif kind == 3:  # global
                pos += 2
            else:  # tag
                u()
                u()
        break
    pos = end

# dlopen and its siblings are the kernel's: the program keeps their imports
wanted = sorted(set(imports) - {'dlopen', 'dlsym', 'dlclose', 'dlerror'})
with open(names_file, 'w') as f:
    f.write(''.join(n + '\n' for n in wanted))
with open(out, 'w') as f:
    f.write('.functype Bun__absent (i32) -> ()\n')
    for i, symbol in enumerate(wanted):
        params, results = imports[symbol]
        f.write(f'.section .rodata..Labsent{i},"",@\n.Labsent{i}:\n\t.asciz "{symbol}"\n\t.size .Labsent{i}, {len(symbol) + 1}\n')
        f.write(f'.section .text.{symbol},"",@\n\t.globl {symbol}\n\t.type {symbol},@function\n{symbol}:\n'
                f'\t.functype {symbol} ({params}) -> ({results})\n\ti32.const .Labsent{i}\n\tcall Bun__absent\n\tunreachable\n\tend_function\n')
print(f'{len(wanted)} functions that only fail')
