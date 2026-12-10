# Building the DuckDB engine for WASI

A direct C++ build can produce WASI object files. Linking the current C++ runtime
and admitting the resulting Wasm are separate blockers. CI can already test
the native database and the WASI CLI object independently. See the
[adapter checks](README.md) for the full guest qualification gate.

## Reproducible engine sources

The `libduckdb-sys` 1.4.4 source archive supplies 252 base translation units,
23 for core functions, 57 for Parquet and 11 for JSON in `duckdb/manifest.json`.
Its C header matches the adapter's pinned header byte for byte. These commands
extract the inputs in an empty directory.

```sh
curl -fsSL https://static.crates.io/crates/libduckdb-sys/libduckdb-sys-1.4.4.crate -o source.crate
echo 'd78bacb8933586cee3b550c39b610d314f9b7a48701ac7a914a046165a4ad8da  source.crate' | sha256sum -c -
tar -xzOf source.crate libduckdb-sys-1.4.4/duckdb.tar.gz > duckdb.tar.gz
echo '9e616339712430f7833b8b91c1baf6535f2609199ab59b6c9668160c0b5afa6a  duckdb.tar.gz' | sha256sum -c -
tar -xzf duckdb.tar.gz
echo 'cbe6a827284375c5a646b8f27dbd3a00808ce8738b5bbb49c190cb1e08540281  duckdb/src/include/duckdb.h' | sha256sum -c -
```

## Direct compilation results

Using the repository's YoWASP clang, the C++17 target
`wasm32-unknown-wasip1`, the manifest include directories and
`DUCKDB_NO_THREADS`, we tested the C API translation unit
`src/main/capi/duckdb-c.cpp`. We disabled remote installation and extension
loading, selected the three statically linked extensions, and enabled WASI
signal and memory map emulation.

* With exceptions disabled, `common/optional_idx.hpp:23` requires `throw`
  and `main/query_result.hpp:116` requires `try`. SQL errors also use catch
  handlers in `duckdb_query`. Discarding those handlers would turn ordinary
  errors into process aborts.
* With standardized Wasm exceptions enabled, that translation unit compiles
  and references `__cpp_exception` and `__cxa_throw`. The additional clang
  `-cc1` options were `-fcxx-exceptions -fexceptions -exception-model=wasm
  -target-feature +exception-handling -mllvm -wasm-enable-eh
  -mllvm -wasm-use-legacy-eh=false`.
* A minimal C++ program throwing and catching an integer failed to link with
  the packaged libc++, libc++abi and libc. Unresolved symbols include
  `__cxa_allocate_exception`, `__cpp_exception`, `__wasm_lpad_context` and
  `_Unwind_CallPersonality`. An exception-capable runtime and unwinder would
  address this link step. We did not build all 343 translation units.
* The current replay instrumenter rejects both exception tags and exception
  instructions. The following independent probe uses a valid Wasm module
  containing a tag and a throw, with no imports. Run it from the repository
  root after `npm ci --ignore-scripts`.

```sh
node --input-type=module <<'JS'
import { instrumentWasmModule } from '@chronolog/peer-session/kernel'
const bytes = Uint8Array.of(
  0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0, 13,3,1,0,0,
  7,10,1,6,95,115,116,97,114,116,0,0, 10,6,1,4,0,8,0,11,
)
console.log(WebAssembly.validate(bytes)) // true
instrumentWasmModule(bytes, { allowWasiImports: true, memoryMaxBytes: 256 * 1024 * 1024 })
// WASM_MODULE_REJECTED:exceptions
JS
```

## What would unblock CI

A guest artifact needs exception handling lowered into ordinary Wasm control
flow with complete C++ unwinding, or an explicitly versioned Chronolog profile
supporting exceptions. The latter needs deterministic fuel and depth accounting
through throws, catches and rethrows, plus matching trap behavior in Node,
Chromium and the native jet. Existing profile behavior must remain replayable.
Then build and pin the complete static archive, run the adapter's `--link`
gate against it, and verify independently rebuilt bytes before adding a data
preset release.
