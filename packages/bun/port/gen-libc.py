#!/usr/bin/env python3
"""gen-libc.py <libc crate> <names> <sdk> <our include> <out.rs>: what Bun asks `libc` for and its wasi module does not
have, from the C headers that the program is linked against."""
import glob, os, re, subprocess, sys
libc, names, sdk, include, out = sys.argv[1:]
have = ''.join(open(f).read() for f in [f'{libc}/src/wasi/mod.rs'] + [f'{libc}/src/primitives.rs', f'{libc}/src/types.rs'])
defined = set(re.findall(r'\b(?:fn|const|type|struct|union|enum|static)\s+([A-Za-z_]\w*)', have))
defined |= set(re.findall(r'^\s*([A-Za-z_]\w*)\s*(?:,|=)', have, re.M))
defined |= {'sigaction', 'signal', 'sighandler_t', 'MAP_FAILED', 'RTLD_DEFAULT', 'IF_NAMESIZE', 'SA_RESETHAND', 'ucontext_t', 'Dl_info', 'eventfd', 'EFD_CLOEXEC', 'EFD_NONBLOCK', 'IFF_RUNNING', 'epoll_event', 'epoll_ctl', 'epoll_create1', 'epoll_wait'} | {f'EPOLL{x}' for x in ('IN', 'PRI', 'OUT', 'ERR', 'HUP', 'RDHUP', 'ONESHOT', 'ET', '_CTL_ADD', '_CTL_DEL', '_CTL_MOD', '_CLOEXEC')}   # hand.rs
wanted = [n for n in open(names).read().split() if n not in defined]
allow = '|'.join(map(re.escape, wanted))
block = '|'.join(map(re.escape, sorted(defined)))
cmd = [os.environ.get('BINDGEN', 'bindgen'), 'wrapper.h', '--use-core', '--ctypes-prefix', 'crate',
       '--default-macro-constant-type', 'signed', '--no-layout-tests', '--no-doc-comments', '--merge-extern-blocks',
       '--no-prepend-enum-name',
       '--allowlist-type', allow, '--allowlist-var', allow, '--allowlist-function', allow,
       '--blocklist-type', block, '--blocklist-var', block, '--blocklist-function', block,
       '--', '--target=wasm32-wasip1-threads', f'--sysroot={sdk}/share/wasi-sysroot', '-pthread', '-resource-dir', glob.glob(f'{sdk}/lib/clang/*')[0], '-D_GNU_SOURCE', '-D_BSD_SOURCE',
       '-D_WASI_EMULATED_SIGNAL', '-D_WASI_EMULATED_MMAN', '-D_WASI_EMULATED_PROCESS_CLOCKS', '-D_WASI_EMULATED_GETPID',
       '-isystem', include, '-fvisibility=default']
r = subprocess.run(cmd, capture_output=True, text=True, env=dict(os.environ, LIBCLANG_PATH=f'{sdk}/lib'))
if r.returncode: sys.exit(r.stderr[-3000:])
open(out, 'w').write(r.stdout)
# Constants that bindgen cannot evaluate from the macro (a cast, another header's name): as variables
clang = cmd[cmd.index('--') + 1:]
dm = subprocess.run([f'{sdk}/bin/clang', *clang, '-E', '-dM', '-x', 'c', 'wrapper.h'], capture_output=True, text=True, check=True).stdout
macros = set(re.findall(r'^#define ([A-Za-z_]\w*) ', dm, re.M))
missing = [w for w in wanted if w in macros and not re.search(rf'\b{w}\b', r.stdout)]
integers = []
for w in missing:
    probe = f'#include "wrapper.h"\n_Static_assert(_Generic(({w}), int: 1, unsigned: 1, long: 1, unsigned long: 1, long long: 1, unsigned short: 1, short: 1, default: 0), "");\n'
    if not subprocess.run([f'{sdk}/bin/clang', *clang, '-I.', '-fsyntax-only', '-x', 'c', '-'], input=probe, capture_output=True, text=True).returncode:
        integers.append(w)
open('consts.h', 'w').write('#include "wrapper.h"\n' + ''.join(f'static const __typeof__(({w}) + 0) __cv_{w} = ({w});\n' for w in integers))
c = subprocess.run([cmd[0], 'consts.h', '--use-core', '--ctypes-prefix', 'crate', '--no-layout-tests', '--no-doc-comments', '--allowlist-var', '__cv_.*', '--', *clang, '-I.'], capture_output=True, text=True, env=dict(os.environ, LIBCLANG_PATH=f'{sdk}/lib'), check=True)
extra = ''.join(l.replace('__cv_', '') + '\n' for l in c.stdout.splitlines() if l.startswith('pub const __cv_'))
r.stdout += extra
open(out, 'a').write(extra)
print('constants by variable:', *integers)
# Terminal constants have the types `libc` gives them on Linux, not the C macro's `int`
typed = {t: n.split() for t, n in {
    'tcflag_t': 'IGNBRK BRKINT IGNPAR PARMRK INPCK ISTRIP INLCR IGNCR ICRNL IUCLC IXON IXANY IXOFF IMAXBEL IUTF8 '
                'OPOST OLCUC ONLCR OCRNL ONOCR ONLRET CSIZE CS5 CS6 CS7 CS8 CSTOPB CREAD PARENB PARODD HUPCL CLOCAL '
                'ISIG ICANON ECHO ECHOE ECHOK ECHONL NOFLSH TOSTOP IEXTEN ECHOCTL ECHOPRT ECHOKE FLUSHO PENDIN',
    'usize': 'VINTR VQUIT VERASE VKILL VEOF VTIME VMIN VSWTC VSTART VSTOP VSUSP VEOL VREPRINT VDISCARD VWERASE VLNEXT VEOL2',
    'speed_t': 'B0 B50 B75 B110 B134 B150 B200 B300 B600 B1200 B1800 B2400 B4800 B9600 B19200 B38400 B57600 B115200 B230400',
}.items()}
text = open(out).read()
for t, constants in typed.items():
    text = re.sub(rf'\bpub const ({"|".join(constants)}): [\w:]+ =', rf'pub const \1: {t} =', text)
# bindgen takes a macro's first definition, and our headers define again what wasi-libc numbers differently (SOCK_STREAM,
# AF_UNIX): every constant that is a macro gets the value the compiler has
constant = re.compile(r'\bpub const (\w+): ([\w:]+) = (-?\d+);')
numbers = [m[1] for m in constant.finditer(text) if m[1] in macros]
open('consts.h', 'w').write('#include "wrapper.h"\n' + ''.join(f'static const __typeof__(({w}) + 0) __cv_{w} = ({w});\n' for w in numbers))
c = subprocess.run([cmd[0], 'consts.h', '--use-core', '--ctypes-prefix', 'crate', '--no-layout-tests', '--no-doc-comments', '--allowlist-var', '__cv_.*', '--', *clang, '-I.'], capture_output=True, text=True, env=dict(os.environ, LIBCLANG_PATH=f'{sdk}/lib'), check=True)
compiled = {m[1][5:]: int(m[3]) for m in constant.finditer(c.stdout)}
if set(numbers) - set(compiled): sys.exit(f'no value from the compiler for {sorted(set(numbers) - set(compiled))}')
changed = []
def as_compiled(m):
    name, kind, value = m[1], m[2], int(m[3])
    if name not in compiled or (compiled[name] - value) % (1 << (64 if max(abs(value), abs(compiled[name])) >> 32 else 32)) == 0: return m[0]
    changed.append(f'{name} {value} -> {compiled[name]}')
    return f'pub const {name}: {kind} = {compiled[name]};'
text = constant.sub(as_compiled, text)
print('defined again:', ', '.join(changed))
open(out, 'w').write(text)
got = set(re.findall(r'\b(?:fn|const|type|struct|union|static)\s+([A-Za-z_]\w*)', r.stdout))
print('generated', len(got), 'items;', len([w for w in wanted if w not in got]), 'of', len(wanted), 'wanted names are in no header')
open(out + '.absent', 'w').write('\n'.join(w for w in wanted if w not in got))
