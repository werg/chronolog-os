# renames.py <the C library's include folder> <archive> <copy>: the library's headers give some functions other symbols
# (`int chmod(...) __asm__("chronolog_chmod")`), because wasi-libc's own do less or nothing. C and C++ compiled with the
# headers call ours; Rust declares the functions itself and would reach wasi-libc's. In the copy, what the archive
# imports goes by the headers' names. (`wasm-ld --wrap` would also redirect the library's own calls of the originals.)
# The copy needs `llvm-ranlib` afterwards.
import pathlib, re, sys

def leb(n):
    out = bytearray()
    while True:
        out.append(n & 0x7f | (0x80 if n > 0x7f else 0))
        n >>= 7
        if not n:
            return bytes(out)

def rewrite(module, names, renamed):
    if module[:4] != b'\0asm':
        return module
    at = 8
    def number():
        nonlocal at
        value = shift = 0
        while True:
            byte = module[at]
            at += 1
            value |= (byte & 0x7f) << shift
            shift += 7
            if byte < 0x80:
                return value
    def limits():
        nonlocal at
        flags = number()
        number()
        if flags & 1:
            number()
    while at < len(module):
        start = at
        kind = module[at]
        at += 1
        size = number()
        end = at + size
        if kind != 2:
            at = end
            continue
        count = number()
        body = bytearray(leb(count))
        for _ in range(count):
            first = at
            length = number()
            at += length
            length = number()
            field_at = at
            field = module[at:at + length].decode()
            at += length
            entry = at
            what = module[at]
            at += 1
            if what == 0:
                number()
            elif what == 1:
                at += 1
                limits()
            elif what == 2:
                limits()
            elif what == 3:
                at += 2
            else:
                number()
                number()
            new = names.get(field) if what == 0 else None
            if new:
                renamed.add(field)
                length_at = field_at - len(leb(len(field.encode())))
                body += module[first:length_at] + leb(len(new)) + new.encode() + module[entry:at]
            else:
                body += module[first:at]
        return module[:start] + b'\2' + leb(len(body)) + bytes(body) + module[end:]
    return module

headers, archive, copy = sys.argv[1:]
names = {}
for header in pathlib.Path(headers).rglob('*.h'):
    for name, symbol in re.findall(r'\b(\w+)\s*\([^;{}]*\)\s*__asm__\("((?:chronolog|__cposix)_\w+)"\)', re.sub(r'/\*.*?\*/|//[^\n]*', ' ', header.read_text(), flags=re.S)):
        names[name] = symbol
data = pathlib.Path(archive).read_bytes()
assert data[:8] == b'!<arch>\n', f'{archive} is no archive'
out, at, renamed = bytearray(data[:8]), 8, set()
while at < len(data):
    head = bytearray(data[at:at + 60])
    size = int(head[48:58])
    name = bytes(head[:16]).rstrip()
    member = data[at + 60:at + 60 + size]
    at += 60 + size + (size & 1)
    if name in (b'/', b'/SYM64/'):
        continue  # the index, whose offsets move: llvm-ranlib writes it anew
    member = rewrite(member, names, renamed)
    head[48:58] = str(len(member)).ljust(10).encode()
    out += head + member + b'\n' * (len(member) & 1)
pathlib.Path(copy).write_bytes(out)
print(f'{len(names)} names from the headers; Rust called by the plain one:', *sorted(renamed))
