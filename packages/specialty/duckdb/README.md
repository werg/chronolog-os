# DuckDB analytics adapter

The command builds reproducibly as a single-threaded `wasm32-wasip1` command
using Chronolog's `wasm-eh-v1` exception-handling profile and `wasi-sdk-34.0`
(see [ENGINE.md](ENGINE.md)). The official npm `@duckdb/duckdb-wasm` MVP module
is unused because it requires Emscripten host imports (`env.__cxa_throw`).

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

Build the complete `duckdb.wasm` reproducibly via Nix and run the guest
qualification suite under `wasi-proc-v3` (`exceptions: 'wasm-eh-v1'`):

```sh
OUT=$(nix build --cores 2 --max-jobs 1 --no-link --print-out-paths .#duckdb)
node packages/specialty/duckdb/build.mjs --qualify "$OUT/duckdb.wasm"
```

You can also link an independently supplied static archive with `--link`:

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
