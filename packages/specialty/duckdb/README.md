# DuckDB analytics adapter

The command front end builds as a WASI preview 1 object. Its query tests pass
with the pinned native DuckDB engine. The [guest engine still needs exception support](ENGINE.md).
Keep DuckDB out of signed channel locks until the complete link and
guest checks pass. The official npm `@duckdb/duckdb-wasm` MVP module needs
Emscripten imports such as `env.__cxa_throw`. Chronolog rejects those imports
and Wasm exception-handling instructions under the current metering profile.

The adapter accepts one analytical SELECT, including WITH queries. Use
absolute paths under `/mnt`. Each invocation uses one in-memory database
with one thread, no spill directory, locked settings and extension auto-install
and auto-load disabled. Use ORDER BY when result order matters. Once the
package is available, example commands are

```sh
duckdb -c "SELECT region, sum(total) FROM '/mnt/orders.parquet' GROUP BY region ORDER BY region"
echo "SELECT count(*) FROM '/mnt/events.ndjson'" | duckdb -noheader
```

Output is CSV with a header by default. SQL NULL is an empty field.
An empty string is quoted. The command rejects NULs, SQL input over 1 MiB
and CSV output over 4 MiB. Exit status is 1 on engine or CSV errors and
2 for usage and input errors. The engine's memory setting is 128 MiB.
The guest qualification uses a 256 MiB process ceiling.

## Reproduce the checks

Run from the repository root using Node 24. The native fixture test needs
a Linux x86-64 glibc host, `cc`, `tar` and `curl`. It uses DuckDB 1.4.4
from the digest-pinned npm native bindings package in a temporary directory.
It never packages that host library. For offline builds, set `DUCKDB_HEADER`
and `DUCKDB_NATIVE_TGZ` to the local copies of the pinned inputs.

```sh
node packages/specialty/duckdb/build.mjs --test-native
python3 scripts/build-cc.py
node packages/specialty/duckdb/build.mjs --object
```

The second step requires Zig 0.14.1. The third uses `unzip`, the pinned
YoWASP compiler and its sysroot to write `packages/specialty/artifacts/duckdb-cli.o`.
Expected SHA-256 is `64bae1456eebe4adbebb426f2b0504a62d2021c4e4b26fa7d529b8a5e3403217`.

## Qualify a guest engine

The remaining input is a reproducible single-threaded `wasm32-wasip1`
static DuckDB 1.4.4 archive containing the C API, core functions, JSON
and Parquet. It must use the same WASI ABI as the SDK and be compatible
with Chronolog's metering profile. Use an independently reviewed archive
digest. The build does not fetch engine code at runtime.

```sh
npm ci --ignore-scripts
node packages/specialty/duckdb/build.mjs --link "$DUCKDB_WASI_ARCHIVE" "$DUCKDB_WASI_SHA256"
```

The link step checks the archive, compiles the frontend, links the engine,
checks the imports and entry point, and runs the canonical instrumenter.
It then installs the candidate in a temporary CAS and runs the guest shell
against CSV, JSON, NDJSON and Parquet fixtures. Version, quoting, NULLs,
stdin, output limits and invalid inputs use the same checks as the native
adapter. Only a passing candidate is copied to `artifacts/duckdb.wasm`.
Registry publication requires a separate reviewed channel update.
