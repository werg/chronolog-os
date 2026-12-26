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

Pass `biome`, `resvg`, `ruff` or `typst` to build or check a single command. The first test
uses Node's WASI implementation with the executables and Typst font pack.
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
printf 'x=[1,2]\n' | ruff format -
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

## DOT diagrams with Graphviz

Run `nix build .#dot` to cross-compile Graphviz 16.1.3 and the
wasi-graphviz v0.1.7 C adapter. Nix pins both source archives. The build
uses only the adapter sources and build scripts from the latter archive.

For a local build use Node 24, the locked npm dependencies, Zig 0.14.1,
Python 3.12+, Bash, CMake, Make, Bison, Flex and pkg-config. Supply
[Graphviz](https://gitlab.com/graphviz/graphviz/-/archive/16.1.3/graphviz-16.1.3.tar.gz)
and [wasi-graphviz](https://codeload.github.com/pablormier/wasi-graphviz/tar.gz/refs/tags/v0.1.7)
as compressed tarballs. The builder checks their SHA-256 digests.

```sh
node scripts/build-dot.mjs --from-source graphviz-16.1.3.tar.gz wasi-graphviz-0.1.7.tar.gz
```

Without `--from-source` the script adapts the upstream binary, either
from a supplied path or downloaded with curl. This local convenience
mode has its own digest check and produces a different binary.
The command reads up to 1 MiB of DOT on stdin and writes SVG on stdout.

```sh
echo 'digraph { source -> report }' | dot -Tsvg > chart.svg
```

Keep `dot.lib.zip` with the executable. The included notices identify
Graphviz 16.1.3, its WASI adapter, their source trees and license.

## JavaScript, TypeScript, JSON and CSS with Biome

The CLI uses Biome 0.5.7 parsers and formatters on explicit UTF-8 files
of up to 4 MiB each. JavaScript and TypeScript linting runs the upstream
`correctness` and `suspicious` rule groups. JSON and CSS have narrower
syntax-tree checks for repeated key spellings and empty rule blocks.
No project config or directory traversal is required.

```sh
biome format --write app.ts style.css
biome lint app.ts data.json
biome check app.ts
echo 'const n=42' | biome format --stdin-file-path example.js
```

The `format` command reports pending changes by default. Pass `--write`
to update files in place. The `check` command also runs lint checks.
With `--stdin-file-path`, the name selects a language and formatted text
goes to stdout. Diagnostics go to stderr and positions are byte offsets.

## Reports with Typst

The compiler uses Typst 0.13.1. It reads source files and resources
relative to the input directory. Package imports and system dates are
unavailable. Supply dates in the document for reproducible output.

```sh
typst compile report.typ report.pdf
typst compile report.typ report.svg
typst compile report.typ report.png
echo '= A short report' | typst compile --format pdf - - > report.pdf
```

Each input file has an 8 MiB limit. SVG and PNG exports stack pages
vertically. PNG uses one pixel per point with an 8,388,608 pixel cap.
Rasterizing an A4 page can exceed the default 500 million fuel budget.
The guest integration test sets `maxFuel: 2_000_000_000` for the Typst OS.
A smaller page reduces the cost of rasterization.

The builder copies a 2.7 MiB font pack with its licenses and notices
from the locked `typst-assets` crate into `artifacts/typst-lib/`.
Nix also writes a deterministic `typst.lib.zip` with the same files. The
`typst.wasm` file and fonts belong in the same registry package.
Pass `libFiles: readTypstLibrary()` to `putWasiToolPackage` or
`publishRegistryPackage` to mount these assets under `/pkg/typst/lib/`.
[The integration test](../../tests/specialty.test.mjs) exercises that
setup. Use `--font-path /mnt/fonts` to load a different directory of
TrueType and OpenType fonts instead.

## Small self-hosted C programs

Run `nix build .#wcc` to bootstrap [XCC](https://github.com/tyfkda/xcc)
from the pinned MIT-licensed sources. Package `wcc.wasm` with the files in
`wcc-lib` as its library tree. The compiler itself is about 340 KiB. Its
bundled headers and libc support a subset of C. For example, the in-log
test builds and installs an executable with `wcc hello.c -o hello.wasm`.
Use explicit paths below `/mnt` when working in a subdirectory.

## C and C++ with guest Clang and LLD

Run `nix build .#cc`, or use Python 3 and Zig 0.14.1 to run
`python3 scripts/build-cc.py`. The script verifies the pinned
`@yowasp/clang@22.0.0-git20695-13` archive before extracting any files.
Pass `--archive local.tgz` to use the same build offline. The compiler and
linker come from the upstream Preview 1 multi-call executable. The Zig
driver is built here. The upstream JS component runtime is unused.

Install the driver as `cc` and the compiler as `llvm`. Attach each
unpacked library to its own immutable `libRoot`. The `cc.lib.zip` archive
contains the sysroot and notices. Both that archive and `llvm.lib.zip`
include `THIRD_PARTY_NOTICES.txt` for independently distributed packages.
Both mount names matter. The compiler is about 71 MiB before compression, so
it only belongs in an opt-in environment. Commands run under the normal
guest fuel, memory and VFS limits. C++ headers can consume significant
fuel. The driver supports one translation unit, C or C++ based on the
file extension, plus `-c`, `-o`, `-O` levels, `-Ipath`, `-Dname` and
`-std=...`. The default output is `a.wasm` or `a.o` with `-c`.

```sh
printf '#include <stdio.h>\nint main(){puts("hello");}\n' > /mnt/hello.c
cc /mnt/hello.c -o /mnt/hello.wasm
sha256sum /mnt/hello.wasm
```

To install a reviewed output from a public drive, pass the approved
digest to the host. The helper lowers Wasm exceptions and threads
(`loweredProgram`), validates against WASI Preview 1 plus the runtime's
`POSIX_IMPORTS` (`allowProcImports: true`, 64 MiB memory cap), and submits
one installation fact. It rejects private environments, changed files, and
any forbidden imports.

```js
import { installOsPackageFromVfs } from '@chronolog/wasm-os/install-built'

await installOsPackageFromVfs(app, {
  name: 'dev', pkgName: 'hello', path: '/mnt/hello.wasm', sha256: reviewedDigest,
})
```

With the artifacts present, `node --test tests/specialty-cc.test.mjs`
compiles and executes both a C and a C++ command on the metered host.
`node --test tests/install-built.test.mjs` checks the review boundary
and hot installation on an in-memory log.

## Reproducible builds

The [WASI workflow](../../.github/workflows/reproducible-wasi.yml) runs
the locked Nix builds independently on two runner images. A separate job
checks the complete output set and compares SHA-256 digests, then tests
the verified artifacts. Provenance runs for the main branch and release
tags outside pull requests. Reproducibility covers the local builds and
packaging. The upstream YoWASP compiler is a pinned binary input.
