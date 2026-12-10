# @chronolog/wasi-jet

This optional Node addon replaces the WebAssembly instance used by the Chronolog
WASI host. There are no imports from the browser, worker or replay entrypoints.
The default portable engine remains available without a native build.

Build on Linux or macOS with `npm run build --prefix packages/wasi-jet` and the
repository Rust toolchain. Test on the local host with
`node --test tests/wasi-jet.test.mjs`. Point `CHRONOLOG_JET_MODULES` at the
absolute path to this directory's index.mjs and set `CHRONOLOG_WASI_PROGRAMS`
to comma-separated hex hashes of descriptor.program references without the
cas:sha256- prefix. Use `enableAutoJets({ auditSampleRate: 1 })` on a host with
the runWithEngine version of wasi-proc-v3. Inspect registry.diagnostics() for
audits, quarantines and divergences. Trust only locally installed jet modules.

Each call instantiates fresh guest memory. A process-local FIFO retains up to
16 compiled modules by the SHA-256 of their instrumented bytes. The adapter
uses Chronolog's fuel and depth globals and the existing synchronous WASI and
chronolog_proc imports, including the original JS errors used for CAS faults.
It handles Preview 1 integer imports. Unsupported shapes fall back to the
portable engine. Asyncify continuations stay on the canonical path.

The current bridge copies guest memory on host calls. Expect overhead for
large memories and I/O-heavy programs. This package has no persistent native
code cache or published prebuilt binaries yet. Benchmark each workload before
reducing audit sampling.
