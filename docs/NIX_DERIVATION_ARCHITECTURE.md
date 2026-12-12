# Content-addressed builds in Chronolog Desktop

Choose a build route based on whose assertion the room can accept. Installing a compiler, publishing a package and granting execution are separate operations.

| Build | What peers accept | What they can check |
| --- | --- | --- |
| C or WAT in the OS | A Chronolog WASI derivation under the replica’s configured trust policy | Exact recipe, source digest, compiler and validator references, raw output digest, usage and intent |
| Native Rust | An authorized administrator’s signed publication for an outstanding request | Request identity, exact submitted source, compiler label, output bytes and package hash |
| Private web bundle | The authorized publisher’s encrypted release | Engine and version, hashes of app files before encryption, and source derivation when supplied |

## Default for an agent-managed private Tendril

Use the normal private log with attested admission. Keep the existing owner and membership policy. Use the Notes or Session starter for an ordinary app. Publish from committed source when available. Trust the authorized publisher’s bundle and accept verified administrator checkpoints on open. Load retained state first and fetch optional tools on demand. A viewer needs no compiler or agent process to reopen.

For shared machines whose writers trust each other, set `derive: 'submitters'` in the browser worker and Node owner. Desktop already does this. A participant signs its own computation. Peers can reuse a signed result and execute missing or disputed work. This accepts the risk of a false uncontested result. Choose `derive: 'execute'` for independent recomputation. Keep custom workers for apps that need sandbox hooks. The generic encrypted shell cannot provide Desktop’s worker extensions.

## Metered builds

Open **Packages → Wasm Build Studio**. WAT needs `/pkg/wasm-tools`. C also needs `/pkg/wcc` and its libc archive installed on the room. A local artifact directory can supply those files to provisioning. The OS shipping inventory currently omits wcc.

The kit hashes a canonical `tendriller/build-recipe/v2` and uses `/shared/builds/<digest>/` for outputs. A single intent runs the compiler and validator, applies the drive changes and records the result. The reducer reconstructs the exact command and checks installed package references, operation, status, source SHA-256, output SHA-256 and metered usage. A rejected consumer rolls back the OS result and the drive update. Callers retry an interrupted submission with the same operation ID.

The room retains 24 recent compiler receipts. Publishing an app checks the original compiler output against its receipt and reconstructs the package digest. Existing installed packages keep their receipt when the recent list rolls over. The portable loader strips custom sections and adapts a one-page C memory definition to the shared ABI. These transformations happen after compilation. The retained raw bytes let another participant repeat them. A separate administrator grant pins the executable used for metered application actions.

## Optional native publishing

An agent operator can set `CHRONOLOG_RUST_SYSROOT` to an absolute path ending in `1.94.1-x86_64-unknown-linux-gnu` with the `wasm32-unknown-unknown` target installed. This provider requires Linux x86-64, bubblewrap and prlimit. Choose **Rust pixels** as a room administrator. The log accepts one immutable source request at a time and records its generation and prior package. A publisher that has opted in invokes the pinned compiler with fixed arguments inside a separate filesystem and network namespace. The request supplies a single `#![no_std]` file. No Cargo scripts or project commands run. Cancel the outstanding request to fence a late result. Another participant can see **Native publisher** on the installed package.

A publisher can misrepresent compilation. A native publisher statement carries no WASI usage and grants no right to publish future builds. The resulting app still needs an execution grant. Port recipes saved by `pkg port` are files for inspection. Saving a recipe does not launch a host command.

## Web releases and performance

Ordinary two-layer private publishing uses the workspace native esbuild when it matches the pinned compiler version. Otherwise the pinned Wasm implementation runs. Paranoid publication selects Wasm. In the encrypted app layer, `tendriller-build.json` records the engine, version, publisher trust model, optional source reference and sorted file digests. The release tree commits to the statement and the files. A viewer can trust the release signer without recompiling. The statement hashes application files before encryption, excluding itself, the public bootstrap and separately attached blobs. A publish from a pushed commit links the release to its source derivation. A direct workspace publish can omit this link. The native bundler reads the workspace, so the link alone cannot establish source equivalence.

The Node agent and portable page builder also support the [Wasmtime jet](../packages/wasi-jet/README.md). Set `CHRONOLOG_WASI_JET` to the absolute path of the trusted local module and `CHRONOLOG_WASI_PROGRAMS` to a comma-separated list of descriptor program DAG hashes without the CAS prefix. This explicit opt-in trusts the engine for the entire process. `CHRONOLOG_JET_AUDIT_RATE` defaults to 0, omitting differential re-execution. Use 1 for qualification or a fraction for sampling. Leave native modules unset on independent verifiers. The WASI host, input validation, metering and application checks still run. Unsupported executions fall back to the portable path. A sampled disagreement quarantines the jet. The shell can call other tools via the existing host, so enabling its jet alone gives no speed guarantee for nested compilers.

## Installing Dependencies (`npm`, `pip`, and `cargo`)

All three package managers work directly in any **Terminal** window or inside **Packages & Build Studio** and commit into the shared CAS VFS so every peer, browser tab, agent, and O(1) process fork inherits them immediately without re-downloading.

### JavaScript / TypeScript (`npm`)
```sh
npm install marked                  # resolves & commits transitive ESM deps
npm install                         # installs all dependencies from /shared/package.json
npm run <script>                    # executes scripts from /shared/package.json
node -e "import { marked } from 'marked'; console.log(marked('# Hi'))"
```
- Writes `/shared/node_modules/<pkg>`, `/shared/package.json`, `/shared/package-lock.json`, and `/shared/.chronolog/js-modules.json`.

### Python (`pip`)
```sh
pip install asciichartpy            # downloads pure-Python wheel, verifies SHA-256
pip install -r /mnt/shared/requirements.txt
py -c "import asciichartpy as a; print(a.plot([1,4,2,7,5,9], {'height': 4}))"
```
- Writes `/shared/.venv/site-packages/` and SHA-256-pinned `/shared/requirements.lock`.

### Rust (`cargo`)
```sh
cargo add itoa fastrand             # resolves crates.io index, verifies SHA-256 .crate tarballs
cargo fetch                         # vendors all [dependencies] from /shared/Cargo.toml
```
- Verifies every `.crate` tarball against its exact crates.io SHA-256 `cksum` (FOD verification).
- Unpacks source into `/shared/vendor/<crate>-<ver>/` with `.cargo-checksum.json`.
- Writes `/shared/Cargo.toml`, `/shared/Cargo.lock`, and `/shared/.cargo/config.toml` (`replace-with = "vendored-sources"`, `target = "wasm32-wasip1"`), making the project immediately buildable offline by Cargo or Nix (`CARGO_NET_OFFLINE=true`).

---

## Choosing a porting tier

| Tier | Use when | Build and execution path |
|---|---|---|
| A — generic WASI | A CLI needs only WASI Preview 1 and ordinary file or stream I/O. | `lib.mkWasiChronologPkg` uses `pkgsCross.wasi32` for C/Make, CMake, Meson or Autotools, locked Cargo for `wasm32-wasip1`, or Zig for `wasm32-wasi`. Examples: `cmark`, `xxd`, `fd`. |
| B — adapted WASI | The program needs a small sysroot or source patch, an explicit Chronolog import, or suspension at a blocking call. | Apply a narrow `buildAttrs` patch (e.g. Brotli's optional Unix ownership copy), allow named extensions only, and use the interactive Asyncify pipeline for continuations. The generic porter does not add Asyncify. |
| C — Linux compatibility | The program requires Linux processes, devices or syscalls that cannot be represented faithfully in WASI. | For transparent fallback, use the matching Linux emulator with a `pkgsCross.riscv64` or `pkgsCross.aarch64-multiplatform` Linux executable and rootfs. This is a separate execution provider, not a way to admit an invalid `.wasm` as a WASI command. |

The starter catalog contains three Nixpkgs C sources (`cmark`, `xxd`, `brotli`) and nine locked Rust adapters (`jq`, `rg`, `fd`, `wasm-tools`, `tendril-build`, `resvg`, `ruff`, `biome`, `typst`). They are independent installables, not additions to the default shipping set.

```sh
nix eval .#legacyPackages.x86_64-linux.wasi --apply builtins.attrNames --json
nix build .#wasi-ports-manifest && cat result
nix build .#wasi.cmark
node scripts/validate-wasi-abi.mjs result/bin/cmark.wasm
node scripts/validate-wasi-abi.mjs --verify "$(readlink -f result)"
```

To add a port, supply a pinned `src` and the executable's path relative to the build directory (an optional `.wasm` suffix is detected). For Cargo provide `cargoLock` and `cargoPackage` and use `pkgs` with the flake's Rust overlay. For Zig, `zigSource` defaults to `src/main.zig`.

```nix
(chronologOS.lib.mkWasiChronologPkg { inherit pkgs; }) {
  pname = "cmark";
  inherit (pkgs.cmark) src version;
  buildSystem = "cmake";
  binary = "src/cmark";
}
```

Each build runs `wasm-opt -Oz --strip-debug` before validation. To package an already built command, run `node scripts/validate-wasi-abi.mjs command.wasm --emit out --name command --version 1.0.0 --recipe <pinned-build-identity>`. The output directory must be new. `--lib-root DIR` (Nix `libRoot`) copies regular files into `lib/` and computes the canonical CAS tree reference in `pkg.json` (`chronolog-pkg/v1`). `--allow chronolog_proc.sha256` (Nix `allow = [ "chronolog_proc.sha256" ];`) grants exactly one import; repeat the flag during verification. The checker inspects the module without running it. It regenerates the package manifest, `drv.json` (`chronolog-drv/v1`) and `SHA256SUMS` from the directory, rejecting extra or changed files. `drvHash` covers the input recipe, not `outputSha256`; two builds can disagree on output for one derivation. Self-consistency is not a signature.

## Per-workspace artifact trust

`@chronolog/wasm-os/trust-policy` exports `TRUST_POLICIES`, `normalizeTrustPolicy` and `evaluateArtifactTrust`. The caller selects a mode string or a policy object per workspace. For example, `{ "mode": "reproducible-quorum", "k": 2 }` is the global cache default. A `signed-channel` policy lists `channels` with `logId`, `topic` (default `packages`) and `publisher` pinned together.

Call `evaluateArtifactTrust({ drvHash, outputSha256, attestations }, context)` with the requested derivation and the digest recomputed from the candidate bytes. A build attestation binds `builderKey`, `drvHash` and `outputSha256`. **Do not construct `context` from a cache response.** Supply the policy, fresh `revokedBuilders` and externally verified `$builders` `verifiedChallenges` from the host. A challenge identifies `drvHash` and optionally `outputSha256`.

- `local-only` requires `origin: 'local'` and `localBuild` with the same two hashes.
- `reproducible-quorum` requires independent authenticated builder keys. A verified fault blocks the entire derivation.
- `signed-channel` requires the current settled `release` (`format: 'chronolog/registry'`, channel fields, hashes and revocation evidence). `verifyPublisher` must check the signed release's membership and binding, not just its key ID.
- `optimistic-audit` requires the host's `sandboxedAbi: 'wasi-proc-v3'` observation and a verified builder. Schedule the returned `auditJob` when `auditRequired` is true. Re-evaluate on every use; matching verified faults quarantine the output immediately.

`verifyBuilder(proof, binding)` and `verifyPublisher(release, binding)` are synchronous host verifiers. They must authenticate the signer (e.g. ML-DSA-65 with a configured key ID), exact hash pair and relevant log membership. Only boolean `true` admits evidence; cache-provided verification flags are not authoritative. These helpers make a decision only; they do not subscribe to logs, install packages or enqueue jobs.
