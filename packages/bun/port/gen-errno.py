# wasi_errno.rs from linux_errno.rs, with the numbers of our <errno.h>
import re, subprocess, sys
src, out, sdk, include = sys.argv[1:5]
text = open(src).read()
dm = subprocess.run([f'{sdk}/bin/clang', '--target=wasm32-wasip1-threads', '-isystem', include, '-E', '-dM', '-include', 'errno.h', '-x', 'c', '/dev/null'], capture_output=True, text=True, check=True).stdout
defs = dict(re.findall(r'^#define (E[A-Z0-9]+) (\S+)$', dm, re.M))
def value(n):
    while n in defs: n = defs[n]
    return int(n) if n.isdigit() else None
start = text.index('pub enum SystemErrno {'); end = text.index('impl SystemErrno {')
body = text[start:end]
# The table has to be dense, in the order of the numbers: names of Linux's that <errno.h> lacks take the numbers left free
entries = re.findall(r'((?:^    (?://|#\[)[^\n]*\n)*)^    ([A-Z][A-Z0-9_]*) = (\d+),', body, flags=re.M)
last = len(entries) - 1
numbers, taken = {}, set()
for _, name, _old in entries:
    v = 0 if name == 'SUCCESS' else last if name == 'EUNKNOWN' else value(name)
    if v is not None and v not in taken and v <= last:
        numbers[name] = v; taken.add(v)
absent = [name for _, name, _ in entries if name not in numbers]
assert not any(value(n) is not None and value(n) > last for n in absent)
free = iter(sorted(set(range(len(entries))) - taken))
for name in absent:
    numbers[name] = next(free)
body = 'pub enum SystemErrno {\n' + ''.join(f'{comment}    {name} = {numbers[name]},\n' for comment, name, _ in sorted(entries, key=lambda e: numbers[e[1]])) + '}\n\n'
head = f'''// The errnos of the Chronolog OS C library (wasi-libc's numbers), under the names Linux has.
// Generated from linux_errno.rs and <errno.h>. Linux names that nothing here returns have the numbers left free:
// {", ".join(absent)}.
'''
tail = text[end:]
tail = tail[:tail.index('use super::GetErrno;')]
tail = tail.replace('On Linux `EOPNOTSUPP` and `ENOTSUP` share value 95', '`EOPNOTSUPP` and `ENOTSUP` are one number')
open(out, 'w').write(head + text[:start] + body + tail + 'use super::GetErrno;\n\n// c_int == i32 on all our targets; impl coherence forbids listing the duplicate.\nimpl_get_errno_libc!(i32, u32, isize, i64, usize);\n')
print(len(absent), 'absent:', *absent)
