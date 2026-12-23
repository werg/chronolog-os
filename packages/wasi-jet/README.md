# @chronolog/wasi-jet

This optional Node addon replaces the WebAssembly instance used by the Chronolog
WASI host. V8 runs the OS's commands as fast, so nothing uses the addon unless
asked to ([figures](../../docs/JETS.md#the-wasi-jet-is-off-unless-asked-for)); it
serves to check one engine against another (`npm run difftest:jet`). There are no imports from the browser, worker or replay entrypoints.
The default portable engine remains available without a native build.

Build on Linux or macOS with `npm run build --prefix packages/wasi-jet` and the
repository Rust toolchain. Test on the local host with
`node --test tests/wasi-jet.test.mjs`. Point `CHRONOLOG_JET_MODULES` at the
absolute path to this directory's index.mjs and set `CHRONOLOG_WASI_PROGRAMS`
to comma-separated hex hashes of descriptor.program references without the
cas:sha256- prefix. Use `enableAutoJets({ auditSampleRate: 1 })` on a host with
the runWithEngine version of wasi-proc-v3. Inspect registry.diagnostics() for
audits, quarantines and divergences. Trust only locally installed jet modules.

For the Tendriller Node agent, set `CHRONOLOG_WASI_JET` to the absolute path
of this package’s `index.mjs`. Use the same `CHRONOLOG_WASI_PROGRAMS` list.
Each entry identifies the **blob DAG root** stored in `descriptor.program`.
Hashing a multi-chunk Wasm file directly gives a different value. Read the
reference from the installed program and strip the `cas:sha256-` prefix.
After this explicit opt-in, the Tendriller agent and portable page builder
default to `CHRONOLOG_JET_AUDIT_RATE=0`. They trust the local engine and skip
the portable comparison. Metering and host checks still run. Set the rate
to 1 to compare every call when qualifying an engine, or 0.01 to sample 1%.
The setting applies across the process. Leave the jet unconfigured on an
independent verifier.

Each call instantiates fresh guest memory. A process-local FIFO retains up to
16 compiled modules by the SHA-256 of their instrumented bytes. The adapter
uses Chronolog's fuel and depth globals and the existing synchronous WASI,
chronolog_proc and wasi_ext imports (the shell's posix_spawn, waitpid and pipe),
including the original JS errors used for CAS faults. A module importing any
other module falls back to the portable engine.
It handles Preview 1 integer imports. Unsupported shapes fall back to the
portable engine. Asyncify continuations stay on the canonical path.

For reuse across Node restarts, point `CHRONOLOG_WASI_CACHE_DIR` at an
existing absolute directory controlled by the service account. Set it before
the first execution. The engine checks for an actual directory with no group
or other access on Unix. An unset variable leaves persistent caching off.

```sh
install -d -m 700 "$HOME/.cache/chronolog-wasmtime"
export CHRONOLOG_WASI_CACHE_DIR="$HOME/.cache/chronolog-wasmtime"
```

Wasmtime manages compiled code compatibility for this directory. Keep it
private to the trusted host. Never populate it from user-supplied files,
mirrors or guest storage. A cross-process integration test starts two Node
processes against a fresh cache and checks a cold miss followed by a hit,
both audited against canonical execution.

This package has no published prebuilt binaries: the addon exists only where
someone built it. Measure a workload before turning it on.

## Measure end-to-end execution

Run `node scripts/benchmark-wasi-jet.mjs --iterations 7 --output report.json`
after building the addon. Use `--portable-only` to collect a reference on
a device without native code. Each engine runs in a fresh Node process
with persistent caching disabled. The first sample includes instrumentation
and compilation. Warm samples reuse the process and measure a complete
execution, including host calls. Package preparation and result comparisons
are outside the timer.

The shell workload writes and reads a file. The jq workload filters and sums
2,048 records. Tree-sitter checks 1,024 TypeScript functions. The comparison checks complete outputs, reads, mutations
and metering. It fails on portable fallback or missing in-memory cache hits.
The timing covers more than instantiation, so it cannot establish a
sub-millisecond instantiation target on its own.

To measure restarts, run
`node scripts/benchmark-wasi-jet.mjs --persistent-cache --output restarts.json`.
Each native workload starts with a new private cache and repeats in a second
Node process. The benchmark ignores any existing operator cache and removes
its temporary directory on completion. It verifies an initial miss, at least
one hit after restart and complete agreement with the portable result.
Compare `native.coldMs` with `restarted.coldMs` for the first execution in
each process. The `medianMs` fields describe subsequent in-process runs.
