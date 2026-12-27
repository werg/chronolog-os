# SPDX-License-Identifier: MIT
# icu-trim.py in.dat.bz2 out.dat : keep what is not a locale's, and of the locales root and English
import bz2, re, struct, sys
d = bz2.decompress(open(sys.argv[1], 'rb').read())
h = struct.unpack_from('<H', d)[0]
n = struct.unpack_from('<I', d, h)[0]
es = [struct.unpack_from('<II', d, h + 4 + 8 * i) for i in range(n)]
items = []
for i, (no, do) in enumerate(es):
    name = d[h + no:d.index(b'\0', h + no)]
    end = es[i + 1][1] if i + 1 < n else len(d) - h
    items.append((name, d[h + do:h + end]))
locale = re.compile(r'^([a-z]{2,3})(_[A-Za-z0-9_]+)?\.res$')
def keep(name):
    parts = name.decode().split('/')[1:]
    if parts[-1].endswith('.cnv') or parts[0] == 'translit': return False
    if len(parts) > 2 or (len(parts) == 2 and parts[0] not in ('coll', 'curr', 'lang', 'rbnf', 'region', 'unit', 'zone', 'brkitr')): return True
    m = locale.match(parts[-1])
    return not m or m[1] in ('en', 'root') or parts[-1] in ('res_index.res', 'pool.res', 'tzdbNames.res')
items = [(a, b) for a, b in items if keep(a)]
head = bytearray(d[:h]) + struct.pack('<I', len(items))
names_at = 4 + 8 * len(items)
names = b''.join(a + b'\0' for a, _ in items)
data_at = (names_at + len(names) + 15) & ~15
no, do, body = names_at, data_at, bytearray()
for a, b in items:
    head += struct.pack('<II', no, do)
    b += b'\0' * (-len(b) % 16)
    body += b; no += len(a) + 1; do += len(b)
open(sys.argv[2], 'wb').write(bytes(head) + names + b'\0' * (data_at - names_at - len(names)) + bytes(body))
print(len(items), 'items', len(body), 'bytes')
