# Optional WASI commands

These binaries are built independently of `@chronolog/wasm-os`. The base
package includes neither the binaries nor their Rust dependencies.

From the repository root, use the Rust version and target in
`rust-toolchain.toml`, plus Node 24.

```sh
node scripts/build-specialty.mjs
node scripts/build-specialty.mjs --check
node --test packages/specialty/test.mjs
npm ci --ignore-scripts
node --test tests/specialty.test.mjs
```

Pass `resvg` or `ruff` to build or check a single command. The first test
uses Node's WASI implementation and needs only the two built executables.
The second installs them as `chronolog-pkg/v1` DAGs on an in-memory log
and exercises the actual shell, VFS, and `wasi-proc-v3` runtime.

The builder checks the compiler version, builds with `--locked`, normalizes
paths, validates the command ABI and prints the SHA-256 of each output in
`packages/specialty/artifacts/`. The lock pins `get-size2` to 0.10.1 for
compatibility with Ruff's `compact_str` 0.9. Use the Nix derivation in
[default.nix](default.nix) for an offline build from the pinned crates.
These commands only produce local binaries. Registry publication and
verification of signed channel locks are separate operations.

## Python with Ruff

The CLI calls the upstream Ruff 0.15.21 linter and its matching Python
formatter. Give it explicit Python or stub files, or use `-` for stdin.
A source file is limited to 4 MiB. It skips directory traversal, project
configuration discovery and local caches. Default rules apply unless
`--select` specifies a comma-separated list. Only safe fixes are applied.

```sh
ruff check example.py
ruff check --select I --fix example.py
ruff format example.py
ruff format --check example.py
printf 'x=[1,2]\\n' | ruff format -
```

Formatting and `check --fix` write files in place. With stdin they send
the transformed source to stdout. A diagnostic or pending formatting
change in check mode exits 1. A bad invocation or I/O error exits 2.

## SVG with resvg

The command uses resvg 0.45.1 with its software rasterizer. Use UTF-8 SVG,
inline image data, and optional explicit font files. External image paths
are ignored. There is no system font discovery. Text rendering needs a
font supplied with `--font-file` from the VFS or a pinned package library.

```sh
resvg chart.svg chart.png
resvg --width 800 --font-file /mnt/fonts/report.ttf chart.svg chart.png
cat chart.svg | resvg - - > chart.png
```

Width or height preserves aspect ratio. The input SVG and each font file
are individually capped at 8 MiB. The output is capped at 8,388,608 pixels.
Fuel, memory, and VFS limits in the selected runtime still apply.
