# JavaScriptCore for Chronolog OS

The first step of a port of Bun: Bun's JavaScript engine (oven-sh/WebKit, at Bun 1.5.0's commit) as a program of the
process kernel. The `jsc` shell runs; Bun itself is not ported.

    BUN_BUILD=<folder> bash build-jsc.sh      # → $BUN_BUILD/jsc.wasm

- `webkit.patch`: the changes to WebKit, each file with its reason at the top
- `toolchain.cmake`: wasi-sdk 34, `wasm32-wasip1-threads`, our C library (`packages/wasi-posix`)
- `icu-trim.py`: ICU's data down to root and English (33 MB → 7.7 MB)
- `spill.py`: what lets the collector see the stack

## How it is configured

JSVALUE64 with 32-bit addresses (as arm64_32), the C loop interpreter. Off, because they need machine code or signals:
the JIT tiers, the regexp JIT, WebAssembly, FFI, AOT, the sampling profiler, the remote inspector, the concurrent
collector and parallel marking. JavaScriptCore's own allocator, not bmalloc/libpas's: the system's.

## The stack

JSC's collector is conservative: it scans the stack for pointers. In WebAssembly a function's locals and operand stack
are not in memory, so no code of the program can scan them. `spill.py` rewrites the linked module: around every call it
stores what the caller still holds into a frame in linear memory. Binaryen's `--spill-pointers` was not used, as it
covers neither pointers held in `i64` nor the operand stack without `--flatten`, which does not do exceptions.
Without the pass, a collection at every allocation traps; with it, it passes.

The same frames bound recursion: `StackCheck` sees linear memory only, so a calling function takes linear stack by its
number of locals, and deep recursion throws a `RangeError` before the host engine's own stack ends.

Threads cannot be stopped by a signal. A collector scans the whole stack of a thread that is stopped at a safepoint.

## Known gaps

- `Intl` has the data of English and root only; `res_index` still names the removed locales.
- `bind` on a bound function keeps a name as long as the chain: heap grows with the square of its length (native JSC too).
- The kernel loses a process's output when it traps.
