# Bun for Chronolog OS

Bun 1.5.0 as a program of the process kernel, on its own JavaScript engine (oven-sh/WebKit at Bun's commit). The OS
image has it as `bun` and `bunx`. How far it is: [below](#bun-port).

Each step is a derivation (`default.nix`), and every download is in `sources.json` with its hash:

    nix build .#bun.program    # result/bun.wasm; also engine, generated, objects, library

The workflow "OS image" does that before it makes the image (35 minutes with nothing cached, 2026-12-27). The engine alone, with the shell `jsc`, without Nix:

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
are not in memory, so no code of the program can scan them. `spill.py` rewrites the linked module. A function that can
reach a collection (through `call_indirect` or an import) stores into a frame in linear memory, before such a call, what
it holds and may be a pointer; a local is stored only where its slot may not have it already. Binaryen's
`--spill-pointers` was not used, as it covers neither pointers held in `i64` nor the operand stack without `--flatten`,
which does not do exceptions. Without the pass, a collection at every allocation traps; with it, it passes.

ICU, SQLite and BoringSSL never hold a JavaScript value, so their functions are left as they are (`port/link/exempt.py`
lists them from the object files). A name that another object also defines isn't exempt.

The same frames bound recursion: `StackCheck` sees linear memory only, so a calling function takes linear stack by its
number of locals, and deep recursion throws a `RangeError` before the host engine's own stack ends.

Threads cannot be stopped by a signal. A collector scans the whole stack of a thread that is stopped at a safepoint.

## Speed, and how to measure it

About 2x raw WebAssembly speed. The first run of the 48 MB module pays about 11 s of one-time preparation, which an OS
image ships done: run with `-n 2` and quote the second run (a benchmark loop 1.8 s, an empty script 23 ms).

## Known gaps

- `Intl` has the data of English and root only; `res_index` still names the removed locales.
- `bind` on a bound function keeps a name as long as the chain: heap grows with the square of its length (native JSC too).
- The kernel loses a process's output when it traps.

## Bun (`port/`)

2026-12-27, on the dgx, on Chronolog 0.9.0:

- Of Bun's own tests, a sample of 390 files: 9,547 pass, 881 fail, 672 are skipped. That was before the last fixes to
  `fs.cp` and to files as bodies. Most failures are in `Bun.spawn`, module resolution and TLS.
- `port/test/wrappers.ts`: 14 of 14, by the program that GitHub built.
- `port/test/compress.ts`: what native Bun compresses and what this one compresses are the same bytes, in each format at
  each level it tries.
- `port/test/stress.ts`: `bun build` with plugins and macros, and more that goes from JavaScript into Bun's crates and
  back, also with a collection of garbage at every 40th allocation.

In a new OS made of the whole image the first `bun -e 1` takes 3.5 s and a second 0.4 s, with 6.5 G fuel each (2026-12-28, on
an Arm machine). Of Bun's own tests in 390 files 9,942 pass and 663 fail; many fail because they write beside themselves,
need what is left out, or take longer than 5 s here. `bun.wasm` has 112 MB. The first run pays 30 to 45 s for the host engine to prepare it, a second `console.log(1)` takes
under 0.1 s. `link/bun.map` says where the bytes are. The cold crates (type checker, linter, formatter, installer,
bundler, CSS) are built for size (`port/Cargo.toml` in `bun.patch`), as are SQLite and BoringSSL (`build-c.py`), and the
AOT compiler isn't built. A panic says `bun panic at <file>:<line>: <message>` and ends with 134.

The C++ is built with vector instructions, but Clang doesn't make any of loops by itself: that is more code. Clang 23.1
reads a comparison of half a vector as one of the whole vector, and Highway's table lookups used bytes that are out of
range. `bun.patch` and `port/patches/highway/` go around both, and `compress.ts` fails without them.

### Requests to other hosts

A program in the OS has no network of its own: the device of the person who runs it makes its HTTPS requests, through
`/dev/http` ([Network access](../../docs/AGENTIC_SANDBOX_GUIDE.md#give-a-sandbox-network-access)). `src/http/outside.rs`
is a proxy inside the program, on a thread, that `fetch` and `bun install` use for every host but this one; TLS is the
device's. `node:http`, `node:https` and packages with sockets of their own reach it by `src/js/internal/outside.ts`, as
in our Node (`packages/nodejs/lib/outside.js`). Only HTTP goes out. `os.mts` runs `bun.wasm` as a job with a device that
answers from a made-up site; `port/test/outside.ts` is the test with it.

### A program that waits

Each time a waiting program wakes is a step that somebody makes and signs. So nothing in Bun itself wakes one by the clock: `fs.watchFile` waits for the
changes that the drive tells of (`src/js/internal/fs/watchfile.ts`, `port/test/watch-file.ts`), Bun's own collection timer is off
(`BUN_GC_TIMER_DISABLE=0` turns it on; JavaScriptCore still collects by what was allocated), and a pool thread without work sleeps until there is some.

### Programs that Bun compiled for Linux

`bun build --compile` appends a program's JavaScript to a Linux build of Bun. `bun --chronolog-standalone FILE ARGS…`
leaves the machine code alone and runs that JavaScript (`src/standalone_graph/linux_program.rs`, `port/test/standalone.ts`).
A program compiled ahead of time (AOT) has none: it is refused with that reason. What the program loads by `bun:ffi` is
machine code too, so it fails when it is reached.

**Claude Code** (2026-12-28, against a made-up Messages API; not tried: a real model):

| | Newest version | |
|---|---|---|
| `claude -p "say hello"` | 2.1.337 (Bun 1.4.6) | From 2.1.339 on its Linux binary has only machine code |
| Its full-screen interface | 2.1.270 | From 2.1.271 on it draws with `Bun.ant.CellSegmenter`, which only Anthropic's own Bun has. It isn't imitated here |

With Chronolog's main (0.12) on the fast cores of the dgx: the interface shows its prompt after 24 s and ends with code 0 after 52 s, with a typed question, a command it asked
leave for and ran in between, and `/exit` (45 G of fuel). `-p` with seven calls of its tools takes about two minutes and 61 G. While nobody types, a timer of its own wakes it every
second, for some 30,000 of fuel. Chronolog 0.11.0 isn't enough: there `/exit` doesn't end it and its file tools fail.

Its tools `Bash`, `Read`, `Edit`, `Write`, `Grep` and `Glob` work with the OS's shell and drive: they reach files through a held
directory (`/proc/self/fd/<n>/…`), which 0.11.0 can't follow. `USE_BUILTIN_RIPGREP=0`, a setting of its own, makes it search with the OS's `rg`: by itself it starts its own file under the name `rg`, for a
program that is built into Anthropic's Bun, with a flag that `rg` doesn't have. A line `call Bash {"command":"ls"}` in the question makes the made-up model call that tool.
As an installed command (`-b claude=<file>`) it is started by the OS's `ld.so` (`-b ld.so=<chronolog-tools.wasm>`), which hands what Bun compiled to `/bin/bun`.

    node packages/bun/os.mts bun.wasm <prepared> -t 900 -s packages/bun/port/test/messages.mts \
      -e ANTHROPIC_BASE_URL=https://api.test -e ANTHROPIC_AUTH_TOKEN=made-up -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
      -p cc=<directory of claude> -- --chronolog-standalone /pkg/cc/lib/claude -p "say hello"

The interface is the same without `-p "say hello"`, with `-x <folder of @xterm/headless>`, which draws the screen, and what to type: `-u "?" -i "say hello" -i "\\r"`.

### Child processes

`Bun.spawn`, `spawnSync`, `Bun.$` and `node:child_process` are Bun's own code over `link/spawn.c`: the C library's
`posix_spawn`, or `fork` for a child with a terminal (`posix_spawn` cannot give the child its terminal: an open in its
file actions is the parent's). There is no pidfd, so a thread for each child blocks in `wait4`. Refused with `ENOTSUP`:
`uid`/`gid` (`EPERM`), a parent-death signal, cgroups.

A terminal child is a copy of the program's memory, which costs more than a spawn: 2026-12-27, a child that runs
`true` took about 180 ms with a terminal and 100 ms without, on a loaded dgx (20 of each). Measure with
`port/test/fork-cost.ts`, from outside the program: its clock is the kernel's.

`[ -t 1 ]` in the OS's shell needs `chronolog-shell` from this change on.

    bash port/port.sh <work dir> src deps codegen libc check staticlib     # BUN_SRC WEBKIT SDK POSIX_INCLUDE
    python3 port/build-c.py <work dir> boringssl highway sqlite bun wasm  # also JSC_BUILD ICU
    bash port/link.sh <work dir>                                          # SDK POSIX JSC_BUILD ICU RUST_LIB → bun.wasm

JavaScriptCore is the CMake build of `build-jsc.sh` with `USE_BUN_EVENT_LOOP`.

`port/test/imports*.ts` check that a module's second and later static imports read their own modules: with
JavaScriptCore's 4-byte import slots they read the first one's (`webkit.patch`, `JSModuleEnvironment`).

### The C library's names

The headers of `packages/wasi-posix` give some functions other symbols (`chmod` is `chronolog_chmod`), where
wasi-libc's own do less or nothing. Rust declares the C library's functions itself, so `link/renames.py`, which reads
the names from the headers, renames what the Rust library imports before the link.

### What is missing fails when it is reached

`link.sh` puts a function for every name no library has (`<work dir>/link/absent.txt`, 326 names) that prints
`bun: <mangled name> is not part of Bun for Chronolog OS` and aborts. `link/absent.c` and
`src/jsc/bindings/AOTAbsent.{h,cpp}` (in `bun.patch`) instead answer what a run from source asks ("nothing is
compiled", "nothing debugs"). Not there:

- compiled programs (AOT, `bun build --compile --aot`), the debugger and inspector, CPU and sampling profilers
- web views, `Bun.secrets`, `bun:internal-for-testing`, HTTP/3 and `node:quic`, TinyCC and FFI
- native addons written against the V8 C++ API (Node-API addons load)
- the CPU time of one thread

### Target

Stock `wasm32-wasip1-threads` with the unchanged standard library; only Bun's own crates are told `unix` (`wrap.sh`).
Measured against the other options, first layer of `std`:

| Target | Result |
| --- | --- |
| own spec, `os = "linux"`, musl | compiles clean and is silently wrong: our C library has wasi-libc's numbers (`O_CREAT`, `ENOENT`, `struct stat`, `sigaction`) |
| own spec, `os = "linux"`, `libc` patched to wasi | 18 errors: `std` wants `statx`, futex, `cpu_set_t`, `sockaddr_ll` |
| own spec, `os = "wasi"`, family `unix` | 15 errors: `std`'s Unix layer lacks the wasi platform modules |
| stock target, `cfg(unix)` for Bun's crates | taken: no `std` fork to maintain |

Bun takes little from `std::os::unix` (5 uses) and calls `libc` directly (~690 names), so the work is in `libc` either
way. Costs: rustc does not support setting a built-in cfg (the toolchain is pinned), and `target_os` stays `"wasi"`, so
Linux-only arms of Bun need `wasi` added one by one.

### The patches and generators, and why

- `libc.patch`: hand-declared things that disagree with our C library — `rusage` had 2 of its 16 fields (the C library
  writes them all: memory corruption), `O_CLOEXEC` and `O_NOCTTY` were 0, `sigset_t` was one byte; Linux's names for
  the times in `stat`.
- `gen-libc.py`, `used.txt`, `wrapper.h`: the rest of what Bun asks `libc` for, generated from our headers.
  `hand.rs`: what is a macro or a function's address in C (`SIG_IGN` is one), and `epoll`/`eventfd`.
- `gen-verify.py`: 366 struct sizes and constants of `libc` checked against C at compile time.
- `gen-errno.py`: `bun_errno`'s table with our numbers (the result is in `bun.patch`).
- `gen-aot.ts`: the AOT compiler's generated tables without configuring a native build (which wants clang 23).
- `bun.patch`:
  - `malloc/system.rs`: mimalloc's interface over the system allocator (no page purging, no memory domains; settings
    do nothing). It is one allocator with the C library's, as on Linux: C++ and Rust free each other's memory.
  - 32-bit layouts: each size assertion has a 32-bit twin with the measured value. Strings carry their tag bits in a
    word of their own, as a 32-bit pointer has none to spare. `sockaddr_in6` gets the padding wasi-libc's alignment adds.
  - `errno`, `sys`, `io`, `watcher`, `analytics`, `install_types`: `wasi` arms (to `bun install` the os is `linux`, the cpu `wasm32`).
  - `highway`, `trim`, `windows_sys`, `crash_handler`: no inline assembly or SIMD; the scalar paths Miri uses.

### Switched off

- Crash reports: no symbols, no registers, and bun.report refuses them (no platform letter).
- Extended attributes (none), hardware addresses of interfaces, `getifaddrs` (the C library returns none), telling
  file systems apart. Path resolution beneath a folder goes component by component.
- `os.loadavg()` is zeros, as on Windows; `os.uptime()` is the kernel's monotonic clock.
- A `usize` option of the generated bindings ends at 2^32-1; `buffer.kMaxLength` is 2^31-1.
- The AOT compiler's account of a process's time (`BUN_JSC_logAOTPhaseTimes`).

### Native addons (Node-API)

A build of an addon that loads into the sandbox's Node loads into Bun, unchanged: `link.sh` links Bun as
[`packages/nodejs`](../nodejs/) links Node, with the kernel's `dlopen` and the names that `packages/nodejs/names.ts`
lists (Chronolog's `docs/WASI_DYNAMIC_LINKING.md`). Built for WebAssembly, an addon's entry point is
`napi_register_wasm_v1` (`node_api.h` names it), and that is the name Bun looks up there.

A `napi_value` is 32 bits to the addon and a `JSValue` has 64, so it is the address of a slot of the open handle scope,
which the collector visits (`napi_handle_scope.cpp`). Slots do not move while their scope is open. Null is no value at
all, apart from the slot that holds a JavaScript `null`. A side module's frames hold such addresses and never a
`JSValue`, so `spill.py` has nothing to do for them. A value made while no scope is open goes into a ring of 64 slots.

`test/addon.c` and `test/addon.ts` check values, calls, classes, exceptions, handles across scopes and collections,
references, a load that fails, and work on another thread. Build the addon in the OS
(`cc -shared -O2 -I<the folder of node_api.h> addon.c -o addon.node`) and run `addon.ts` beside it.

### `WebAssembly` (`port/wasm/`)

The object Node has in the OS, on [`packages/nodejs/webassembly`](../nodejs/webassembly/): a module is translated into a
library that the kernel loads (that README says how, and what is refused). `port/wasm/webassembly-jsc.cpp` is what its
`engine.h` asks of an engine; JavaScriptCore's own WebAssembly stays off. The global is made when a program first names
it. A call of numbers goes between the two without Node-API. A shared memory's bytes are counted, so that its
`SharedArrayBuffer` keeps them.

**Not there:** `postMessage` of a `WebAssembly.Module` or `Memory` is a `DataCloneError`.

`test/wrappers.ts` checks it, three objects that Bun's Rust hands to JavaScript, and a list that C++ hands to Rust to
free (each trapped before). `link/abi.py` fails the link where an object declares a function with another signature
than its definition; `wasm-ld` itself says so for direct calls only. `JSC::JSValue` by value is a pointer in C++ and
an `i64` in Rust: an `extern "C"` function takes `EncodedJSValue`.

### The path of a descriptor

`bun build`, `bun install` and others ask which file a descriptor is open on. Bun asks as on Linux,
`readlink("/proc/self/fd/<n>")`; the kernel has no `/proc/self/fd`, so the C library answers from the names that `open`
noted ([`packages/wasi-posix`](../wasi-posix/CONTRACT.md), `__chronolog_fd_path`). `ENOENT`, never a wrong path, for a
closed descriptor, a pipe, a file removed or renamed since, and **a descriptor inherited through `exec` or
`posix_spawn`**: the notes are the memory of the process that opened it (`fork` copies them).

### `epoll` and `eventfd` (`port/epoll/`)

The kernel has `poll` and neither of them. `epoll.c` makes both from `poll` and pipes, and is linked into the program
with `--wrap` for `close`, `read`, `write` and their relatives. `test.sh` builds `test.c` for Linux and for the kernel
and compares what each step observes: level and edge triggering, `EPOLLONESHOT`, closed and reused descriptors, errors,
an `eventfd` at its maximum, semaphore mode, wakes from another thread. 2026-12-27, on the dgx: the 76 lines are the
same but one, which is the first difference below.

Known differences from Linux (also at the top of `epoll.c`):
- `EPOLLET` is exact for an `eventfd`. For other descriptors an event comes again only after the program has read or
  written, or the state was seen not ready: **bytes that arrive on top of unread ones raise no event**, and a read that
  leaves bytes gives one event more. Exact edges need the kernel.
- A registration goes when its descriptor number is closed, though a duplicate may still be open.
- `EPOLLRDHUP` comes with `EPOLLHUP` only; `EPOLLEXCLUSIVE` does nothing.
- Sets and counters are one process's memory: nothing across `fork` or `exec`.

### 32-bit pointers, 64-bit values

- A cell is a pointer of 32 bits in C++ and the 64 bits of a `JSValue` in Rust. A WebAssembly call checks its
  signature, so where the two met the C++ file ends in `name__words` thunks (`CellWords.h`, which only narrows
  pointers and says so at compile time), and the Rust declaration links to those.
- The linker only warns of a signature mismatch and makes the call trap: read its warnings.
- `StrongRootBlock` is never a `PreciseAllocation`: a handle is a bare address and its block is found from it.

### Still to do

1. Messages between threads with a `Module` or a `Memory`.
2. The faults and failing tests above; the functions of `absent.txt` that ordinary programs can reach.
3. `epoll`: stays a shim over `poll`; a registration that needs an edge on top of unread bytes becomes level-triggered
   (none found yet).
4. Startup time: the host engine's preparation, which an OS image ships done.
