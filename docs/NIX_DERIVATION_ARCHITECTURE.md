# Content-addressed builds in Chronolog Desktop

Choose a build route based on whose assertion the room can accept. Installing a compiler, publishing a package and granting execution are separate operations.

| Build | What peers accept | What they can check |
| --- | --- | --- |
| C or WAT in the OS | A Chronolog WASI derivation the room's reducer checked | Exact recipe, source digest, compiler and validator references, raw output digest, usage and intent |
| nixpkgs conversion | A signed registry release, and the word of builders the reader trusts who rebuilt it | nixpkgs revision, attribute, overlay hash, `narHash` and package digest |
| Private web bundle | The authorized publisher’s encrypted release | Engine and version, hashes of app files before encryption, and source derivation when supplied |

## Default for an agent-managed private Tendril

Use the normal private log with attested admission. Keep the existing owner and membership policy. Use the Notes or Session starter for an ordinary app. Publish from committed source when available. Trust the authorized publisher’s bundle and accept verified administrator checkpoints on open. Load retained state first and fetch optional tools on demand. A viewer needs no compiler or agent process to reopen.

For shared machines whose writers trust each other, set `derive: 'submitters'` in the browser worker and Node owner. Desktop already does this. A participant signs its own computation. Peers can reuse a signed result and execute missing or disputed work. This accepts the risk of a false uncontested result. Choose `derive: 'execute'` for independent recomputation. Keep custom workers for apps that need sandbox hooks. The generic encrypted shell cannot provide Desktop’s worker extensions.

## Metered builds

Build from code with `compileAppInSandbox` in `@tendriller/kit/helpers/wasm-builder`, then install the result with `publishCompiledRoomApp`. The Desktop has no build window. WAT needs `/pkg/wasm-tools`. C also needs `/pkg/wcc` and its libc archive installed on the room, both of which ship in `@chronolog/wasm-os-tools` (`wcc.wasm` and `wcc.lib.zip`, or from a local artifact directory during provisioning).

The kit hashes a canonical `tendriller/build-recipe/v2` and uses `/shared/builds/<digest>/` for outputs. A single intent runs the compiler and validator, applies the drive changes and records the result. The reducer reconstructs the exact command and checks installed package references, operation, status, source SHA-256, output SHA-256 and metered usage. A rejected consumer rolls back the OS result and the drive update. Callers retry an interrupted submission with the same operation ID.

The room retains 24 recent compiler receipts. Publishing an app checks the original compiler output against its receipt and reconstructs the package digest. Existing installed packages keep their receipt when the recent list rolls over. The portable loader strips custom sections and adapts a one-page C memory definition to the shared ABI. These transformations happen after compilation. The retained raw bytes let another participant repeat them. A separate administrator grant pins the executable used for metered application actions.

## Web releases and performance

Ordinary two-layer private publishing uses the workspace native esbuild when it matches the pinned compiler version. Otherwise the pinned Wasm implementation runs. Paranoid publication selects Wasm. In the encrypted app layer, `tendriller-build.json` records the engine, version, publisher trust model, optional source reference and sorted file digests. The release tree commits to the statement and the files. A viewer can trust the release signer without recompiling. The statement hashes application files before encryption, excluding itself, the public bootstrap and separately attached blobs. A publish from a pushed commit links the release to its source derivation. A direct workspace publish can omit this link. The native bundler reads the workspace, so the link alone cannot establish source equivalence.

## Installing Dependencies (`npm`, `pip`, and `cargo`)

All three package managers work directly in any **Terminal** window and commit into the shared CAS VFS so every peer, browser tab, agent, and O(1) process fork inherits them immediately without re-downloading.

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

## Nix in the sandbox

`pkg add nix` in the terminal, or `chronolog env add nix`, gives an OS a `nix` command. It evaluates expressions, flakes on the drive and nixpkgs, as a metered run like any other, and gives the same derivations as Nix. It downloads and builds nothing itself; [`pkg build`](#building-a-package) does. The packages [converted in advance](#the-catalogue) it runs and installs.

```sh
nix eval --expr '1 + 2'
nix eval nixpkgs#hello.drvPath
nix-instantiate '<nixpkgs>' -A hello
nix eval ./project#packages.x86_64-linux.default.drvPath   # a flake on the drive
nix derivation show nixpkgs#hello
nix build nixpkgs#hello --plan hello.plan                  # for a builder, see below
nix run nixpkgs#figlet -- hi                               # a converted package
nix shell nixpkgs#gnused nixpkgs#jq -c sed s/a/b/ file
nix profile install nixpkgs#par                            # the same as pkg add par
```

**Converted packages.** `nix run`, `nix shell` and `nix profile install` take a package of the catalogue. It is the one asked for if its derivation is: the same attribute of the same nixpkgs, or an expression or flake whose `drvPath` is the entry's. Another version or build is refused, and the error names both. An installed package runs at once. For any other, the command does what `pkg add` does, says so and exits with 1, since installing changes the OS for everyone and may take a vote; run it again once the package is there. `nix shell` without `-c` starts no shell: it says which commands are there.

**Installing it** adds four packages: `nix`, `nix-instantiate`, `nix-build` and the source tree `nixpkgs`, together about 55 MB, which the page's log holds as one fact with four refs. They have a release of their own, beside the catalogue's archive, with the program's licence and source. `node scripts/build-nix-eval.ts` builds the program and packs the nixpkgs revision `flake.lock` pins; `node scripts/build-nix-catalogue.ts --nix` puts them in the catalogue. They are not in the OS image or on npm.

**The evaluator** is [brix](https://github.com/j-baker/brix), a Rust implementation of the Nix language and of store paths. It is under LGPL-2.1-or-later, so it is a program of its own, never linked into this repository's MIT code: [licence](../packages/nix-eval/README.md#licence). It recurses deeper than the runtime's limit on calls allows, so on WebAssembly it moves its frames to its own memory when it gets near (`packages/nix-eval/fibers`). That is ordinary metered code of the program; the runtime's limit stays.

**nixpkgs** is mounted at `/pkg/nixpkgs` as an index and some hundred data files instead of 55,000 files. A run starts again whenever it reads a package file its device has not loaded ([loading packages](https://github.com/werg/chronolog/blob/main/docs/WASI_PROCESSES.md#loading-packages-and-drive-files)). So the files that evaluating the usual packages reads are in the package's `lib`, which loads once, as a whole (11 MB as stored). The others are in parts of 512 KiB, and each part is also in a file of 2 parts, one of 4, and so on, made of the same stored chunks. The first read outside `lib` loads one part, the next ones 2, 4, 8, … so the number of restarts grows with the logarithm of what an evaluation needs. `packSourceTree` packs any other source tree the same way: mounted at `/pkg/NAME` it is the flake `NAME`, and a flake input whose `narHash` matches is taken from it.

**Answers are kept** in `/mnt/.chronolog/nix/eval`, for everyone on the drive. An entry is named by the evaluator, the source trees, the system and the arguments, and lists what the evaluation asked the drive, with a digest of each answer. It is used only while all of those digests still match. It is as trustworthy as any other file there: someone who can write the drive can write an entry. `--no-eval-cache` evaluates again.

**Limits.** The program has 1 GiB of memory and the fuel of its run: by default 1,000 billion for a member and 100 billion for a visitor, enough for firefox. Measured in Node on a new device, which also fetches the program and the parts of nixpkgs it reads. The machine was busy (load 35 on 16 cores), so the times are high:

| | Fuel | Memory | Fetched | Time |
| --- | --- | --- | --- | --- |
| `nixpkgs#hello` | 4.8 billion | 115 MiB | 14 MiB | 7 s |
| the same, kept | | | 0.02 MiB | 0.1 s |
| `nixpkgs#octave` (not among the usual packages) | 35.8 billion | 507 MiB | 24 MiB | 54 s |
| `nixpkgs#kicad` (the same) | 42.8 billion | 506 MiB | 36 MiB | 94 s |

`nixpkgs#git` takes 10.7 billion fuel and 173 MiB, `nixpkgs#firefox` 60.3 billion and 574 MiB, and this repository's `autoport.wasi-posix.hello` 38.4 billion and 438 MiB.

In Chromium on the same machine, with idle prefetch off, `nixpkgs#hello` took 18 s on a new page and fetched 14 MiB; the tab went from 205 to at most 549 MiB. The next visitor got the kept answer in 8 s, most of it for fetching and compiling the program (3 MiB), and in 1 s with the program loaded.

It does not import from a derivation (that would need a build in the middle of evaluation), fetch anything during evaluation, or lock a flake. A flake whose nixpkgs is not locked gets this OS's, with a warning; one locked to a revision that is not mounted is refused.

### The plan

`nix build … --plan FILE` (or `-`) writes what a builder needs to realise the derivations, as one JSON file, `chronolog-nix-plan/v1`:

| Field | |
| --- | --- |
| `roots` | The derivations asked for, as store paths. |
| `derivations` | Store path to the text of the `.drv` file, exactly as Nix writes it. Each comes after all it needs, so building in this order works. |
| `sources` | Every store path the derivations use that no derivation makes. `{ text }` is a file with that text. `{ from, method, hash }` is a copy of a file or directory: `from` is `{ package, path }` below the mounted tree `/pkg/<package>`, or `{ path }` on the drive. With `filtered: true` an expression chose some of its files (`builtins.path`, `cleanSource`); the plan does not list them, and `hash` tells a wrong copy. |
| `packages` | The mounted source trees: `storePath`, `narHash` and `rev`. |

A derivation with a fixed output (`outputHash`) is a download; the builder may fetch it any way it likes and check the hash. The derivations are those of the chosen system, `x86_64-linux` unless `--system` says otherwise, so their builders are Linux programs. A builder in the sandbox can only run those it has converted ones for.

### Building a package

`pkg build` turns a recipe into installed commands with the programs of the OS alone. It needs the package `nix`.

```sh
pkg build ed                                     # an attribute of nixpkgs
pkg build --check expat                          # with the package's own tests, which may take many times as long
pkg build --from-source ed                       # nothing that is built already comes from nixpkgs' cache
pkg build ./my-program                           # a directory with a default.nix, or one that configure and make build
pkg build https://example.org/a-1.0.tar.gz       # such a source as a tarball; #sha256=<hex> says which bytes are meant
```

The terminal files a request in `/mnt/.chronolog/builds`. The page it was typed in builds the package, if it runs [`servePackageBuilds`](../packages/wasm-os/src/pkg-build.ts) as it runs the gateway of `chronolog fetch`, writes `result.json` and `log.txt` beside the request, and files the `sudo` request that installs the commands. From code, `buildPackage(app, source, { approve })` builds and installs, and `createPackageBuilder` keeps what builds have in common between them.

- **Where it runs.** In a private fork of the OS on the device that asked. Nobody else runs the build; the log gets the finished package. The build runs in a worker, so the page stays usable, and closing the page stops it. A phone refuses at once, since a build may take 2 GB of memory; any other device tries.
- **What runs.** The derivations of [the plan](#the-plan) as Nix writes them, nixpkgs' `stdenv` included, by the guest program `pkg-build` (`packages/wasm-os/crates/chronolog-pkg-build`). Each has its environment, structured attributes and checks (`doCheck`, `doInstallCheck`), and the paths of its outputs where it has their placeholders.
- **What it may use.** 10^12 instructions in all (`maxFuel`). `pkg-build` runs the build in a process of its own with a little less than that, so a build that uses it up still ends with `log.txt` holding what it printed until then, and the message says how much it was allowed.
- **Downloads.** The person is asked about each origin, as for `chronolog fetch`. A fixed output comes from `cache.nixos.org` by its store path when that has it, else from the addresses its derivation tries. Either way it must have the hash the recipe names, so nobody need trust the origin. A download is at most 256 MiB.
- **What is built already.** Most of what a recipe builds *with* is scripts and data, the same for every computer: `stdenv`, setup hooks, autoconf, automake, libtool. `pkg build` takes it from `cache.nixos.org` instead of building it. The cache's record of a store path (`.narinfo`) names all it refers to, and a program for Linux refers to its C library, so a record of about 1 KB tells what can serve here. The page checks the record's signature with the key Nix itself comes with, and `pkg-build` checks the archive against the hash the record has. A record without a good signature counts as none; an archive with other bytes ends the build. What proves to hold ELF files after all is built here, with one exception: of gettext the scripts are used and the programs left out, so a recipe finds no `msgfmt`. The package you ask for and the libraries it needs are always compiled here. `pkg build --from-source <package>` takes nothing that is built from the cache.
- **What is installed.** The WebAssembly programs in `bin` and the data in `share`, without documentation, and [what other programs are built with](#libraries). Each program is first started with `--version`, and one that does not run ends the build. Scripts are left out; `result.json` names them.
- **A build is also a claim.** `chronolog-build/nix/v1` names it by its derivation, the OS image and the installed packages that took the place of a tool. The device claims its result when it attests, and a result that trusted signers claimed alike is taken without building.

Three things differ from a build by Nix on Linux:

- The tools a build starts with (bash, coreutils, the compiler, make and so on) are not built. Their store paths are directories of links to the OS's own commands, so a package comes out as WebAssembly, and its bytes are not those Nix would make. glibc's locale archive, which tests ask for, is an empty directory: the C library here reads none.
- `NIX_BUILD_CORES` is 1.
- `noAuditTmpdir` is set. That check looks in ELF files for the build directory by way of named pipes, and the sandbox has neither.

Perl, pkg-config, CMake and Ninja are packages of the OS: `perl` and `pkgconf` are in the image, `cmake` and `ninja` in the catalogue (`pkg add cmake`). Where the OS has the command, it is the tool of a recipe, with the setup hook nixpkgs' package has (`PERL5LIB`, `PKG_CONFIG_PATH`, the phases of CMake and Ninja). A build that uses one is named by the installed package too. Meson is a program in Python: a recipe that uses it runs it from the source that nixpkgs' own recipe for Meson names, and nothing is to be installed.

A recipe that needs a tool the OS lacks is refused before anything runs, with the name of the tool and what needs it. Rust and Go are such tools, and so are Perl, pkg-config, CMake and Ninja in an OS without their packages.

#### Libraries

`pkg build zlib` installs the package `zlib-dev`: the files of the recipe's outputs in `include` and `lib` (without libtool's `.la`), and in `share/pkgconfig`, `share/cmake` and `share/aclocal`. A recipe with programs and a library, such as `bzip2`, gives both.

Programs see the files of all these packages in `/usr/include`, `/usr/lib` and `/usr/share`, as they see all commands in `/bin`. So after `pkg build zlib`:

```sh
cc main.c -lz -o main                             # cc looks in /usr after its own directories and the -I and -L ones
cc $(pkg-config --cflags --libs zlib) main.c      # pkg-config reads /usr/lib/pkgconfig and /usr/share/pkgconfig
cmake .                                           # find_package and find_library look in /usr too
```

In texts (`.pc`, CMake's files, headers) each path of the store is replaced by `/usr`. The libraries that nixpkgs propagates with one come with it, from the same build: `pkg build libpng` installs `libpng-dev` and `zlib-dev`.

A build of a recipe uses what the recipe names: where `NIX_BUILD_TOP` is set, `cc` and CMake do not look in `/usr`, and the recipe's `pkg-config` looks only at its dependencies. As a script could still look there by itself, the installed libraries are part of the build's name.

[`node scripts/self-build.ts <attr>...`](../scripts/self-build.ts) says which packages of nixpkgs a checkout builds, what each build costs and, with `--twice`, whether two OSes make the same package.

## Packages from nixpkgs

Chronolog OS converts nixpkgs packages automatically. `packages/nix-autoport` cross-builds an unmodified nixpkgs attribute for `wasm32-wasip1` (a `wasi-proc-v3` command, target `wasi`) or for `wasm32-wasip1` linked against the POSIX layer in `packages/wasi-posix` (target `wasi-posix`). There is no hand-written recipe per package. Conversion runs builders, so it needs Nix on a developer machine or in CI. A page [builds some packages itself](#building-a-package) and installs those converted in advance, from the [catalogue](#the-catalogue) or a registry log.

To use a package, see [Set up the environment](AGENTIC_SANDBOX_GUIDE.md#set-up-the-environment). The commands below are for converting.

```sh
chronolog pkg convert figlet                            # build, validate, smoke-run; needs Nix, but no checkout
chronolog pkg convert figlet --channel core --session host.mjs   # ... and publish
node scripts/nix-autoport.ts check jq gawk cowsay      # eval only: verdict and reasons (JSON)
node scripts/build-nix-catalogue.ts figlet             # convert and add to the catalogue
nix build .#autoport.wasi.hello                        # the raw flake outputs
node scripts/nix-autoport.ts coverage                  # the corpus table in docs/data/
node scripts/nix-autoport.ts preinstall                # refresh the OS image's preinstalled set
```

### check

`check` evaluates `autoport.info.wasi.<attr>` and scans the fetched source. It needs no build. The verdict is one of:

| Verdict | Meaning |
| --- | --- |
| `wasi-A` | Expected to build against WASI Preview 1 with the compat layer alone. |
| `wasi-posix` | Blocked on plain WASI only by processes, pipes or terminals, which libchronolog-posix provides. |
| `no` | Neither (broken, Haskell, a script, or something WASI has no answer for). |

Each target lists `blockers`, `needs` and `notes`. Reasons come from three places: `meta` (broken, platforms), the guest dependency closure (ncurses or readline mean terminals; libuv, openssl network stacks; Go and GHC have no wasip1 backend in nixpkgs), and call sites in the package's own C sources (`fork`, `popen`, `system`, `pipe`, `dup2`, `kill`, `waitpid`, `tcgetattr`, `sigaction`, sockets, `pthread_create`, `setjmp`). Test directories and gnulib replacement modules are not counted. `meta.platforms` is reported but not obeyed: most C packages list Unix or Linux platforms, which says nothing about whether they build for WASI.

### convert and validate

The conversion itself is in `packages/wasm-os/src/nix`, which the published package contains. In a checkout it builds the checkout's flake. Without one it builds `github:werg/chronolog-os/<revision>#autoport.<target>.<attribute>`, at the revision the catalogue names. With no `--target` it tries `wasi`, then `wasi-posix`.

The overlay (`packages/nix-autoport/default.nix`) replaces the cross stdenv once for every package:

- Compat headers and a weak-symbol library (`compat/`, documented per symbol in `compat-stubs.json`): ownership calls succeed without effect, `getrlimit` reports unlimited, `tzset` is UTC, `sigaction` maps to `signal`, `setmntent` finds no mounts. A stub either does what a single-user Preview 1 system would do or fails with `ENOSYS`. No stub pretends a process or terminal exists.
- The library also does, before `main`, what the kernel does for a native program: it starts in the caller's directory (`$PWD`; a plain Preview 1 program would resolve every relative path from `/`). Through the linker's `--wrap`, an exit status keeps its low 8 bits, `open(path, 0)` reads (wasi-libc's `O_RDONLY` is not 0), and `chmod` succeeds for the mode a file already has.
- wasi-libc's emulated signal, process-clock, getpid and mman libraries, and an 8 MiB stack (wasm-ld's 64 KiB default silently overflows into data in programs written for Linux).
- setjmp/longjmp compiled to exnref (`-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false`, `-lsetjmp`). The runtime lowers the exception handling of such a module before it runs.
- gnulib configure cache answers (`gt_cv_locale_fake`, `fu_cv_sys_mounted_getmntent1`), exported from the compiler's setup hook so structured-attrs derivations see them, and `--disable-nls`, no threads, no tests.
- Build-time interpreters (bash, perl, python3, coreutils, gnused, gawk, tzdata) come from the build platform. Only scripts would have needed them at run time, and scripts are dropped.
- The `wasi-posix` target puts `packages/wasi-posix`'s headers ahead of wasi-libc's and links libchronolog-posix first (processes, pipes, signals, termios over the runtime's `wasi_ext` imports; see its `CONTRACT.md`). It drops the emulated getpid and signal declarations, which the library replaces, uses a copy of compat without `wrap/signal.h` and without compat's no-op signal-mask stubs, and keeps setjmp over exnref. Validation grants the library's `wasi_ext` imports and reports any the runtime refuses.
- `posix-overrides.nix` holds that target's remaining build choices. ncurses compiles in its terminfo entries, because the runtime has no `/usr/share`; that applies to every package linking it. The rest are per package, each with its reason beside it. Rules that apply to every package live in `default.nix`: threads and NLS are off through `enable_threads=no` and `enable_nls=no`, readline's configure is told the platform has POSIX signals, and gnulib keeps the library's `posix_spawnp`. `configure-answers.json` holds what gnulib's tests answer when run in the runtime, where that differs from the guess it makes when cross-compiling. `configure-hook.sh` leaves out the flags nixpkgs adds that a hand-written configure script would refuse.
- A command gets 1 GiB of memory unless `commandMemory` gives its package another limit (xz, zstd and brotli: 768 MiB). With that, readline and m4 build, and less (with pcre2) and lua (with readline) need no override; Track G's hand ports needed one for each.

After the build, `postprocess.mjs` (inside Nix) keeps only Wasm programs in `bin/`, drops scripts with their interpreter, runs `wasm-opt -Oz` with exactly the features the runtime admits (adding exception handling only for modules with a tag section), copies `share/` data (no man, info, doc or locale), and rewrites the package's own store paths to `/pkg/<name>/lib/share/...` at equal length. Paths it cannot carry are listed as unresolved. It writes `autoport.json` with every binary's digest, exception profile and the compat symbols it links.

`validateOutput` then checks, outside Nix: every `bin/` file is a Wasm program and recorded with a matching digest, the size caps hold (16 MiB per binary, 48 MiB per package), the module lowers Wasm exceptions and threads (`loweredProgram`) before passing `validateWasiAbi` and the kernel's own `instrumentWasmModule` admission (which admits fixed-width SIMD and rejects relaxed SIMD, legacy try/catch, or other unsupported features). A smoke run follows: `--version`, then `--help`, under the OS runtime (WASI) or as an ephemeral command in a reducer machine (rv64). A pass means the program started and exited without a trap; `ENOSYS` text in the output is recorded. Whether it works is what its real uses show (below).

### package, publish, install

`packageOutput` stores each command as a `chronolog-pkg/v1` (aliases share one module blob and one `libRoot` tree). The package manifest (`chronolog-autoport-package/v1`) names the recipe (nixpkgs revision from `flake.lock`, attribute, target, overlay SHA-256, `drvPath`) and the output (store path, `narHash`). `publishConverted` refuses an output that failed validation or its smoke run, and publishes one `chronolog/registry` release per command with `runtime` `wasi-proc-v3` and `drvRef` set to the manifest. Anyone holding the log can rebuild the recipe and compare `narHash`; `nix build --rebuild` reproduced hello and cmark bit for bit, both the cross-compiled package and the converted output.

`installFromRegistry` takes `wasi-proc-v3` releases and refuses any other as `RUNTIME_UNSUPPORTED`. A release becomes `/pkg/<name>` on `os/<name>`, where a member may take a name that nothing has yet. A name that somebody has is theirs and the administrators' (`os:admin_only`), and an OS bound with `installs: 'administrators'` leaves all names to them. `pkg add <package>` in the terminal follows the same rule for what the catalogue has. For the other names it asks the room; for a release that isn't in the catalogue a member asks with `sudo` and the argv from `rootInstallRequest`. The requester runs it once as root after the vote passes (`runApproved`). A `linux-rv64-static` release is written to the drive at `/pkg/<name>/` (the binary mode 0755, one drive fact per 30 KB part) and runs on any machine as `/mnt/pkg/<name>/bin/<name>` through `runMachineCommand`, which checks the file's format first.

### The catalogue

`packages/wasm-os/src/nix-catalogue.json` (`chronolog-nix-catalogue/v1`) lists every package converted in advance: the image's, and any added since. Each entry has the version, description, target, nixpkgs revision, `drvPath` (the derivation nixpkgs itself has for the attribute), overlay hash, `narHash`, and its commands with digest, size and the CAS ref each installs as. `imports` lists the functions a package's programs need from the runtime beyond WASI Preview 1, such as `wasi_ext.posix_spawn`. Locking, applying or running an approved install refuses a package whose `imports` the Chronolog it runs on does not provide (`RUNTIME_TOO_OLD`). The index is part of `@chronolog/wasm-os`. The packages themselves are one archive of CAS objects on a GitHub release, `nix-catalogue-<digest>`; a package may name an archive of its own instead (`objects.archive`), as `nix` does.

`lockEnv` resolves `nixpkgs:<attribute>` in this order: the OS image, the catalogue, a conversion on this machine if Nix is installed. The same conversion has the same ref in all three.

- **A machine with Node** reads one package's part of the archive with an HTTP range request, checks it against the index, and keeps it in `~/.cache/chronolog-os/nix-catalogue`. Set `CHRONOLOG_NIX_CATALOGUE` to a file or HTTPS address to use another index.
- **A host of many logs** stores the whole catalogue once: `storeNixCatalogue(cas)` returns its root, and `whole` for Chronolog's `contentInStore({ store, whole })` in `LogServiceOptions.content`. Installing is then one fact with a ref: `applyEnv(app, { lock, hostRoots: [root] })` reads and uploads nothing. A host that does not hold the root refuses the write (`CONTENT_UNAVAILABLE`). Keep older roots for as long as logs or images name them.
- **The OS terminal** has the list alone, mounted at `/pkg/catalogue/packages.json`, for `pkg search` and `pkg add`. Nobody knows what a command installs before it ran, so a run that would install a package its write doesn't bring changes nothing and answers with the refs. `runOnOs` writes it again with them as its content, and `runApproved(app, { id })` from `@chronolog/wasm-os/root-run` does the same for a root run after its vote. A host that has neither the package nor gets it with the write refuses it (`CONTENT_UNAVAILABLE`), so no OS names a package that nobody can get. On a host without the catalogue, pass both `provide: refs => provideNixPackages(app.cas, source, refs)`.

For a command that no package has, the catalogue can say why and what to use instead (`packages/nix-autoport/absent.json`: lex, and re2c's other names). The terminal adds that line to `command not found`, `pkg add`, `pkg search` and `pkg info` repeat it, and so does an environment that names it. A note goes away when a package brings the command.

To add packages, run `node scripts/build-nix-catalogue.ts <attribute>...`. It converts and smoke-runs them, runs the real uses of every package on this checkout's Chronolog, leaves out what fails, rewrites the index and prints the `gh release create` command for the archive. Publish the release before committing the index. The same outputs give the same archive, byte for byte.

### The preinstalled image

Each package in `preinstalled.json` records its own `overlaySha256` from its converted `autoport.json`. All packages share the indexed `nixpkgsRev`. The top-level `overlaySha256` appears only when all included packages used that overlay. A target rebuilt separately can therefore retain its own recipe alongside earlier outputs.

`packages/nix-autoport/preinstall.json` lists curated attributes per target: `wasi`, and `wasi-posix` for programs that need processes, pipes or terminals. `preinstall` converts them, keeps those that validate and pass the smoke run and their real uses, and writes the outputs to `packages/nix-autoport/artifacts/<attr>/` with an index, `preinstalled.json`. The outputs are not in Git: `node scripts/pack-os-image.ts` packs them into an archive and lists them in `image-files.json`, and `node scripts/fetch-os-image.ts` brings them ([verification guide](VERIFICATION.md)). `createOs` pins every indexed command as `/pkg/<command>` in the OS descriptor unless the caller passes `packages` (`{}` is a bare image). The shell's built-in coreutils keep their short names (`which`, `gzip`, `jq`, ...); the converted programs are always reachable as `/pkg/<name>`. A page serves the same files and calls `imagePackages(cas, { index, readFile })` from `@chronolog/wasm-os/preinstalled`, then passes the map to `createOsFromBytes`.

| Package | Version | Commands | Size |
|---|---|---|---|
| hello | 2.12.3 | `hello` | 54 KiB |
| tree | 2.3.2 | `tree` | 113 KiB |
| cmark | 0.31.2 | `cmark` | 166 KiB |
| md4c | 0.5.3 | `md2html` | 155 KiB |
| scdoc | 1.11.5 | `scdoc` | 53 KiB |
| bzip2 | 1.0.8 | `bzip2` `bunzip2` `bzcat` `bzip2recover` | 163 KiB |
| lz4 | 1.10.0 | `lz4` | 187 KiB |
| brotli | 1.2.1 | `brotli` | 780 KiB |
| zstd | 1.5.7 | `zstd` | 626 KiB |
| gzip | 1.15 | `gzip` `gunzip` `zcat` | 115 KiB |
| lzop | 1.04 | `lzop` | 106 KiB |
| ncompress | 5.0 | `compress` `uncompress-ncompress` | 93 KiB |
| cabextract | 1.11 | `cabextract` | 250 KiB |
| dos2unix | 7.5.5 | `dos2unix` `mac2unix` `unix2dos` `unix2mac` | 153 KiB |
| which | 2.25 | `which` | 46 KiB |
| xxd | 1.3.17 | `xxd` | 60 KiB |
| figlet | 2.2.5 | `figlet` `chkfont` | 5941 KiB |
| getopt | 1.1.6 | `getopt` | 42 KiB |
| duktape | 2.7.0 | `duk`* | 333 KiB |
| jq | 1.8.2 | `jq` | 948 KiB |
| mawk | 1.3.4-20240819 | `mawk`* | 213 KiB |
| byacc | 20260126 | `byacc` `yacc` | 166 KiB |
| re2c | 4.6 | `re2c`* | 1391 KiB |
| flac | 1.5.0 | `flac` `metaflac` | 648 KiB |
| optipng | 7.9.1 | `optipng`* | 283 KiB |
| pngcrush | 1.8.13 | `pngcrush`* | 1173 KiB |
| xxHash | 0.8.3 | `xxhsum` | 114 KiB |
| cksfv | 1.3.15 | `cksfv` | 51 KiB |
| basez | 1.6.2 | `basez` `base16` `base32` `base32hex` `base32plain` `base64` `base64mime` `base64pem` `base64plain` `base64url` `hex` `unhex` | 56 KiB |
| pkgconf | 3.0.8 | `pkgconf` `pkg-config` | 488 KiB |
| gawk | 5.4.1 | `gawk`* `awk`* | 804 KiB |
| gnused | 4.10 | `sed` | 221 KiB |
| diffutils | 3.12 | `cmp` `diff`* `diff3` `sdiff` | 465 KiB |
| ed | 1.22.6 | `ed`* | 143 KiB |
| less | 710 | `less`* | 599 KiB |
| bc | 1.08.2 | `bc`* `dc`* | 662 KiB |
| xz | 5.8.4 | `xz` `lzcat` `lzma` `lzmadec` `lzmainfo` `unlzma` `unxz` `xzcat` `xzdec` | 473 KiB |
| lua5_4 | 5.4.9 | `lua`* `luac`* | 486 KiB |
| sqlite | 3.54.0 | `sqlite3` | 1929 KiB |
| nano | 9.3 | `nano` `rnano` | 805 KiB |
| gnum4 | 1.4.21 | `m4` | 429 KiB |
| gnumake | 4.4.1 | `make` | 247 KiB |
| gnugrep | 3.12 | `grep` | 555 KiB |
| gnupatch | 2.8.1 | `patch` | 173 KiB |
| zip | 3.0 | `zip` `zipcloak` `zipnote` `zipsplit` | 590 KiB |
| unzip | 6.0 | `unzip` `funzip` | 371 KiB |
| flex | 2.6.4 | `flex`* | 382 KiB |
| bison | 3.8.2 | `bison` | 1439 KiB |
| gifsicle | 1.98 | `gifsicle` `gifdiff` | 360 KiB |
| mpg123 | 1.33.7 | `mpg123` `mpg123-id3dump` `mpg123-strip` `out123` | 1230 KiB |
| lua5_1 | 5.1.5 | `lua`* `luac`* | 368 KiB |
| lua5_2 | 5.2.4 | `lua`* `luac`* | 380 KiB |
| lua5_3 | 5.3.6 | `lua`* `luac`* | 412 KiB |
| perl | 5.42.3 | `perl`* | 43247 KiB |

54 packages, 104 commands, 70.1 MiB. `*` uses Wasm exceptions (setjmp/longjmp). An OS names its image by one root, and a run fetches the program it starts, so a larger image costs a page nothing; it does cost the npm package and the archive a checkout fetches.

### The programs that proofs are checked by

A device that checks a Wasm-native proof of a run with files has to know the hash of each program, as Chronolog's lowering makes it (Chronolog's `docs/WASM_NATIVE_PROOFS.md`, "Runs with files"). `packages/program-files/default.nix` makes the list. It takes any programs, each as the path of its file in what holds it:

```nix
programFiles.list [ "${bc}/bin/bc" "${node}/bin/node.wasm" ]
```

What puts an image together gives it the same programs that it puts in, so none can be left out. Each program's line is a derivation of its own (`programFiles.line`) and is made again only when that program or the lowering changes. The list has the same bytes for the same programs in any order. A file that is no program ends the build with the reason. LLVM is too large to be proved: it has a line, so that a run which may start it can have a proof, and the build's log names it.
Prepared forms (`*.continuation.wasm`) and libraries don't belong in it, since no proof is about those.

The lowering is built from the source of the pinned Chronolog: `package-lock.json` names the npm package, and that says which commit it was built from. For a checkout:

```sh
nix build --impure --expr 'let f = builtins.getFlake "git+file://'$PWD'"; in
  (f.legacyPackages.x86_64-linux.programFiles.override { chronolog = /path/to/chronolog; }).line "${./packages/wasm-os-tools/artifacts/jq.wasm}"'
```

LLVM takes 8 GB, Python 1 GB, and the other commands of the image less than that.

### Measured coverage

These are samples, not the corpus. `packages/nix-autoport/corpus.json` lists 180 attributes; `node scripts/nix-autoport.ts coverage` measures all of them and writes `docs/data/autoport-coverage.{json,md}`. A smoke pass means `--version` or `--help` started and exited without a trap. That is no proof that it works, so every package of the image and of the catalogue also has a real use with its expected output in `packages/nix-autoport/real-uses.ts`. `node scripts/real-uses.ts <converted output>...` runs them in an OS, from a folder of the drive; `--native` runs them with nixpkgs' own builds. The predicted column is the classifier's verdict before building; it is pessimistic about thread and socket call sites that configure turns off.

**Target wasi** (6 of 10 pass):

| Attribute | Predicted | Built | Valid | Smoke |
|---|---|---|---|---|
| hello | wasi-A | yes | yes | yes |
| cmark | wasi-A | yes | yes | yes |
| figlet | wasi-A | yes | yes | yes |
| gzip | wasi-A | yes | yes | yes |
| zstd | rv64-static | yes | yes | yes |
| jq | rv64-static | yes | yes | yes |
| tcl | rv64-static | no: other (builder for '/nix/store/bdysywky33vf4x0m) | - | - |
| gnused | wasi-posix | no: processes (pipe) | - | - |
| gawk | rv64-static | no: processes (execvp) | - | - |
| less | wasi-posix | no: termios (No termio/termios/sgtty found) | - | - |

**Target wasi-posix** (11 of 11 pass):

| Attribute | Predicted | Built | Valid | Smoke |
|---|---|---|---|---|
| gawk | rv64-static | yes | yes | yes |
| ed | wasi-A | yes | yes | yes |
| xz | rv64-static | yes | yes | yes |
| diffutils | wasi-posix | yes | yes | yes |
| sqlite | rv64-static | yes | yes | yes |
| less | wasi-posix | yes | yes | yes |
| lua5_4 | wasi-posix | yes | yes | yes |
| bc | wasi-posix | yes | yes | yes |
| gnused | wasi-posix | yes | yes | yes |
| nano | wasi-posix | yes | yes | yes |
| file | wasi-posix | yes | yes | yes |

### Why so few WASI ports came from nixpkgs before

The repository history gives no reason. The earlier recipes (`packages/wasi-ports`) borrowed nixpkgs sources but not nixpkgs builds: each port re-described its build system by hand, so each new package cost a recipe, and only three C programs (cmark, xxd, brotli) were written. Building nixpkgs attributes unmodified with `pkgsCross.wasi32` fails for other reasons, and fixing those once in the overlay is what this converter does:

- **Platform metadata.** Most packages declare `platforms = unix` or `linux`, so nixpkgs refuses to evaluate them for wasi32. The overlay evaluates them anyway and lets the build decide.
- **Dependency closures.** A package that builds alone fails because a dependency does: ncurses has no termios to configure against, jq pulled in tzdata, coreutils and bash through its test and patch phases, and every autotools package pulls perl. The overlay takes interpreters from the build platform and drops scripts.
- **POSIX gaps.** Preview 1 has no processes, pipes, terminals, signals or user database. On the plain `wasi` target most remaining failures are gnulib refusing to build without `pipe` or `dup2`, or programs calling `fork`, `system` and `tcgetattr`. The `wasi-posix` target links libchronolog-posix, whose pipes, children, signals and terminal modes are runtime state checkpointed with the process, rather than stubs that pretend.

### What is not converted

The shell, `jq` (jaq with Chronolog bindings), `rg` and `fd` (one search crate), `wasm-tools` and `tendril-build` are Chronolog's own Rust programs, built from this repository's Cargo workspaces (`nix build .#wasm-tools`); `resvg`, `ruff`, `biome` and `typst` are in `packages/specialty`.

## Trusting a release

A registry release is a fact in a signed `chronolog/registry` log, so its publisher is the id of the key that signed it. A builder who rebuilt the release's recipe (`drvRef`) and got the same package (`outputRef`) for the same runtime says so with the registry's command `attest` (kind `build`). It is an ordinary write in the log, so it counts as the word of whoever signed that entry, and who may not write to the registry says nothing there. `chronolog pkg attest <name> --channel core --session host.mjs` (`rebuildAndAttest`) rebuilds the recipe with Nix, compares the recipe, `narHash` and package reference with the release, and says so only on a match. It writes as the session that the host module opens.

`verifyRelease(release, { publishers, builders, quorum })` from `@chronolog/wasm-os/release-trust` (browser-safe) accepts a settled `resolve` result only if a listed publisher signed it, it is not revoked, and at least `quorum` distinct listed builders said they rebuilt the same recipe for the same runtime. It verifies nothing cryptographically itself: the log already did. `installFromRegistry(..., { trust })` refuses a release that fails it (`REGISTRY_RELEASE_UNTRUSTED:<reason>`). Package bytes come from the registry log's own CAS, by digest, never from an HTTP mirror.
