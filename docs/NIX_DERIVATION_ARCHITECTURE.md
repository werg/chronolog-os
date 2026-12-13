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

## Packages from nixpkgs

Chronolog OS converts nixpkgs packages automatically. `packages/nix-autoport` cross-builds an unmodified nixpkgs attribute for `wasm32-wasip1` (a `wasi-proc-v3` command, target `wasi`), for `wasm32-wasip1` linked against the POSIX layer in `packages/wasi-posix` (target `wasi-posix`), or as a static `riscv64-linux-musl` executable for a reducer machine (target `rv64`). There is no hand-written recipe per package. Conversion needs Nix, so it runs on a developer machine or in CI. A page cannot run Nix; it installs the signed results from a registry log.

```sh
node scripts/nix-autoport.mjs check jq gawk cowsay      # eval only: verdict and reasons (JSON)
node scripts/nix-autoport.mjs convert figlet            # build, validate, smoke-run, package
chronolog pkg convert figlet --channel core --session host.mjs   # ... and publish
nix build .#autoport.wasi.hello .#autoport.rv64.hello   # the raw flake outputs
node scripts/nix-autoport.mjs coverage                  # the corpus table in docs/data/
node scripts/nix-autoport.mjs preinstall                # refresh the OS image's preinstalled set
```

### check

`check` evaluates `autoport.info.{wasi,rv64}.<attr>` and scans the fetched source. It needs no build. The verdict is one of:

| Verdict | Meaning |
| --- | --- |
| `wasi-A` | Expected to build against WASI Preview 1 with the compat layer alone. |
| `wasi-B` | Expected to build with a named extension: `exceptions` (setjmp/longjmp over exnref, the OS `wasm-eh-v1` profile). |
| `wasi-posix` | Blocked on plain WASI only by processes, pipes or terminals, which libchronolog-posix provides. |
| `rv64-static` | Not a WASI candidate; a static RISC-V build for a reducer machine. |
| `no` | Neither evaluates (broken, Haskell, excluded platform for rv64). |

Each target lists `blockers`, `needs` and `notes`. Reasons come from three places: `meta` (broken, platforms), the guest dependency closure (ncurses or readline mean terminals; libuv, openssl network stacks; Go and GHC have no wasip1 backend in nixpkgs), and call sites in the package's own C sources (`fork`, `popen`, `system`, `pipe`, `dup2`, `kill`, `waitpid`, `tcgetattr`, `sigaction`, sockets, `pthread_create`, `setjmp`). Test directories and gnulib replacement modules are not counted. `meta.platforms` is reported but not obeyed: most C packages list Unix or Linux platforms, which says nothing about whether they build for WASI.

### convert and validate

The overlay (`packages/nix-autoport/default.nix`) replaces the cross stdenv once for every package:

- Compat headers and a weak-symbol library (`compat/`, documented per symbol in `compat-stubs.json`): ownership calls succeed without effect, `getrlimit` reports unlimited, `tzset` is UTC, `sigaction` maps to `signal`, `setmntent` finds no mounts. A stub either does what a single-user Preview 1 system would do or fails with `ENOSYS`. No stub pretends a process or terminal exists.
- wasi-libc's emulated signal, process-clock, getpid and mman libraries, and an 8 MiB stack (wasm-ld's 64 KiB default silently overflows into data in programs written for Linux).
- setjmp/longjmp compiled to exnref (`-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false`, `-lsetjmp`). A module that uses it has a tag section and needs an OS created with `exceptions: 'wasm-eh-v1'`; its manifest records that.
- gnulib configure cache answers (`gt_cv_locale_fake`, `fu_cv_sys_mounted_getmntent1`), exported from the compiler's setup hook so structured-attrs derivations see them, and `--disable-nls`, no threads, no tests.
- Build-time interpreters (bash, perl, python3, coreutils, gnused, gawk, tzdata) come from the build platform. Only scripts would have needed them at run time, and scripts are dropped.
- The `wasi-posix` target adds `packages/wasi-posix`'s headers ahead of wasi-libc's and links libchronolog-posix first (processes, pipes, signals, termios over the runtime's `wasi_ext` imports; see its `CONTRACT.md`). It drops the emulated getpid, which the library defines, and Wasm exception handling, which proc-tree processes reject, so setjmp blocks that target. Validation grants the library's `wasi_ext` imports and reports any the runtime refuses.

After the build, `postprocess.mjs` (inside Nix) keeps only executables of the target format in `bin/`, drops scripts with their interpreter, runs `wasm-opt -Oz` with exactly the features the runtime admits (adding exception handling only for modules with a tag section) or strips the ELF, copies `share/` data (no man, info, doc or locale), and rewrites the package's own store paths to `/pkg/<name>/lib/share/...` (`/mnt/pkg/...` for rv64) at equal length. Paths it cannot carry are listed as unresolved. It writes `autoport.json` with every binary's digest, exception profile and the compat symbols it links.

`validateOutput` then checks, outside Nix: every `bin/` file is of the target format and recorded with a matching digest, the size caps hold (16 MiB per binary, 48 MiB per package), the module passes `validateWasiAbi` and the kernel's own `instrumentWasmModule` admission with its recorded exception profile (no SIMD, threads, shared memory or legacy try/catch), and an rv64 ELF is `EM_RISCV` with no interpreter and no `DT_NEEDED`. A smoke run follows: `--version`, then `--help`, under the OS runtime (WASI) or as an ephemeral command in a reducer machine (rv64). A pass means the program started and exited without a trap, not that every feature works; `ENOSYS` text in the output is recorded.

### package, publish, install

`packageOutput` stores each command as a `chronolog-pkg/v1` (WASI; aliases share one module blob and one `libRoot` tree) or a `chronolog-tree/v1` with `bin/<command>` and `lib/...` (rv64). The package manifest (`chronolog-autoport-package/v1`) names the recipe (nixpkgs revision from `flake.lock`, attribute, target, overlay SHA-256, `drvPath`) and the output (store path, `narHash`). `publishConverted` refuses an output that failed validation or its smoke run, and publishes one `chronolog/registry` release per command with `runtime` `wasi-proc-v3` or `linux-rv64-static` and `drvRef` set to the manifest. Anyone holding the log can rebuild the recipe and compare `narHash`; `nix build --rebuild` reproduced hello and cmark bit for bit, both the cross-compiled package and the converted output.

`installFromRegistry` routes by runtime. A `wasi-proc-v3` release becomes `/pkg/<name>` on `os/<name>`, which only an OS administrator may change directly (`os:admin_only`). A member gets the argv from `rootInstallRequest`, asks the room with `sudo chronolog pkg install <name> <ref> <description>`, and runs it once as root after the vote passes. A `linux-rv64-static` release is written to the drive at `/pkg/<name>/` (the binary mode 0755, one drive fact per 30 KB part) and runs on any machine as `/mnt/pkg/<name>/bin/<name>` through `runMachineCommand`, which checks the file's format first.

### The preinstalled image

`packages/nix-autoport/preinstall.json` lists curated attributes. `preinstall` converts them, keeps those that validate and pass the smoke run within a 16 MiB image cap, and writes the outputs to `packages/nix-autoport/artifacts/<attr>/` with an index, `preinstalled.json`. `createOs` pins every indexed command as `/pkg/<command>` in the OS descriptor unless the caller passes `packages` (`{}` is a bare image). Commands that need `wasm-eh-v1` are included only in an OS created with that profile. The shell's built-in coreutils keep their short names (`which`, `gzip`, `jq`, ...); the converted programs are always reachable as `/pkg/<name>`. A page serves the same files and calls `imagePackages(cas, { index, readFile })` from `@chronolog/wasm-os/preinstalled`, then passes the map to `createOsFromBytes`.

{{PREINSTALLED_TABLE}}

### Measured coverage

{{COVERAGE}}

### Why so few WASI ports came from nixpkgs before

The repository history gives no reason. The earlier recipes (`lib/mkWasiChronologPkg.nix`, `packages/wasi-ports`) borrowed nixpkgs sources but not nixpkgs builds: each port re-described its build system by hand, so each new package cost a recipe, and only three C programs (cmark, xxd, brotli) were written. Building nixpkgs attributes unmodified with `pkgsCross.wasi32` fails for other reasons, and fixing those once in the overlay is what this converter does:

- **Platform metadata.** Most packages declare `platforms = unix` or `linux`, so nixpkgs refuses to evaluate them for wasi32. The overlay evaluates them anyway and lets the build decide.
- **Dependency closures.** A package that builds alone fails because a dependency does: ncurses has no termios to configure against, jq pulled in tzdata, coreutils and bash through its test and patch phases, and every autotools package pulls perl. The overlay takes interpreters from the build platform and drops scripts.
- **POSIX gaps.** Preview 1 has no processes, pipes, terminals, signals or user database. Most remaining failures are gnulib refusing to build without `pipe` or `dup2`, or programs calling `fork`, `system` and `tcgetattr`. Those wait for the POSIX layer (`packages/wasi-posix`), which emulates processes and terminals on the OS, rather than for stubs that pretend.

### Hand-written ports that remain

cmark, xxd and brotli are now nixpkgs conversions in the preinstalled image; their recipes are gone. The ports left in `packages/wasi-ports` are Chronolog's own Rust programs and adapters (`jq` is jaq with Chronolog bindings, `rg`/`fd` are a shared search crate, `wasm-tools`, `tendril-build`, `resvg`, `ruff`, `biome`, `typst`), compiled from this repository's Cargo workspaces. nixpkgs cannot produce them: they are not nixpkgs packages, and nixpkgs' Rust and Go builds do not cross-compile those crates to wasip1 unmodified. `lib.mkWasiChronologPkg` stays as the way to build them.

## Per-workspace artifact trust

`@chronolog/wasm-os/trust-policy` exports `TRUST_POLICIES`, `normalizeTrustPolicy` and `evaluateArtifactTrust`. The caller selects a mode string or a policy object per workspace. For example, `{ "mode": "reproducible-quorum", "k": 2 }` is the global cache default. A `signed-channel` policy lists `channels` with `logId`, `topic` (default `packages`) and `publisher` pinned together.

Call `evaluateArtifactTrust({ drvHash, outputSha256, attestations }, context)` with the requested derivation and the digest recomputed from the candidate bytes. A build attestation binds `builderKey`, `drvHash` and `outputSha256`. **Do not construct `context` from a cache response.** Supply the policy, fresh `revokedBuilders` and externally verified `$builders` `verifiedChallenges` from the host. A challenge identifies `drvHash` and optionally `outputSha256`.

- `local-only` requires `origin: 'local'` and `localBuild` with the same two hashes.
- `reproducible-quorum` requires independent authenticated builder keys. A verified fault blocks the entire derivation.
- `signed-channel` requires the current settled `release` (`format: 'chronolog/registry'`, channel fields, hashes and revocation evidence). `verifyPublisher` must check the signed release's membership and binding, not just its key ID.
- `optimistic-audit` requires the host's `sandboxedAbi: 'wasi-proc-v3'` observation and a verified builder. Schedule the returned `auditJob` when `auditRequired` is true. Re-evaluate on every use; matching verified faults quarantine the output immediately.

`verifyBuilder(proof, binding)` and `verifyPublisher(release, binding)` are synchronous host verifiers. They must authenticate the signer (e.g. ML-DSA-65 with a configured key ID), exact hash pair and relevant log membership. Only boolean `true` admits evidence; cache-provided verification flags are not authoritative. These helpers make a decision only; they do not subscribe to logs, install packages or enqueue jobs.
