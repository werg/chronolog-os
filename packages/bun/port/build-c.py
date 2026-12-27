#!/usr/bin/env python3
"""build-c.py <work dir> <group>...: compile Bun's C and C++ for Chronolog OS into <work dir>/obj (nothing is linked).

Groups: bun (the bindings and the generated files), wasm (`WebAssembly`), boringssl, highway, sqlite. Wants BUN_SRC, SDK, POSIX_INCLUDE, JSC_BUILD (a
CMake build of JavaScriptCore with USE_BUN_EVENT_LOOP), ICU (include/ of it) and bun on PATH. Run `port.sh ... src deps
codegen` first, and all of it under a memory limit. Failures are listed in <work dir>/cc-errors.txt."""
import concurrent.futures as cf, json, os, re, subprocess, sys

work = os.path.abspath(sys.argv[1])
groups = sys.argv[2:]
env = {k: os.environ[k] for k in ('BUN_SRC', 'SDK', 'POSIX_INCLUDE', 'JSC_BUILD', 'ICU')}
here = os.path.dirname(os.path.abspath(__file__))
port, codegen = f'{work}/port', f'{work}/port/build/release-codegen/codegen'
vendor, sdk, jsc = f"{env['BUN_SRC']}/vendor", env['SDK'], env['JSC_BUILD']
jobs = int(os.environ.get('J', 4))

target = ['--target=wasm32-wasip1-threads', f'--sysroot={sdk}/share/wasi-sysroot', '-pthread']
common = target + [
    '-O2', '-ffunction-sections', '-fdata-sections', '-fno-exceptions', '-fwasm-exceptions',
    '-mllvm', '-wasm-use-legacy-eh=false', '-mllvm', '-wasm-enable-sjlj', '-Wno-everything',
    '-D_GNU_SOURCE', '-D_BSD_SOURCE', '-D_WASI_EMULATED_MMAN', '-D_WASI_EMULATED_SIGNAL',
    '-D_WASI_EMULATED_PROCESS_CLOCKS', '-D_WASI_EMULATED_GETPID', '-DNDEBUG',
    # Without vectors, Highway's kernels emulate them. The compiler makes none of loops by itself: that takes more code.
    '-msimd128', '-fno-vectorize', '-fno-slp-vectorize',
]
# Cold C/C++ libraries (SQLite, BoringSSL) are compiled for size; hot runtime/bindings/highway stay at -O2.
common_size = ['-Os' if f == '-O2' else f for f in common]
system = ['-isystem', f'{here}/epoll/include', '-isystem', env['POSIX_INCLUDE']]

bun_defines = [
    '_HAS_EXCEPTIONS=0', 'STATICALLY_LINKED_WITH_JavaScriptCore=1', 'BUILDING_WITH_CMAKE=1', 'JSC_OBJC_API_ENABLED=0',
    'NAPI_EXPERIMENTAL=ON', 'NODE_API_EXPERIMENTAL_NOGC_ENV_OPT_OUT=1', 'NOMINMAX', 'BUILDING_JSCONLY__',
    'REPORTED_NODEJS_VERSION="26.12.1"', 'REPORTED_NODEJS_ABI_VERSION=147', 'REPORTED_NODEJS_V8_VERSION="14.6.202.34-node.40"',
    'USE_BUN_MIMALLOC=1', 'BUN_DISABLE_WEBASSEMBLY=1', 'BUN_DISABLE_FFI=1', 'LAZY_LOAD_SQLITE=0', 'ENABLE_AOT=0',
    'ENABLE_FFI=0', 'SIMDE_FLOAT16_API=SIMDE_FLOAT16_API_PORTABLE', 'LIBUS_USE_BORINGSSL=1', 'LIBUS_USE_EPOLL=1', 'HWY_STATIC_DEFINE=1',
]
bun_includes = [f'{port}/{p}' for p in (
    'src/banned-includes', 'packages', 'packages/bun-usockets', 'packages/bun-usockets/src', 'src/jsc/bindings',
    'src/jsc/bindings/webcore', 'src/jsc/bindings/webcrypto', 'src/jsc/bindings/node/crypto', 'src/jsc/bindings/node/http',
    'src/jsc/bindings/sqlite', 'src/jsc/bindings/v8', 'src/jsc/modules', 'src/js/builtins', 'src/malloc/include',
    'src/runtime/napi', 'src/uws_sys', 'src/jsc/bindings/libuv')] + [
    codegen, vendor, f'{vendor}/boringssl/include', f'{vendor}/nodejs/include', f'{vendor}/nodejs/include/node', f'{vendor}/highway',
    jsc, f'{jsc}/JavaScriptCore/Headers', f'{jsc}/JavaScriptCore/PrivateHeaders', f'{jsc}/WTF/Headers',
    f'{jsc}/bmalloc/Headers', f'{jsc}/JavaScriptCore/Headers/JavaScriptCore',
    f'{jsc}/JavaScriptCore/PrivateHeaders/JavaScriptCore', f"{env['ICU']}/include"]
bun_flags = common + ['-fno-rtti'] + [f'-D{d}' for d in bun_defines] + [f'-I{i}' for i in bun_includes] + system


def sources(group):
    if group == 'bun':
        script = ('const {globSources}=await import("./scripts/glob-sources.ts");'
                  'console.log(JSON.stringify([...globSources("cxx"),...globSources("c")]))')
        files = json.loads(subprocess.run(['bun', '-e', script], cwd=port, stdout=subprocess.PIPE, text=True, check=True).stdout)
        files += sorted(f'{codegen}/{f}' for f in os.listdir(codegen) if f.endswith('.cpp'))
        # The V8 C++ ABI that native addons import: it is the 64-bit one, and no addon can be loaded here
        files = [f for f in files if '/bindings/v8/' not in f and not f.startswith('src/jsc/bindings/v8/')]
        # What runs a program compiled ahead of time: there is none without JavaScriptCore's compiler
        files = [f for f in files if os.path.basename(f) not in (
            'AOTTextCoding.cpp', 'BunAOTCompile.cpp', 'BunAOTRuntime.cpp', 'BunCompilers.cpp', 'BunCompiledEntryPoint.cpp',
            'BunCompiledModules.cpp', 'quic.cpp', 'node_quic_shim.c')]
        # The debugger and its agents (JavaScriptCore is built without the remote inspector), the sampling profiler, the
        # views of a web page, and what only Bun's own tests call
        files = [f for f in files if not re.fullmatch(r'BunDebugger\.cpp|Inspector\w*\.cpp|BunCPUProfiler\.cpp|ChromeBackend\.cpp|InternalForTesting\.cpp', os.path.basename(f))]
        return [(f if f.startswith('/') else f'{port}/{f}', bun_flags) for f in files]
    if group == 'boringssl':
        root = f'{vendor}/boringssl'
        manifest = json.load(open(f'{root}/gen/sources.json'))
        flags = common_size + ['-fno-rtti', '-DOPENSSL_NO_ASM', f'-I{root}/include'] + system
        return [(f'{root}/{f}', flags) for part in ('bcm', 'crypto', 'ssl', 'decrepit') for f in manifest[part]['srcs']]
    if group == 'wasm':
        # packages/nodejs' WebAssembly, with JavaScriptCore as its engine. Traps and exceptions of a module are C++
        # exceptions of its runtime.
        root = os.path.normpath(f'{here}/../../nodejs/webassembly')
        runtime = [f for f in common if f != '-fno-exceptions'] + ['-fexceptions'] + system
        interface = runtime + [f'-I{port}/src/runtime/napi', f'-I{vendor}/nodejs/include/node']
        engine = bun_flags + [f'-I{root}/js']
        return ([(f'{root}/{f}', runtime) for f in ('parse.cc', 'translate.cc', 'runtime.cc')]
                + [(f'{root}/js/webassembly.cc', interface), (f'{here}/wasm/webassembly-jsc.cpp', engine)])
    if group == 'highway':
        root = f'{vendor}/highway'
        flags = common + ['-fno-rtti', '-DHWY_STATIC_DEFINE', f'-I{root}'] + system
        return [(f'{root}/hwy/{f}', flags) for f in ('abort.cc', 'aligned_allocator.cc', 'per_target.cc', 'print.cc',
                                                     'targets.cc', 'timer.cc')]
    if group == 'sqlite':
        # as scripts/build/deps/sqlite.ts has it
        defines = ('ENABLE_COLUMN_METADATA', 'ENABLE_RTREE', 'ENABLE_FTS3', 'ENABLE_FTS3_PARENTHESIS', 'ENABLE_FTS5', 'ENABLE_JSON1',
                   'ENABLE_MATH_FUNCTIONS', 'ENABLE_UPDATE_DELETE_LIMIT', 'UDL_CAPABLE_PARSER', 'ENABLE_SESSION',
                   'ENABLE_PREUPDATE_HOOK', 'ENABLE_DBSTAT_VTAB', 'ENABLE_GEOPOLY', 'ENABLE_RBU', 'ENABLE_PERCENTILE')
        flags = common_size + [f'-DSQLITE_{d}=1' for d in defines] + ['-DSQLITE_MAX_VARIABLE_NUMBER=250000'] + system
        return [(f'{port}/src/jsc/bindings/sqlite/sqlite3.c', flags)]
    sys.exit(f'no group {group}')


def stamps(out, *also):
    """The time and size of `out`, of every file the compiler read for it (its `-MF` list) and of those in `also`."""
    with open(f'{out}.d') as f:
        read = f.read().split(':', 1)[1].replace('\\\n', ' ').split()
    return [[name, s.st_mtime_ns, s.st_size] for name, s in ((name, os.stat(name)) for name in [out, *read, *also])]


def up_to_date(command, out, *also):
    """Whether what `out` was made of, and the command, are as they were then. A changed file need not be a newer one (a copy keeps its time),
    and Clang refuses a precompiled header over any change, so this compares for equality."""
    try:
        with open(f'{out}.stamp') as f:
            return json.load(f) == [command, stamps(out, *also)]
    except (OSError, ValueError):
        return False


def made(command, out, *also):
    with open(f'{out}.stamp', 'w') as f:
        json.dump([command, stamps(out, *also)], f)


def compile_one(item):
    group, source, flags = item
    name = re.sub(r'[^A-Za-z0-9_.]', '_', os.path.relpath(source, work if source.startswith(work) else env['BUN_SRC']))
    if group == 'wasm':
        name = os.path.basename(source)
    out = f'{work}/obj/{group}/{name}.o'
    cxx = not source.endswith('.c')
    also = []
    if cxx and (group == 'bun' or source.endswith('webassembly-jsc.cpp')):
        flags = flags + pch
        also = pch[1:]  # the -MF list of an object does not name the precompiled header
    cmd = [f"{sdk}/bin/clang++" if cxx else f"{sdk}/bin/clang", f"-std={'gnu++23' if cxx else 'gnu17'}",
           *[f for f in flags if cxx or f != '-fno-rtti'], '-MD', '-MF', f'{out}.d', '-c', source, '-o', out]
    if up_to_date(cmd, out, *also):
        return None
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        return (group, source, r.stderr)
    made(cmd, out, *also)


def precompiled_header():
    """Bun's build includes root-pch.h in every C++ file of its own, and they count on it."""
    out = f'{work}/obj/root.pch'
    header = f'{port}/src/jsc/bindings/root-pch.h'
    cmd = [f'{sdk}/bin/clang++', '-std=gnu++23', *bun_flags, '-fpch-instantiate-templates', '-x', 'c++-header', header, '-MD', '-MF', f'{out}.d', '-o', out]
    if not up_to_date(cmd, out):
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode:
            sys.exit('root-pch.h:\n' + r.stderr[:6000])
        made(cmd, out)
    return ['-include-pch', out]


todo = []
for group in groups:
    os.makedirs(f'{work}/obj/{group}', exist_ok=True)
    todo += [(group, s, f) for s, f in sources(group)]
pch = precompiled_header() if 'bun' in groups or 'wasm' in groups else []
with cf.ThreadPoolExecutor(jobs) as pool:
    failed = [r for r in pool.map(compile_one, todo) if r]
with open(f'{work}/cc-errors.txt', 'w') as log:
    for group, source, text in failed:
        log.write(f'== {group} {source}\n{text[:4000]}\n')
print(f'{len(todo)} files, {len(failed)} failed')
# the errors that stop most files
first = {}
for group, source, text in failed:
    m = re.search(r'(?:fatal )?error: (.*)', text)
    first.setdefault(m[1] if m else text[-200:], []).append(source)
for message, files in sorted(first.items(), key=lambda kv: -len(kv[1]))[:25]:
    print(len(files), message[:160], os.path.basename(files[0]))
