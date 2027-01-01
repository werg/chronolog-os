# Spec: programs are built for Linux

Status: 2026-12-27, a plan. Nothing here is built unless the text says so. When a part is built, its description moves into the
document of its subject and leaves this one. The order beside our other work is in [NEXT_WORK.md](NEXT_WORK.md).

**The aim.** A program written for Linux compiles for Chronolog OS from its unchanged source and works. What we learn from one
program helps the next, because it goes into the compiler, the C library or the kernel and not into a patch.

| | Part | What it removes |
|---|---|---|
| 1 | [The target is called Linux](#1-the-target-is-called-linux) | "Treat this system like Linux" patches |
| 2 | [Linux's numbers and layouts](#2-linuxs-numbers-and-layouts) | Wrong constants in programs that bring their own |
| 3 | [One table of system calls](#3-one-table-of-system-calls) | A port of the system for each language |
| 4 | [The files a Linux system has](#4-the-files-a-linux-system-has) | Programs that read `/proc` or `/etc` and give up |
| 5 | [What WebAssembly does differently](#5-what-webassembly-does-differently) | Emulated vectors, calls with the wrong type, crashes without a place |
| 6 | [64-bit programs](#6-64-bit-programs) | Faults in programs that were only ever tested with 64 bits |
| 7 | [A build that checks](#7-a-build-that-checks) | Wrong results that nobody notices |
| 8 | [Measuring against Linux](#8-measuring-against-linux) | Guessing how close we are |

## Where it stands

We compile for "WASI" and add what is missing: a C library of ours (`packages/wasi-posix`, about 6,000 lines) on top of wasi-libc.
Processes, signals, sockets, terminals, shared memory and threads are there and shared by all programs. But programs don't know it:

- **Bun's port has 635 changed places in 243 files.** Sorted by keyword: about 200 are about the size of numbers and pointers. 277 are only about
  the system, and in 226 of those the change is mostly the name of the system. Bun has the Linux code; it is switched off.
- **Numbers differ from Linux.** `ENOENT` is 44 (Linux: 2), `EAGAIN` 6 (11), `O_CREAT` 0x1000 (0x40), `POLLOUT` 2 (4). In a directory
  listing, 4 means a file here and a directory on Linux. A program that brings its own constants, as many Rust, Go and Zig programs do, is wrong without an error.
- **Vectors were emulated.** All of Bun's fast vector code ran as loops over single numbers, because one compiler option was missing.
- **32-bit mistakes give wrong results.** Bun's zstd wrote files that nothing could read: a number was cut off at 32 bits.

What others have: Rust has a target [`wasm32-wali-linux-musl`](https://doc.rust-lang.org/rustc/platform-support/wasm32-wali-linux.html), on which
`target_os` is `linux`, and its `libc` crate knows it. It comes from [WALI](https://arxiv.org/html/2312.03858v4), a research project that gives WebAssembly
programs Linux's calls. Its author has [asked musl](https://openwall.com/lists/musl/2026/04/27/3) about a WebAssembly port. The Clang that we use
already accepts `wasm32-unknown-linux-musl` and defines `__linux__` for it (tried).

## 1. The target is called Linux

- **C and C++:** `wasm32-unknown-linux-musl`. `__linux__`, `__unix__` and `__wasm__` are defined, `__wasi__` is not.
- **Rust:** a target of our own with `target_os = "linux"`, `target_env = "musl"`, `target_arch = "wasm32"`, `target_family = "unix"`. WALI's target makes C's `long` 64 bits
  wide with 32-bit pointers. No Linux system does that, so we don't take it over. We take over what its authors have put into `libc` and other crates.
- **Go:** `GOOS=linux GOARCH=wasm32`, as planned in [NEXT_WORK.md](NEXT_WORK.md#4-go-and-the-c-parts-of-podman).
- **Nix:** the host platform is Linux, so nixpkgs' own conditions choose the Linux branch. Our overrides for "neither Linux nor macOS" go.
- **At run time:** `uname` says `Linux`, the processor `wasm32`, and a kernel version whose calls we answer. Node and Bun say `linux` and `wasm32`, as today.
- **Prebuilt files.** npm, pip and similar tools must not take a file for x64 or ARM because the system says Linux. They choose by processor: a build
  for `wasm32`, else the source, else an error that names the package.

**The promise.** Whoever says "Linux" is asked for all of it. A call that we don't have answers `ENOSYS`, which Linux programs know from older kernels. A
request that we understand and can't fulfil gets the error Linux has for it. Nothing succeeds without having happened.

## 2. Linux's numbers and layouts

Errors, flags, signals, file types, socket constants, `ioctl` numbers and every structure are those of Linux, in the generic layout that new processors use, with 64-bit
times and file sizes. For 32 bits, `long` has 32 bits; for 64-bit pointers (part 6), 64.

**How: musl itself.** wasi-libc is a copy of musl, changed to fit WASI. Every correction we make to it brings it back towards the original. So
the C library becomes musl, unchanged but for one directory for our processor, and `packages/wasi-posix` becomes the implementation of its system calls.
What stays ours is what musl does in assembly: starting threads, `fork`, `setjmp`, signals between two calls, dynamic loading.

**Before `main`** the C library goes to the directory in `PWD`, once for all programs; the files that do this per program today go away. It draws no random
numbers and asks for neither the time nor the operation's id: a program's first step is shared by everyone who starts it only as long as it looks at none of them. So
`AT_RANDOM`, the stack guard's value and malloc's secret are derived when they are first used, or are constant.

**The trial comes first**, with musl's own tests and ten programs of the image. musl replaces wasi-libc if

- all of today's tests of `wasi-posix` pass, with `fork`, threads and signals,
- a small C program is at most 10 % larger than today (now about 35 KB) and doesn't cost more fuel to start,
- the change to musl's own files stays small enough to read in one sitting.

Otherwise wasi-libc stays, with Linux's numbers in its headers and a translation where a kernel answer comes in. Programs see the same in both cases.

**What the kernel sees doesn't change:** its calls keep their form, and the C library translates. So this needs no change to Chronolog, its rules or its proofs. All
programs are rebuilt in one release. Mixed programs and old ones aren't supported.

## 3. One table of system calls

One description of each call, with Linux's name, number and arguments and our function for it. From it come the C header, Go's table, the Rust definitions and the
documentation. Language ports don't write their own.

- A call by name goes straight to its function, so a small program doesn't carry the table. Only a program that uses `syscall()` with a number does.
- **To add, most needed first:** `epoll`, `eventfd`, `signalfd`, `timerfd`; `pidfd`, `memfd_create`, `close_range`; `statx`, `openat2`, `getdents64`, `copy_file_range`, `sendfile`,
  `splice`; `prctl` for names of threads; `waitid`; process and thread CPU times. The first three and `/proc` exist as Rust parts, not yet connected
  ([NEXT_WORK.md, 4.2](NEXT_WORK.md#42-kernel-calls)).
- **Memory:** `MAP_FIXED`, `mremap`, and `madvise(MADV_DONTNEED)`, after which the memory reads as zero: allocators count on it once they believe that this is Linux.
  Pages have 64 KiB, as on some ARM and POWER systems. File maps also accept offsets in steps of 4 KiB, since many programs have that number written down.
- **`ENOSYS`, on purpose:** `io_uring`, `clone3`, `userfaultfd`, `perf_event_open`, `bpf`. Programs have a second way for each of them.
- **For containers, in the table from the beginning:** `clone` with namespaces, `unshare`, `setns`, `mount`, `umount2`, `pivot_root`, `chroot`, the rest of `prctl`, `capget`, `capset`, `sethostname`.
  Until the kernel has them they answer `ENOSYS`, or `EINVAL` where only a flag is missing.
- **Refused, with a reason:** seccomp filters (also those of `bwrap --seccomp`), `ptrace`, memory that is both written and executed.

Every call has a test that also runs on Linux and compares the answers, the errors included, across a stop and restore.

## 4. The files a Linux system has

- `/proc/self/{exe,cmdline,environ,cwd,fd,fdinfo,maps,status,stat,limits,auxv,cgroup,mountinfo}`, the same for other processes of the job, and `/proc/{cpuinfo,meminfo,stat,uptime,loadavg,version,mounts}`,
  `/proc/sys/kernel/{hostname,osrelease,pid_max}`.
- `/dev/{null,zero,full,random,urandom,tty,ptmx,pts,shm,fd,stdin,stdout,stderr}` with Linux's answers to `stat`, and `/sys/devices/system/cpu/online`.
- `/etc/{os-release,passwd,group,hosts,resolv.conf,nsswitch.conf,localtime,ssl/certs}`.

What `/proc` says comes from the kernel's own state. It must be the same on every replica: no time or memory figure of the device appears there.

## 5. What WebAssembly does differently

| Difference | General answer |
|---|---|
| **Vectors** are used only when asked for | `-msimd128` (Rust: `+simd128`) for every program. Whether the compiler also turns ordinary loops into vectors is decided by measuring size and fuel. |
| **Code for x86 or ARM vectors** doesn't compile | The generic path of the program. Where it has none, SIMDe's headers translate SSE and NEON. This is set for each package, since claiming to have SSE also switches on assembly. |
| **Assembly** doesn't exist | The options that programs have for it (`no-asm`), set by our compiler wrapper for the usual libraries. |
| **A call through a pointer with another type** stops the program; Linux tolerates it | The linker step finds functions that are declared differently from how they are written and puts an adapter between them. Bun's port has the search already (`link/abi.py`); it becomes a step for all programs. The trap names both types. For a program that does this everywhere, Binaryen's pass that makes all such calls uniform, at its price. |
| **A crash has no place** | A `names` file is kept beside each program, outside the image. The runner prints functions for every trap, also when the stack is used up, and for libraries. |
| **Machine code can't be made while running** | Interpreters are built without their compiler, and asking for executable memory fails as on a hardened Linux. |
| **Garbage collectors that search the stack** don't see values that WebAssembly holds in variables | The step that writes them to memory (`packages/bun/spill.py`) becomes a general one, for JavaScriptCore, Boehm's collector and others. |

## 6. 64-bit programs

Large programs are often written and tested for 64 bits only. We support them in two steps, and only the first is planned now.

### 6.1 64-bit pointers on ordinary memory

The program is compiled with 64-bit pointers, `size_t` and `long`. Then the finished module is lowered: each address is cut to 32 bits where memory is used. The result is
a normal 32-bit WebAssembly module. [Binaryen's pass](https://chromium.googlesource.com/external/github.com/WebAssembly/binaryen/+/HEAD/src/passes/Memory64Lowering.cpp) does this, and
[Emscripten offers it](https://patchew.org/QEMU/cover.1754310749.git.ktokunaga.mail@gmail.com) as `-sMEMORY64=2`.

**Why this way:**

- The program is right about its own number sizes. The faults of Bun's zstd kind can't happen.
- It runs in every browser, Safari included. Chronolog, its rules, fuel, pausing, saved states and proofs see an ordinary program.
- Up to 4 GB of memory stay the limit, as today.

**Tried** on a small C program, with the Clang and Binaryen that we have, on Node 24. The results were equal:

| | 32-bit | 64-bit pointers, lowered | Real 64-bit memory |
|---|---|---|---|
| Search trees (almost only pointers) | 34 ms | 42 to 50 ms | 48 to 50 ms |
| Loops over bytes | 69 ms | 73 ms | 74 ms |
| Matrices | 16 ms | 18 to 19 ms | 19 to 20 ms |

That is 5 to 35 % slower than 32-bit, on one busy machine; a large program and the fuel haven't been measured.

**What it takes:**

1. musl, compiler-rt, libc++ and its exception library built for `wasm64-unknown-linux-musl`, plus a Rust target and its standard library. The layouts are those of 64-bit Linux and come from part 2.
2. **The border to the kernel** in the C library: a pointer goes over as 32 bits and gives `EFAULT` if its upper half isn't zero. Structures with pointers in them, such as those for
   `readv` and `sendmsg`, are rewritten on the way.
3. Lowering as the first step after linking, before threads, exceptions, metering and pausing. To be tested: atomics, thread variables, exceptions and shared libraries. Only compiling an exception has been tried.
4. A mark in the program that says which form it has. A program loads only libraries of its own form, and the error says so.
5. `chronolog cc -m64`, and the same for Rust and Nix.

**Which form a program gets.** 32 bits is the default: smaller, faster, and what Python, Node and their extensions use. 64-bit pointers are for a program that upstream supports only on 64 bits, or whose
32-bit faults cost more than the slowdown. Programs of both forms run side by side, since each process has its own memory. They share files, pipes and sockets, and shared memory without pointers.

**Bun decides whether it is worth it.** Build it in both forms and compare the number of changed places, its own tests, size, start time and fuel. The better one goes into the image; the other is deleted.

### 6.2 More than 4 GB: real 64-bit memory

Not planned until a program that we want needs more than 4 GB **and** a released Safari has it. Safari's [preview notes](https://webkit.org/?p=18194) list it, [caniuse](https://caniuse.com/wf-wasm-memory64) shows no
version with it yet. The price is speed: engines must check each access, and Mozilla measured [10 % to more than twice the time](https://spidermonkey.dev/blog/2025/01/15/is-memory64-actually-worth-using.html).

Chronolog refuses such modules today. It would take a new version of its rules (`docs/WASM_RULES.md` in Chronolog), 64-bit addresses in metering, pausing, the lowering of threads and exceptions, dynamic loading and
the kernel's calls, a higher limit for a job's memory, saved states of that size, and new proof programs with their Lean rules. Programs from 6.1 would need no source change, only another last step.

## 7. A build that checks

For each package a second build that stops at a mistake and doesn't compute on. It has been done by hand for Bun, where it uncovered the emulated vectors and showed where a crash happens.

- **C and C++:** stops at impossible shifts, reads outside arrays and division by zero. **Rust:** at overflows and broken assumptions of `unsafe` code.
- **When compiling:** warnings for 64-bit values that are cut to 32 bits, and for shifts by 32 or more, as a report for each package.
- **Comparison:** the same inputs through the native program and ours, byte by byte. For Bun's compressors these were 504 cases.
- It becomes `.checked` for every package that our compiler wrappers build. It is a tool for whoever ports a program and never part of the image.

## 8. Measuring against Linux

Existing test suites run on a real Linux and in the OS, and the report shows the differences: musl's `libc-test`, the Open POSIX Test Suite, the system call tests of the
Linux Test Project, `pjdfstest` for files, and the suites that languages have for their own system layer.

The beginning is there: `WASI_SDK=… node scripts/linux-parity.ts` builds the C programs of `packages/wasi-posix/tests/parity` for this Linux and for the OS and compares their output.

The report is a tool, run by hand and before a release. It doesn't block a merge, and nobody keeps a list of expected failures. When we fix something, that behaviour gets its own
test, with a success and the nearest refusal. Real programs decide what is fixed first.

---

## Order

| | Step | Done when |
|---|---|---|
| 1 | The report of part 8 for today's system | It names the differences by cause |
| 2 | The trial with musl, and the target's name, for C | It is decided by the three conditions of part 2 |
| 3 | The table of calls; numbers and layouts in all C programs, the shell, Python and Node | The image is rebuilt, all of its tests pass, and the report has fewer differences |
| 4 | The Rust target; Bun on it | The number of changed places in Bun is counted again. *Target:* at most 60 of the 226 remain |
| 5 | 64-bit pointers: SQLite and zstd with their own tests, then Bun in both forms | Bun's form is decided |
| 6 | The missing calls and files, by need | Programs that brought them up run unchanged |
| 7 | Go on the same table | [Part 4](NEXT_WORK.md#4-go-and-the-c-parts-of-podman) of the other plan |

The trial of 64-bit pointers doesn't depend on steps 2 to 4 and can begin beside them, with SQLite. Bun's known faults are fixed first. The checking build and vectors for all programs can come at any time, each for itself.

**Unmodified test programs for the whole plan:** `curl`, `git`, `tmux`, `redis`, `ripgrep`, `fd` and `uv`, each from upstream's source with nothing but build options. The number of patches each needs is the result.

## Not part of this

Finished Linux programs for other processors (they are refused with a clear message), an emulator, kernel modules, several real users, and compatibility with programs of earlier images.

## What could prove this plan wrong

- **More breaks than it fixes.** Once programs believe that this is Linux, they use calls that they left alone before. Step 3 shows it. If a call can't be done right, it answers `ENOSYS`.
- **musl is larger or needs many changes.** Then wasi-libc stays, with Linux's numbers (part 2).
- **The 226 places don't go away.** The number is an estimate by keyword. Step 4 counts.
- **Lowering breaks threads or exceptions, or makes Bun much larger.** Then Bun stays at 32 bits with the checking build, and 64-bit pointers wait.

## Open decisions

- **Publishing our Rust target or changes to musl** would be work with others outside. Only if you want it.
- **Everything is rebuilt at once** in step 3, so other work on the image waits for that release or goes before it. Recommended: after the image with Chronolog 0.11.0.
