# Building the DuckDB engine for WASI

DuckDB 1.4.4 builds reproducibly to a single-threaded `wasm32-wasip1` command
using Chronolog's opt-in `wasm-eh-v1` standardized WebAssembly exception
handling profile (`try_table`, `throw`, `throw_ref`, `exnref`, internal tags)
and pinned `wasi-sdk-34.0`.

## Reproducible Nix build

From the repository root:

```sh
OUT=$(nix build --cores 2 --max-jobs 1 --no-link --print-out-paths .#duckdb)
(cd "$OUT" && sha256sum --check SHA256SUMS)
node packages/specialty/duckdb/build.mjs --qualify "$OUT/duckdb.wasm"
```

The Nix derivation (`packages/specialty/duckdb/default.nix`) pins:
- `libduckdb-sys-1.4.4.crate` (`sha256: d78bacb8933586cee3b550c39b610d314f9b7a48701ac7a914a046165a4ad8da`), verifying `duckdb.tar.gz` (`9e616339712430f7833b8b91c1baf6535f2609199ab59b6c9668160c0b5afa6a`) and `duckdb/src/include/duckdb.h` (`cbe6a827284375c5a646b8f27dbd3a00808ce8738b5bbb49c190cb1e08540281`).
- `wasi-sdk-34.0` (`x86_64-linux` and `aarch64-linux` tarballs pinned by SHA-256), using LLVM 22's dual C++ standard library with `-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false` and `-lunwind`.

It compiles all 343 translation units from `duckdb/manifest.json` (252 base, 23
`core_functions`, 57 `parquet`, 11 `json`) with `DUCKDB_NO_THREADS=1`,
`DUCKDB_DISABLE_PRINT=1`, and `DUCKDB_DISABLE_EXTENSION_LOAD=1`, archives
`libduckdb.a` deterministically with `llvm-ar rcsD`, and links `main.c` into
`duckdb.wasm` (~27 MiB stripped).

## Minimal WASI compatibility shims applied in the derivation

1. `third_party/thrift/thrift/Thrift.h`: adds `operator==` and `const` on
   `TEnumIterator::operator!=` for LLVM 22 `libc++` `std::__tree`.
2. Force-included `wasi_compat.hpp`: `#include <exception>`, `#undef ERA`
   (colliding with `wasi-libc`'s `<langinfo.h>`), and `sched_getcpu() -> 0`.
3. `src/common/file_system.cpp` and `src/include/duckdb/common/dl.hpp`: return
   empty `optional_idx()` for `GetAvailableMemory`/`GetAvailableDiskSpace` on
   WASI (no `statvfs`/`_SC_PHYS_PAGES`) and disable `dlopen`.
4. `src/main/http/http_util.cpp`: stub `HTTPUtil::InitializeClient` when
   `DUCKDB_DISABLE_EXTENSION_LOAD` omits `httplib.hpp` so zero HTTP socket code
   is compiled.
5. `wasi_shims.c`: no-op `mlock`/`munlock` returning `0` in flat WASI linear
   memory.

## Qualification & engine parity

`node packages/specialty/duckdb/build.mjs --qualify <duckdb.wasm>` verifies:
- Strict WASI Preview 1 function-only imports, `_start` export, and no exported
  exception tags.
- Metering acceptance by `instrumentWasmModule(..., { allowWasiImports: true, allowExceptions: true, memoryMaxBytes: 256 MiB })`.
- End-to-end execution inside `chronolog-shell.wasm` under `wasi-proc-v3` with
  `exceptions: 'wasm-eh-v1'` across CSV, JSON, NDJSON, and Parquet fixtures,
  NULL vs empty-string quoting, error handling, and output/path limits.
- Audited Wasmtime 42 Cranelift parity (`@chronolog/wasi-jet` with
  `auditSampleRate: 1`) confirms bit-identical output and fuel accounting
  (~100M Wasm ops, 0 divergences) on both successful and throwing SQL queries.
