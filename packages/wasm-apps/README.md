# C applications compiled directly to Wasm

This package contains a real C command, `chronolog-filter`, compiled with a pinned
WASI SDK and wasi-libc. The committed module runs directly in a Wasm engine. It
does not contain or invoke the RISC-V or ARM machine emulator.

The execution profile is **`wasi-proc-v3`** with the core-module ABI
**`wasi_snapshot_preview1`**. This command demonstrates a portable application
build and packaging lane. It is not a Linux kernel port or a claim that arbitrary
Linux programs already implement this profile.

## Command contract

Pass the executable name as `args[0]`, followed by one option:

| Option | Standard output |
| --- | --- |
| `--upper` | Input bytes, with ASCII `a`–`z` converted to `A`–`Z` |
| `--lower` | Input bytes, with ASCII `A`–`Z` converted to `a`–`z` |
| `--count` | One JSON line containing `bytes`, newline `lines`, and ASCII-whitespace-delimited `words` |
| `--help` | Usage text |

Bytes outside ASCII, including NUL, are preserved by case conversion. Counting
uses ASCII space, tab, newline, vertical tab, form feed, and carriage return as
word separators. A non-newline-terminated final line does not increment the line
count. These rules are independent of locale and Unicode libraries.

The command reads stdin in 4 KiB chunks and writes stdout; diagnostics go to
stderr. Exit codes are `0` for success, `64` for invalid arguments and `74` for
input/output failure. It imports no filesystem, network, clock or randomness
functions. The compiled memory starts at 256 KiB and has a 16 MiB maximum.

## Artifacts and identity

- `src/chronolog-filter.c`: portable C source using `read`, `write`, and libc.
- `artifacts/chronolog-filter.wasm`: checked-in compiled command, including libc.
- `manifest.json`: exact module bytes, source, ABI, profile and build provenance.
- `toolchain.json`: WASI SDK 25.0 download URL, size, SHA-256, compiler/linker hashes,
  and compilation flags.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and `licenses/`: the exact
  upstream notices for wasi-libc and the components linked into the module.

The manifest's `module.path` and `source.path` are relative to this package, and
`module.sha256` is the lowercase 64-character hash of the raw, uninstrumented
module. Resource limits and runtime instrumentation policy belong to the job
contract; the `wasi-proc-v3` name alone is not a complete computation identity.
The manifest records the build recipe and toolchain descriptor hashes, so changing
either invalidates the offline artifact check.

## Check and test without a compiler

From the repository root, after `npm ci`:

```sh
node scripts/build-wasm-apps.mjs --check
node --test packages/wasm-apps/tests/*.test.mjs
```

The tests execute the real compiled command through Chronolog's canonical
`wasi-proc-v3` (`executeWasiProcV3`), including bytecode fuel accounting, process exit behavior,
binary data, buffer boundaries, repeated deterministic results and exhaustion.

## Reproduce the build

The reproducible toolchain is pinned to Linux x86_64. Download and verify its
archive, build in a temporary directory, and compare the result byte for byte:

```sh
node scripts/build-wasm-apps.mjs --verify-build --fetch-sdk /tmp/chronolog-wasi-sdk
```

`--fetch-sdk` only downloads the fixed URL in `toolchain.json`, verifies the
archive's size and SHA-256 before extraction, and re-extracts verified bytes on
each invocation. The cache and SDK are outside the repository. You can instead
supply an SDK previously extracted from that verified archive:

```sh
node scripts/build-wasm-apps.mjs --verify-build --sdk /path/to/wasi-sdk-25.0-x86_64-linux
```

The compiler and linker hashes are checked even for an existing SDK. Its sysroot
must also come from the pinned archive; the supplied directory is a trusted build
input. Compilation uses a fixed working directory, no debug information, linker
symbol stripping, disabled SIMD and atomics, fixed memory limits, and
`SOURCE_DATE_EPOCH=0`. There are no build timestamps or host paths in the manifest.

After intentionally changing the C source or build recipe, rebuild the module
and update its manifest together:

```sh
node scripts/build-wasm-apps.mjs --sdk /path/to/wasi-sdk-25.0-x86_64-linux
node scripts/build-wasm-apps.mjs --check
node --test packages/wasm-apps/tests/*.test.mjs
```

## Porting the next command

Use the same pinned toolchain and a separate manifest for each executable and
its native dependencies. Statically linked C libraries are a useful first step:
their machine-code implementations must be rebuilt for this Wasm ABI. Existing
RISC-V/ARM shared objects cannot be loaded by this module.

Keep the application CLI separate from the execution ABI: `main(argc, argv)`,
standard streams and ordinary exit status are application behavior, while
`wasi_snapshot_preview1` defines the imports the runtime must implement. Adding
forking daemons, sockets, PTYs, shared libraries or persistent continuations needs
an explicitly supported execution profile before those programs can use them.

This fixture does not need a persistent machine snapshot. Its immutable inputs
and output receipt can be replayed as one bounded job, alongside an existing
Linux VM. Transparent mixed-architecture Linux processes remain a separate
runtime milestone.
