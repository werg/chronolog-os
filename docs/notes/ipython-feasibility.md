# IPython on Chronolog OS: feasibility

Status on 2026-12-14. Measured with the pinned CPython 3.13.17 WASI build
(`packages/wasm-os/src/cpython.mjs`) and IPython 9.19.1. Fuel counts are
Wasm operations as `executeWasiProcV3` reports them.

## Summary

- IPython runs on our CPython 3.13 WASI. It does not run on RustPython.
- `python3 -m chronolog_ipython` gives an IPython session today as a one-shot
  command: input from stdin, cells, `Out[n]`, `?` help, `%timeit`, colored
  tracebacks, and an exit at `exit`. `chronolog_ipython.execute(code)` runs one
  cell and returns notebook MIME bundles.
- A resident session, where the process waits between inputs and can be forked,
  needs no Asyncify over the interpreter. CPython can run as a reactor: the
  host calls into it once per input, and the state between calls is only linear
  memory and the stack pointer. A Node probe showed this with the pinned binary.
- Two changes are needed in Chronolog's materializer: proc-tree processes need
  read-only `/pkg` mounts, and a reactor step (or a one-function Asyncify loop).
  Without `/pkg`, CPython cannot find its standard library in a proc-tree process.

## What exists

| Item | Value |
| --- | --- |
| Source | `brettcannon/cpython-wasi-build` v3.13.17, wasi-sdk 24, pinned by SHA-256 in `CPYTHON_WASI` |
| `python.wasm` in the release ZIP | 29.3 MB, 20 MB of it DWARF; code 4.26 MB, data 3.0 MB, 9,923 functions, 42 WASI imports |
| Stripped `cpython.wasm` we ship | 7.3 MB; exports only `memory` and `_start` |
| Standard library with bytecode | `cpython.lib.zip`, 7.0 MB |
| How it runs | `/pkg/python3` package; one-shot `wasi-proc-v3` command; `chronolog env lock` with `image:python3` or the Core `python` preset |
| Startup | `python3 -c pass`: 170 million operations, 0.6 s in Node |

Built-in C modules include `_asyncio`, `_decimal`, `_json`, `_pickle`,
`_socket`, `_elementtree`, `pyexpat`, `unicodedata`, `select`, `_lsprof`,
`_zoneinfo`, `array`, `math`, `cmath`, the hash modules (`_md5`, `_sha1`,
`_sha2`, `_sha3`, `_blake2`), and test modules (`_testcapi` and others).
Missing: `zlib`, `_bz2`, `_lzma`, `_sqlite3`, `_ctypes`, `_ssl`, `_hashlib`,
`_uuid`, `readline`, `termios`, `fcntl`, `mmap`, `resource`, `pwd`, `grp`,
`_posixsubprocess`, `_multiprocessing`, `_curses`. There are no threads and no
`dlopen`. A Wasm `.so` in a wheel is stored, but nothing can load it.

## IPython on each interpreter

**RustPython (`py.wasm`, RustPython 0.5).** Not feasible. Its bundled library has
no `__future__`, so `import traitlets` fails. With CPython's 3.13 standard
library on the path, `import typing` fails because `collections` lacks
`defaultdict`. IPython's tracebacks also depend on `executing` and `stack_data`,
which read CPython bytecode.

**CPython 3.13 WASI.** Works. Results for one-shot runs with all input given at once:

| Run | Operations | Node time |
| --- | --- | --- |
| `import IPython` | 1.58 billion | 1.0 s |
| Core `InteractiveShell` and two cells | 2.07 billion | 1.1 s |
| `IPython.start_ipython(['--simple-prompt'])` and exit | 3.77 billion | 1.7 s |
| `chronolog_ipython` session with `?`, `%timeit` and a traceback | 4.0–5.6 billion | 1.1–1.9 s |

The shell's default limit is 500 million operations. An OS that runs IPython
needs a limit of about 8 billion (`createOs(app, { maxFuel: 8_000_000_000 })`,
as the Core Python test uses). Linear memory after starting IPython: 20–27 MiB.

What breaks on WASI, and what happens:

- sqlite history: `_sqlite3` is missing. IPython 9.19 detects this and keeps
  history in memory. No option is needed.
- Threads: unused. The history thread starts only with sqlite.
- `pexpect` and `psutil`: imported lazily. They are not pinned. `!cmd` and
  `%system` fail with an error, since WASI has no subprocess.
- `jedi`: imported lazily. It is not pinned (33 MB unpacked, mostly type
  stubs). Without jedi, IPython uses its own completer.
- `prompt_toolkit`: imports fine, but its full-screen prompt needs termios and
  `select` on stdin. The terminal app works with `--simple-prompt`. The session
  driver uses the core `InteractiveShell` and does not load it (1.7 billion
  fewer operations).
- `input()` inside a cell: it cannot wait. The driver raises
  `StdinNotImplementedError`, as Jupyter kernels do when stdin is disabled.
- Home directory: IPython creates `$HOME/.ipython/profile_default`, as it does
  on any system.

Pinned libraries, all pure wheels, 4.4 MB of library ZIPs with bytecode:
`ipython` 9.19.1, `ipython-pygments-lexers` 1.2.0, `traitlets` 5.16.1,
`decorator` 5.3.2, `matplotlib-inline` 0.2.2, `prompt-toolkit` 3.0.53,
`wcwidth` 0.9.6, `stack-data` 0.6.3, `executing` 2.3.0, `asttokens` 3.0.2,
`pure-eval` 0.2.4. `pygments` 2.19.2 was already pinned.

## Making the session resident

A session must wait for input, keep its state, and be forkable while it waits.
In this OS that means a proc-tree process.

**Asyncify over the whole interpreter.** `compileResumableWasm` inserts a poll
at every fuel check, so Asyncify instruments almost every function of a 4.3 MB
code section. It also skips post-Asyncify optimization for modules over 256 KiB.
The result was not built, because it is a heavy job. Expect the code to grow by
1.5 to 2 times or more, and the interpreter to run slower. The reactor design
below avoids this.

**JSPI.** Not usable. A suspended JSPI stack lives in the engine and cannot be
written to a checkpoint, so a process could not be forked or resumed on another
replica.

**A narrow `asyncify-onlylist` on the stdin read path.** Not feasible inside a
cell. When a cell calls `input()`, the C stack passes through
`_PyEval_EvalFrameDefault`, vectorcall, `exec`, and generator sends, all
through function pointers. The onlylist would have to cover every function that
can appear there. A missing function corrupts the stack on resume.

**CPython as a reactor (recommended).** The pinned binary keeps the name
section in the release ZIP. Every function a reactor needs is present, at fixed
indices for this digest:

| Function | Index | Signature |
| --- | --- | --- |
| `__wasm_call_ctors` | 42 | `() -> ()` |
| `malloc` | 9593 | `(i32) -> i32` |
| `PyConfig_InitPythonConfig` | 4170 | `(config) -> ()` |
| `Py_InitializeFromConfig` | 4431 | `(status_out, config) -> ()` |
| `PyRun_SimpleString` | 4579 | `(code) -> i32` |

Appending exports changes no index, so no CPython rebuild is needed. The probe
exported these functions and the stack pointer, then:

1. called the constructors, initialized Python from the environment
   (`PYTHONHOME`, `PYTHONPATH`), and ran
   `import chronolog_ipython as k; k.boot()` (0.4 s, 20 MiB of memory, stack
   pointer back at its top);
2. ran each later input in a **new instance** restored from the previous memory
   and stack pointer only;
3. forked: from the state after `x = 6*7`, one branch ran `x += 1` and the other
   `x -= 1`, then each showed `x`. The outputs were `Out[4]: 43` and `Out[4]: 41`.
   Each step took about 35 ms.

IPython replaces `__main__`, so each step must call
`__import__('chronolog_ipython').step()`, not a name bound at boot.

There are two ways to run this as a reducer. Both need the `/pkg` mounts below.

- **A reactor step in proc-tree** (cleanest). A process declares an init entry
  and a step entry. Each delivery calls the step entry on the restored memory
  and globals. The checkpoint is the Merkle memory pages plus the globals, with
  no Asyncify stack. `tests/wizer-snapshot-fixture.mjs` already restores and commits this
  state on the host. This is a new execution path in the materializer.
- **A one-function Asyncify loop** (works with the current continuation
  runtime). Add one function, `init; loop { poll(); PyRun_SimpleString(step) }`,
  and run Asyncify with `asyncify-onlylist` set to that function alone. The poll
  is only called there, so no other function needs instrumenting. The
  existing fuel and depth instrumentation stays. `step()` reads fd 0
  non-blocking: with a terminal attached, an empty read returns `EAGAIN`, which
  sets `waitReason: 'stdin'`, so the next poll suspends. Use
  `fuelPolicy: 'per-transition'`, so each step gets its own budget. A runaway
  cell then exhausts its budget, the delivery is refused, and the session stays
  at its previous checkpoint.

### Upstream changes needed in Chronolog

1. **`/pkg` in proc-tree processes.** `buildQuantumWasiHost` preopens only
   `/mnt`. `executeWasiProcV3` passes the descriptor's packages to a quantum
   only as programs a guest may spawn (`resolveChild`). CPython needs
   `/pkg/python3/lib/python3.13` and the library mounts, read-only and
   content-addressed, as one-shot runs have them. Without this, no CPython
   process can start in proc-tree, whatever the suspension design.
2. **A metered monotonic clock in quanta.** One-shot runs report
   `CLOCK_MONOTONIC` as fuel used × 1 µs. Quanta report the operation time for
   both clocks, which never advances. `%timeit` without `-n` would then loop
   until the budget runs out.
3. Optional: the reactor step entry described above.

An alternative to change 1 would be to place the standard library in the drive
under `/mnt/system`. It is rejected because it duplicates `/pkg`.

## Notebook kernel

`chronolog_ipython.execute(code)` returns
`{status, execution_count, stdout, stderr, outputs: [{type, data, metadata}], error?}`.
Here `data` is IPython's MIME bundle (`text/plain`, `text/html`, and so on).
This is what a Jupyter-style front end needs. The same function becomes the
reactor step for a notebook, with the cell passed in place of stdin.
`image/png` from matplotlib needs `zlib`, which this build lacks (see below).

## C extensions and numpy

There is a single toolchain: this CPython plus statically linked C extensions.
Adding numpy means rebuilding `python.wasm` from the same CPython 3.13.17 source
with wasi-sdk (the `Tools/wasm/wasi.py` flow):

- Build numpy 2.x with meson and a wasm32-wasi cross file:
  `-Dallow-noblas=true` (numpy's bundled `lapack_lite`),
  `-Dcpu-baseline=none -Dcpu-dispatch=none`, threading disabled, and the
  long-double format set explicitly (`IEEE_QUAD_LE` on wasm32) because the
  build cannot run probes.
- Link the extension objects into the interpreter. Register each by its full
  dotted name in `Modules/Setup.local` (`*static*`), for example
  `numpy._core._multiarray_umath`, `numpy.linalg._umath_linalg`,
  `numpy.fft._pocketfft_umath`, and the Cython `numpy.random.*` modules.
  `BuiltinImporter` resolves dotted built-in names. numpy's Python files ship
  as a pinned library like the others.
- C++ parts (pocketfft, the sort templates) must build with `-fno-exceptions`
  and a patch where they throw. Proc-tree refuses modules compiled with
  Wasm exceptions, and wasi-sdk 24 has no C++ exceptions.
- Add `zlib` in the same rebuild: `gzip`, deflate in `zipfile`, `np.savez_compressed` and PNG output all need it. Dropping the
  `_test*` modules would save space.
- After the rebuild, the reactor function indices change. Pin them to the new
  digest.
