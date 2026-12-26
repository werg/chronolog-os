# Python wheels for Chronolog OS

The OS has one Python: CPython 3.13 for wasm32-wasip1, built by `packages/nix-autoport/python`. Packages with C or C++ code ship as wheels whose extension modules are side modules, which the interpreter loads with `dlopen` as described in Chronolog's `docs/WASI_DYNAMIC_LINKING.md`. Everything the OS ships is in one wheelhouse, and pip installs from it offline.

## What ships

`autoport.python.wheelhouse` holds the wheels and an index:

```
/pkg/wheels/<name>-<version>-<tag>.whl        the wheels
/pkg/wheels/<wheel>.whl.metadata              core metadata (PEP 658)
/pkg/wheels/simple/index.html                 the project index (PEP 503)
/pkg/wheels/simple/<project>/index.html       one link per project, with its sha256 and metadata hash
/pkg/wheels/wheelhouse.json                   chronolog-wheelhouse/v1: each wheel's file, sha256, bytes, tags, requirements,
                                              its count of .pyc files, and the Python that compiled them
```

Each wheel ships its bytecode. The wheelhouse build compiles every `.py` file the wheel installs into site-packages, except tests, with the builder's python3.13. It uses hash-based, unchecked `.pyc` files, like the image's standard library, and adds them to the wheel and its `RECORD` with fixed member times, so a rebuild gives the same bytes. A file that does not compile fails the build. pip on the guest compiles nothing (`PIP_COMPILE=0` in `chronolog_pip`): it copies or links the shipped `.pyc`. Before this, every import from the image compiled its sources, since its mounts are read-only, and every pip install compiled each file it installed. The earlier setting, `PIP_NO_COMPILE=1`, did the opposite of what it says: pip reads an environment value as the value of the option's destination, so it turned compiling on.

The image also ships the one-shot builds of the interpreter and of every extension module, the slot's and the wheelhouse's: each lowered and metered as a run does it (Chronolog's `wasiProcV3Build`), for the memory a Python run has. `scripts/build-python-image.mjs` writes them to `artifacts/python-builds/<key>.wasm`, and python.json names each one under `builds.programs` with its lowering, its source and the source's sha256 (`--no-builds` leaves them out, `--builds` makes only them, for a new Chronolog). The interpreter package pins them (`tool.builds`). The pin is what vouches for them, so a device takes them unless its verification policy has it rebuild and compare. They are lazy references, not links: a device fetches a build only when a run takes it, so `python3 -c pass` fetches the interpreter's build and no extension module's, and the first `import numpy` fetches numpy's builds instead of lowering its modules. The builds are not committed: like the rest of the image they are written under `packages/nix-autoport/artifacts/`, packed by `scripts/pack-os-image.mjs` and shipped in `@chronolog/wasm-os-nixpkgs`, and `scripts/check-wasm-os-package.mjs` refuses to pack when a file python.json lists, a build included, is missing or differs. Since no closure carries them, `osImageRoot` lists their roots (`builds`) for a host to hold beside the image root. Tests: `python-os-image` and `python-pinned-builds`.

A notebook kernel or a terminal's Python is a process that stops and resumes, so it needs other builds of the same extension modules: compiled as its interpreter is, for the limits of the Python job program (2 GiB, `PYTHON_JOB_LIMITS`). A device that has to compile them itself does so inside the import, one after the other. `scripts/build-python-job-builds.mjs`, which `scripts/pack-os-image.mjs` runs first, makes them once, after the job program: `artifacts/python-job-builds/<key>.{wasm,json}`, named under `jobBuilds.programs` in python.json. It keeps the builds whose key is there already. The interpreter package pins them with the others. Image preparation does not store them, since they are large and a device takes those of the modules it imports: a host stores them with `storeOsImageBuilds`. A program that runs the image without such a host calls it on its own store, or its first import compiles. Test: `python-job-builds`.

pip uses it with `no-index = true` and `find-links = /pkg/wheels`, or `index-url = file:///pkg/wheels/simple`. Every requirement of every wheel is in the wheelhouse; the build fails on one that is not.

pip installs a wheel from the wheelhouse by reference. See [pip installs by reference](#pip-installs-by-reference).

| Wheel | Tag | Notes |
|---|---|---|
| numpy 2.5.4 | `cp313-cp313-wasi_0_0_0_wasm32` | BLAS and LAPACK from scipy-openblas32 |
| scipy-openblas32 0.3.33 | `cp313-cp313-wasi_0_0_0_wasm32` | OpenBLAS with LAPACK in C, generic kernels; loaded globally |
| scipy 1.18.1 | `cp313-cp313-wasi_0_0_0_wasm32` | without Fortran, so without `scipy.odr` |
| pandas 3.0.4 | `cp313-cp313-wasi_0_0_0_wasm32` | |
| matplotlib 3.11.2 | `cp313-cp313-wasi_0_0_0_wasm32` | its own FreeType, HarfBuzz and Qhull; default backend Agg |
| contourpy, kiwisolver, pillow | `cp313-cp313-wasi_0_0_0_wasm32` | Pillow: PNG and its own formats, no JPEG |
| python-dateutil, six, tzdata, cycler, fonttools, packaging, pyparsing | `py3-none-any` | from nixpkgs |

The tag is what pip on the guest accepts: wasi-libc's `uname()` gives `wasi`, `0.0.0`, `wasm32`, so `sysconfig.get_platform()` is `wasi-0.0.0-wasm32`. Install `tzdata` with pandas: WASI has no time zone database, and pandas requires tzdata only on Windows and Emscripten.

## The interpreter

`autoport.python.image.dynamic` is an ordinary wasm executable that exports everything: all of libpython, libc, libsetjmp, the C++ runtime with exceptions, compiler-rt, zlib and libchronolog-posix, except the libc members libchronolog-posix replaces. A side module can only call what the interpreter contains, so the interpreter contains whole libraries, not only what CPython itself uses. `python3.exports` lists the names. `dlopen`, `dlsym`, `dlclose` and `dlerror` are left undefined and become imports of the host's calls; `-ldl` is not linked, because wasi-libc's `libdl.a` has stubs that would replace them. CPython imports all four (`_ctypes` calls `dlclose`).

The interpreter is built from CPython's source release, pinned by hash in `cpython.nix`, with our patches (`patches/`), wasi-sdk, zlib, our libffi port and libchronolog-posix. No upstream binary is used. The image's `python-image.json` records this build as `source`: the CPython version, the source URL and hash, the patches, and the store path of each build it links. `scripts/build-python-image.mjs --from <image>` copies the image to the OS's `/pkg/python3`. It records the same `source`, with the interpreter's digest, in `python.json`, and it refuses an image whose `python-image.json` has no `source`. `python.json` also records the interpreter's `linking` (`dynamic`).

`import sqlite3` loads `_sqlite3`, a side module (`python/sqlite3.nix`: CPython's `Modules/_sqlite` and the SQLite amalgamation) that the dynamic image holds in `lib/python3.13/lib-dynload`. To change it alone, `nix build .#autoport.python.sqlite3` and `node scripts/build-python-image.mjs --drivers --sqlite3 <output>`.

The interpreter has an exception tag section. Chronolog lowers the exception handling of a dynamic main program and of every side module it loads, as it does for every program. The terminal's `python`, `ipython` and `pip` jobs use a job program built from the same interpreter (`scripts/build-job-programs.mjs`). A job builds the side modules it loads in the same way.

## ctypes

`_ctypes` is a static module of the interpreter, over a libffi port of our own (`packages/nix-autoport/python/libffi`). WebAssembly checks the signature of every call through a function pointer, so `ffi_call` lowers the call to the signature clang gives the same C function and calls it through a thunk of exactly that signature. There is one thunk per supported signature:

- up to 4 parameters of any wasm type;
- up to 6 of i32 and f64;
- up to 16 of i32;
- a struct result's pointer followed by up to 4 of any type.

`ffi_prep_cif` refuses any other signature, so ctypes raises an error rather than the call trapping. Structs follow clang's wasm32 C ABI:

- a struct of one element of its own size is passed as that element;
- an empty struct is left out;
- any other struct is passed by pointer to a copy, and returned through a pointer the caller passes first.

`long double` is two i64. Variable arguments go in a buffer.

These follow from the same signature check:

- **Variadic functions need `argtypes` for their fixed part**, as on macOS arm64. Without them, ctypes calls a variadic function with a fixed signature, and the call traps.
- **There are no callbacks.** A Python function cannot be made into a C function pointer, because WebAssembly makes no code at run time. `CFUNCTYPE(...)(python_function)` raises `NotImplementedError`. Types such as `CFUNCTYPE(c_void_p)`, and function pointers taken from C (`memmove`, `cast`, `CDLL(None).snprintf`), work.

`CDLL(None)` is the interpreter itself, and the host's `dlsym` finds libc's functions in it. A static image has no host dl calls, so `import ctypes` fails there.

## How a wheel is built

`ext.nix` with `wheel = true` builds a nixpkgs `python313Packages.<attr>` with its own PEP 517 backend against our CPython, with `pyext-cc` in side mode as the compiler:

- Every object is compiled `-fPIC` with the same exception and setjmp flags as the interpreter.
- An extension links `-shared -nostdlib --no-entry --unresolved-symbols=import-dynamic --export=__wasm_call_ctors`. What the extension calls and does not define becomes an `env` import. Libraries the interpreter exports (`-lc`, `-lm`, `-ldl`, `-lz`, the C++ runtime) are left out of the link: the interpreter provides them, and the sysroot's copies are not position-independent.
- Dependencies that are wheels (numpy for pandas, scipy and matplotlib) are unpacked for their headers and pkg-config files. Build-time imports use the build Python's own numpy of the same release.

`wheel.mjs audit` checks each built wheel. Every extension must be a side module (`dylink.0`) that imports only from `env`, `GOT.mem` and `GOT.func`, exports its `PyInit_<name>` and `__wasm_call_ctors`, and defines no exception tags of its own. The audit writes `wheel.json` with each module's digest, size, exception profile and imports. `wheel.mjs check` then compares every wheel's imports with `python3.exports`, and the wheelhouse is not built if anything is missing. A `GOT` entry for a symbol the module defines itself, such as a vtable or typeinfo, is not counted, because the loader resolves it to the module's own export. A function the module both defines and imports from `env` (a weak definition with default visibility) is counted: the loader binds an `env` function only from a module loaded earlier.

Extensions build with SIMD of fixed width (`-msimd128`), for threads (`--target=wasm32-wasip1-threads -pthread`, as the interpreter) and without link-time optimization. The link itself is for `wasm32-wasip1`: the memory is the interpreter's, and a side module that asked for a shared one of its own would not load. `errno` is a call to the interpreter's `__errno_location`, so each thread has its own. `pyext-cc` drops `-flto` and the wheels configure meson with `-Db_lto=false`, because an optimizing link would generate code without the exception and `setjmp` lowering. In side modules, pybind11's exception classes keep the hidden visibility of the rest of pybind11 (`PYBIND11_EXPORT_EXCEPTION` is empty). scipy's FFT uses ducc without its thread pool, and HiGHS keeps its thread-local executor state private to one file, as on Windows.

## Libraries shared by several wheels

numpy and scipy both use BLAS and LAPACK. The library ships once, in the `scipy-openblas32` wheel (the name numpy and scipy use for this library upstream), as one side module that exports every BLAS, CBLAS and LAPACK function. `scipy_openblas32.load()` imports it with `RTLD_GLOBAL`, which makes those functions available to every module loaded after it. numpy and scipy call `load()` from `_distributor_init_local.py`, before their own extensions load, and list `scipy-openblas32` as a requirement, so pip installs it.

Their extensions are linked against a pkg-config file with no libraries, so every BLAS call stays an import. `wheel.mjs audit --global` marks the library's wheel and lists the names it provides; `wheel.mjs check` counts those names as available to the other wheels.

OpenBLAS is built with its own kernels for Wasm SIMD (`WASM128_GENERIC`), without threads of its own but with locks (`USE_LOCKING`), since numpy calls it from several, and with the core count fixed at one: the library and its results do not depend on the machine that built or runs it.

numpy has vector loops for some functions only on processors Wasm is not. `numpy_simd.py` puts ours in their place (`numpy_simd_math.c`, `numpy_simd_sort.cpp`):

- `exp`, `log`, `sin`, `cos` and `tanh` of `float32` and `float64` compute two or four numbers at a time, by the C library's own method and tables, so every result has the bits the C library gives.
- `sort` of 16- and 32-bit numbers uses Highway's vector quicksort; `sort` of 64-bit numbers, and `argsort` of both, sort by digits. Short arrays keep numpy's own sort.

### One product on several cores

The library makes no threads, since those of one process take turns, but a large product of `float32` or `float64` matrices (2 billion multiplications, 1260 cubed, or more) goes in parts to helper processes. `openblas_parts.c` cuts the result into four strips, computes the first itself and gives each other one to a process of its own (`scipy_openblas32/openblas-part`, `openblas_part.c`):

1. The matrices the helpers need go into a file without a name in `/tmp`, which each helper has as its input.
2. A helper reads its part, calls `sched_yield` and computes. From the yield on it needs nothing of the host, so Chronolog can have it compute in a worker while the others do too (Chronolog `docs/FASTER_PROGRAMS.md`, "At the same time, with the same result").
3. It writes its strip into the file and ends, and the library reads the strip from there.

There are always four strips, on any device: a device with one core computes them one after the other. A kernel gives the same bits for a block of any size, so the result is also what one process alone computes. A helper holds at most 32 MiB of the matrix that all need: of larger ones the product goes in rounds. A strip whose helper cannot start, or fails, is computed by the library. `OPENBLAS_NUM_THREADS=1` turns helpers off, as for threads elsewhere.

Products inside LAPACK (`solve`, `eigh`) and of a matrix with its own transpose (`syrk`) stay in one process.

A wasm module imports a function with one exact type, and the loader refuses a module whose import has another type than the function its provider exports (`symbol of another type: <name>`). Native C code tolerates such differences, so the sources had several:

- OpenBLAS's own LAPACK routines (`getrf`, `potrf` and others) and some of its C translations of LAPACK returned `int`, where a Fortran subroutine returns nothing.
- `xerbla` was called without the hidden length of its name in five places, and `xerbla_array` took one.
- `chla_transtype` wrote its character through a result pointer instead of returning it.
- numpy declared every LAPACK routine returning `fortran_int`.
- scipy declared `getrf` and `getri` returning an integer, and passed `dlagtm` a string length that it does not take.

The build makes all of them use the types scipy's `cython_lapack` declares: subroutines return nothing and take no hidden lengths. The OpenBLAS source is rewritten by `openblas_fortran_abi.py`, and numpy and scipy are changed in their `postPatch`. Two checks keep it so:

- `wheel.mjs audit` refuses a module in which wasm-ld had to stub a call through a mismatched declaration (a `signature_mismatch` function, which traps).
- `wheel.mjs check` compares the type of each function a wheel imports with the type the global wheel exports.
- Extensions declare methods and attribute functions with fewer or more parameters than Python calls them with, and cast the pointer. Elsewhere that works; a Wasm call traps. Our interpreter asks the host how many parameters a library's functions take (`dl_param_counts`) and calls each with that many (`patches/cpython-wasm.patch`). NumPy 2.5.4 has eight, `array.dtype = …` and `copy.copy(np.float64(1))` among them. A function that takes or returns something other than an `i32` where Python has a pointer still traps, and so does a wrong type slot (`tp_…`).

## Extensions that call dlopen

Decision: an extension that loads libraries itself calls the host's `dlopen`, `dlsym`, `dlclose` and `dlerror` directly. The host binds those imports in a side module itself, as it does in the interpreter, instead of looking them up in another module's exports (Chronolog `abe05d85`, `docs/WASI_DYNAMIC_LINKING.md`, "The host's dl calls"). All modules share the process's one loader: the same handle table, so a library opened from an extension has the same handle the interpreter gets for that path, and the same `dlerror` slot.

On our side this needs nothing in the extension's build. `pyext-cc` drops `-ldl` from side links, so the calls become `env` imports. `wheel.mjs audit` counts the four as provided by the host, not by the interpreter. It refuses a module that takes the address of a dl call (`GOT.func.dlopen`), which the host refuses because no module exports one, and a module that imports the host's own names (`__chronolog_*`, `__asyncify_*`, `asyncify_*`). Any module may import any subset of the four.

matplotlib's `_tkagg` is the one extension in the wheelhouse that calls `dlopen` (to find Tk); it loads only for the TkAgg backend, and Tk is not in the OS. numpy, pandas, scipy and matplotlib with Agg do not call it.

The other design was wrappers in the interpreter: exported functions such as `__chronolog_dlopen` that call the host, with each extension's calls renamed to them. It was rejected because it needs a renamed link for every extension and a second way into the loader, and it would make the interpreter's exports part of the dl contract.

## pip installs by reference

The OS mounts each wheel of the wheelhouse unpacked as well, at `/pkg/wheel-files/<wheel>/<path in the wheel>`. The tree is made when the image's packages are stored (`wheelFilesTree` in `packages/wasm-os/src/preinstalled.mjs`). It leaves out each wheel's `RECORD`, which pip writes. It also leaves out any wheel with a `.data` directory (files for places other than site-packages) and any wheel it cannot read (zip64, a compression other than stored or deflated, a path outside the wheel).

When pip installs a wheel, `chronolog_pip` links its files instead of writing them if all of these hold:

- the wheel is in `/pkg/wheels`, and `/pkg/wheel-files/<wheel>` exists;
- the target is a drive directory (`/mnt/...`; by default the shared venv's site-packages), and the purelib and platlib directories are the same;
- the `/dev/chronolog` `link` call is accepted.

The link is one call (`chronolog.link`). pip then writes only what it makes itself: `RECORD`, `INSTALLER`, `REQUESTED`, entry-point scripts, and any file it must mark executable. It prints `Linking <wheel> from the image (<n> files)` for each linked wheel.

The drive entries name the image's blobs, so the step stages one `writeTree`. A peer that runs the step again neither inflates nor writes the wheel, and every peer reads the files as it reads the image.

When the link is refused, pip writes every file as anywhere else. That happens in a one-shot run, which cannot link, and in a Chronolog without the call.

Requirements and costs:

- **Writing pip's records.** pip writes its records with a temporary file and `os.replace` in the dist-info directory, so a resident process needs `path_rename` as well as its `/tmp`. Upgrades and uninstalls also need `path_remove_directory`.
- **Storing the tree.** It costs one blob per unpacked file when an OS with a wheelhouse is created: about 5,800 files and 175 MB for the current wheelhouse, about 16 s in Node. The OS stores it once, and the drive's entries name its blobs from then on.

## Checks

- `nix build .#autoport.python.wheelhouse`: builds every wheel, audits each, checks every import against the interpreter and the global wheels, and checks every requirement.
- `packages/nix-autoport/python/smoke.mjs`: runs a built static image under the OS runtime and compares exact output twice. A smoke case that installs from the wheelhouse into a venv needs the host's dl calls in the runtime.

## The projects' own tests

`node scripts/wheel-tests.mjs --with <folder> numpy` runs NumPy's own test files in the OS (scipy's and pandas' too), as `scripts/cpython-tests.mjs` runs CPython's; `<folder>` holds what pytest needs. Some results differ from other machines for good, because Wasm does:

- **No floating-point exception flags.** Wasm has no status register, so NumPy never warns of an overflow, an invalid value or a division by zero that only the flags would show (`TestSpecialFloats`).
- **A NaN made by an operation has one bit pattern, positive.** Every device then computes the same bits. `float32(-nan)` of a double loses its sign (`TestBoolCmp`, `TestFPClass`).
