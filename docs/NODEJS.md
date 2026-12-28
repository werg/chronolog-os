# Node.js

`packages/nodejs` ports Node 24 to the process kernel. It is Node itself, not an imitation: Node's JavaScript library, libuv and
OpenSSL over the QuickJS engine, from [Edge.js](https://github.com/wasmerio/edgejs) (MIT), built with wasi-sdk and the OS's C
library (`packages/wasi-posix`) into one WebAssembly program. To programs the system is Linux.

It is the `node`, `npm` and `npx` of an OS with the image. An OS without the image has `chronolog-js` (`starter:js`), a small QuickJS with
Node's everyday modules, which starts sooner and cannot run most of npm.

## Parts

In `packages/nodejs/`:

- `build.sh`, `toolchain.cmake`, `compat.h`: fetch the sources and build.
- `patches/`: changes to Edge.js, applied by `patch.py` to the files as fetched. Each names its reason. `src/` holds C++ that they include.
- `quickjs-napi.patch`: the engine is QuickJS (quickjs-ng) as upstream has it, in place of the older copy that comes with Edge.js. This patch is
  what that copy adds for native addons. The commit is `QUICKJS` in `build.sh`. The `src` step puts it there.
- `patches/engine-*.py`: faults of the engine where it does something else than the language says, found with `test/random-programs.cjs`.
- `lib/outside.js`: connections to other hosts.
- `lib/stat-watcher.js`: `fs.watchFile` waits for the changes that the drive tells of, where Node.js looks at the file by a clock.
- `programs/esbuild`: stands in for esbuild's program, which exists for processors only. The program sets `ESBUILD_BINARY_PATH` to it, and an
  unchanged `esbuild` package then runs the WebAssembly build of its version.
- `programs/twins.cjs`: part of npm. Rollup and Lightning CSS have native parts for processors only, and WebAssembly under another package's name.
  npm unpacks that one in their place; `package.json` and the lock file say what they say on any machine.
- `programs/prebuilds.cjs`: part of npm. Some packages bring native parts for several processors and tell npm not to build them. When none is for
  WebAssembly, npm builds the package all the same.
- `programs/npmrc`: npm's own defaults here.
- [`webassembly/`](../packages/nodejs/webassembly/README.md): the `WebAssembly` object.
- `library.js`, `index.ts`: the compiled form of Node's library, read one module at a time.
- `programs/compiled.cjs`: the same for npm (`npm/.compiled`), as entries of Node's compile cache.
- `names.ts`: the symbols the program gives to native addons.
- `addons/common.gypi`: node-gyp's settings for addons.
- `test/`: programs that check themselves.
- `run.mts`, `suite.mts`: run one program, or Node's own tests, on the kernel. Each says at its top how.
- `os.mts`: command lines in a whole OS from this checkout's image, with network: `node packages/nodejs/os.mts -- 'npm i rollup'`. The kernel alone
  (`run.mts`) has nobody who sends a program's requests.

## Build

On Linux, x64 or arm64, with Node 24, git, curl, CMake, Python 3, make and rsync. Allow 3 GB of disk.

```sh
export NODE_BUILD=/path/to/build J=4
RUN="node $PWD/packages/nodejs/run.mts $NODE_BUILD/build/edge -p node=$NODE_BUILD/data --" \
  packages/nodejs/build.sh src posix ssl patch cfg mk data npm headers library compiled
```

`build.sh` says at its top what each step does. Run `patch mk` after changing a patch. The `library` and `compiled` steps run the new
program on the kernel (`RUN`) to compile Node's library and npm's modules ahead of time.

## The package

A package `node` is two things:

- the program, `$NODE_BUILD/build/edge`, as `bin/node.wasm`;
- the folder `$NODE_BUILD/data` as its library, which processes see at `/pkg/node/lib`: `node-lib/` (Node's JavaScript), `icu/`,
  `node-lib.qjsb` with its `.index` (the compiled form), `include/node/` (headers for addons), `npm/` and `programs/`.

It is started as `node`, `npm` and `npx`: the program looks at the name (`patches/node-package.py`). Nothing has to be set.
`process.execPath` is `/usr/bin/node`. `npm i -g` puts programs into `~/.local/bin`, because `/usr` cannot be written, and npm's cache is
in `/tmp` (`programs/npmrc`). node-gyp finds the headers through `process.config`.

`run.mts -p node=$NODE_BUILD/data` makes such a package for one run. For the image, `nix build .#nodejs` runs the same steps
(`packages/nodejs/default.nix`), `packages/image` packs the result, and `packages/wasm-os/src/node-image.ts` makes the package of it.
The workflow "OS image" runs `test/check.sh` on each build.

## What works

The programs in `test/` cover: child processes and `fork` with IPC, signals, worker threads, the file system, `fs.watch` and `fs.watchFile`,
compression, `crypto`, HTTP and HTTP/2, Unix sockets and UDP inside the sandbox, a terminal, ES modules and `import()`, `Intl`,
`node:sqlite`, TypeScript files, npm installing and running packages, and requests to other hosts. Run one on the kernel with `run.mts`. All but
`outside-gateway.cjs`, which needs the port's own module, also run on Node on Linux, where they must pass too.

These run unchanged as well: npm, express, TypeScript, tsx, esbuild, Vite, webpack, Rollup, Jest, Vitest, Mocha, ESLint, Prettier and ink.

Of the coding agents, these start their full-screen interface, take input and run shell commands: Gemini CLI 0.74, Pi 1.12 and Claude
Code 2.1.112, the last version that is a JavaScript package. Later versions of Claude Code, opencode, Copilot, Cline and Amp are programs
compiled with Bun ([NEXT_WORK](NEXT_WORK.md#13-programs-compiled-with-bun) says which our Bun can run), and Codex is a Rust program: npm installs executables for Linux on x86-64, which do not run here.

`suite.mts` runs Node's own tests. `WebAssembly` has its [own tests](../packages/nodejs/webassembly/README.md#tests).

## Start time

A script's text is kept once, and a function in a compiled form is read when a program first makes it (`patches/zz-code.py`). So a start
pays for the functions it uses. Node's own library is always read this way. A program that
`npm i -g` installed keeps its files' compiled forms in its package, under `node_modules/.cache`: the first run writes them, and an
update of the package takes them away. Gemini CLI then starts for 5.2 billion operations instead of 24. For other programs, set Node's
`NODE_COMPILE_CACHE` to a folder; `NODE_DISABLE_COMPILE_CACHE=1` leaves both out.

## Requests to other hosts

A program has no network of its own. `lib/outside.js` ends a socket to an outside host inside the process, at an HTTP server of
Node's own, so `http`, `https`, `fetch` and what builds on them work unchanged. Each request becomes one exchange through
`/dev/http`, which the kernel records.

The device of the person who started the process serves it (`packages/wasm-os/src/outside.ts`): it asks the person, unless the OS
allows the site ([network access](AGENTIC_SANDBOX_GUIDE.md#give-a-sandbox-network-access)), fetches, and
puts the answer on the log part by part, so every replica runs the program on the same bytes. TLS is the device's. A TLS socket in
the program reports a verified connection.

A program can hold keys and tokens like any other data. They are then where its files and memory are, which in a private page only its
members can read, and in a shared one everybody there. Whoever wants to use a login of their own in a shared page gives `createOutside` a
`vault` (`packages/wasm-os/src/vault.ts`), as the Desktop does: the values stay on the device, the program holds placeholders, and the
device puts the value in only for an origin the secret is bound to.

## Native addons

An addon is a shared library that `process.dlopen` loads into the program. node-gyp builds it in the sandbox with its clang
(`cc -shared`), from the headers in `/pkg/node/lib/include/node` and the settings in `addons/common.gypi`. The addon brings no libc
or libc++ of its own: it takes them, Node-API and libuv from the program, which exports the names that `names.ts` lists.

`npm i bufferutil` (C) and `npm i bcrypt` (C++) build in the sandbox and work. They took 8 and 19 G of fuel, most of it the compiler's; a later start
loads the finished library.

## Missing

- Anything but HTTP to other hosts: other protocols are refused, and so are upgrades such as WebSocket.
- A Desktop that serves the requests, and lets a person add a key there.
- npm choosing a package's `wasm32-wasi` build over its Linux binaries.
- Running programs that ship only as Linux x86-64 executables, and a clear error for a `.node` file that is one.
- Coding agents that are compiled with Bun or are native programs. A conversation with a model, end to end, has not been tried.
- The inspector, QUIC and V8 snapshots. V8's flags are taken and change nothing.
- Some WebAssembly features: [refused modules](../packages/nodejs/webassembly/README.md#refused-with-a-compileerror).
