# POSIX-on-Wasm host modules

`@chronolog/wasm-os/posix` exports `createPosixRuntime` and the Node host
adapters below, also available at `@chronolog/wasm-os/posix/<module>`.

```js
import { createPosixRuntime } from '@chronolog/wasm-os/posix'

const runtime = createPosixRuntime({ files, app, runOnOs, runOnMachine, env: lock.policy?.env })
const result = await runtime.launch({ argv, operationId, authorTimeMs })
```

`process`, `mmap`, `linker` and `launch` use one staged `vfs`. Pass a prebuilt
`vfs` instead of `files`, or supply `memory`, `table`, `imports` and options named
`process`, `mmap`, `linker` or `sockets`. The default mapping range is
`[4096, 65536)`. Bind each guest with `runtime.fork(options)` or
`runtime.pthreads(options)`. Threads use process descriptors by default; pass
`io: runtime.sockets` for loopback I/O. Use per-PID imports for mutable fork state.

These adapters do not change the pinned
kernel's admitted import set. Run independently admitted modules, not arbitrary
unmetered code. No adapter opens host paths or host sockets. JS failures carry
`code` and `errno`; `wasi_ext` returns nonnegative results or negated Preview 1
errno values. The `wasi_snapshot_preview1` imports return positive errno.

- **`page-vfs`**: `createPageVfs({ '/path': bytes })` stages immutable 4 KiB
  blobs. `await vfs.flush(cas)` returns a linked content-addressed manifest;
  hydrate a fresh view with `await vfs.hydrate(cas, ref)` before a synchronous
  Wasm turn. Inspect `reads`, `writes` and `root()` independently of CAS cache
  hits. Flushing does not by itself publish a signed drive update.
- **`process-ext`**: `createProcessExt({ vfs }).execute(bytes)` invokes a
  module's `_start` with exported `memory`, WASI vector I/O, arguments and
  `proc_exit`. `pipe(out)` writes two little-endian i32s. `dup2(src,dst)` and
  `close_fd(fd)` operate on shared open descriptions. `posix_spawn(path,len,
  actions,count)` returns a PID. Each 16-byte action contains four little-endian
  words `[op, fd, destination-or-path, pathLength]`; `ADDOPEN` opens an existing
  staged file. `waitpid(pid,status,flags)` reaps once; `WNOHANG` never steps a
  child. Local children run on `step(pid)` or a blocking wait. For standard
  proc-tree programs pass `procTree: { app, programs, prefix }` from
  `bindProcTree` and explicitly `await stepProcTree(pid)` between guest turns.
  Drain output on `EAGAIN` and retry that cut. The bridge forwards argv and
  text output, not the local process's entire FD namespace.
- **`fork-asyncify`**: `createAsyncifyFork({ bytes, stackStart, stackEnd })`
  expects an Asyncify-transformed `wasi_ext.fork` import, a reserved stack
  range in primary memory, a no-argument entry, exported mutable numeric
  globals and no mutable table state. Use fresh imports per PID. `run()` returns
  `{parent, child}` at a fork; `run(branch)` resumes that branch. The persistent
  Merkle trie splits in O(1); capturing and materializing a dense Wasm memory
  takes linear work. `checkpoint(branch)` and `restore(cut)` preserve the stack,
  globals, PID allocator and page digests.
- **`mmap`**: reserve a page-aligned `[base,limit)` in `createMmap({memory,
  vfs,filePath,base,limit})`. Managed `read`/`write` populate on demand and
  check every touched page. The six-argument guest `mmap` eagerly populates
  memory. Instrument raw accesses with `mmap_probe(address,length,isWrite)`
  and check its result: JavaScript cannot trap arbitrary Wasm loads/stores.
  `MAP_FIXED` replaces overlaps. `msync` stages dirty shared pages; private
  mappings never write back. Flush the VFS at the host boundary.
- **`pthreads`**: compile `thread_start(routine,arg)` with the scheduler's
  `wasi_ext` calls Asyncified. Reserve nonoverlapping thread stack/unwind slices
  starting at `stackBase`; export `__stack_pointer` for C stacks. Every import,
  including each explicit `fuel()` poll, costs one unit; rewinds cost none.
  `pthread_create(out,0,routine,arg)` supports default attributes. Start the
  first thread from JS with `runtime.pthread_create(routine,arg)` and call
  `step()` until false. Pass a pipe or socket adapter as `io` for
  `blocking_read`/`blocking_write`. `EAGAIN` means external I/O is pending;
  `EDEADLK` means no internal progress. Restore with the same program, layout,
  `fuelQuantum` and `checkpoint: runtime.checkpoint()`; checkpoint external I/O
  resources separately. No native threads, shared memory or wall clock.
- **`loopback-sockets`**: `createLoopbackSockets()` owns a private descriptor
  and address namespace. Use strings for UNIX names or `{host,port}` for IPv4.
  `send`/`recv` are nonblocking. `recvfrom` preserves datagram sender identity.
- **`dlopen`**: `createDynamicLinker({memory,table,vfs,imports})` loads Wasm32
  PIC side modules. Supply interpreter exports and required WASI imports;
  preload dependencies globally. Allocation honors `dylink.0` memory/table
  info; fixtures without the section reserve one Wasm page and one slot.
  `dlclose` releases symbol visibility, not bump storage. The `cpython` entry
  point exposes `installWasmWheelExtension(cas,{wheelBytes,path})` and
  `loadCpythonExtension(cas,linker,installed)`. For a locked wheel with validated
  Wasm `.so` members, pass a `lock.packages[name].wasmExtensions` entry as
  `installed` without extracting the archive again. The helpers verify one
  Wasm wheel member and call its `PyInit_*`; the embedding CPython must supply
  the matching C ABI and register the returned object. Native ELF libraries
  are not extensions for this loader.
- **`runtime-router`**: `lockEnv` accepts `executionBackend` (`auto`,
  `wasm-only`, `linux-rv64` or `linux-arm64`). Pass `lock.policy?.env`, a
  staged VFS matching the mounted command namespace, the bound `app`, topic
  `names`, `runOnOs` and `runOnMachine` to `createUnifiedLauncher`. Call the
  resulting function with `{ argv, operationId, authorTimeMs, requiresKernel }`.
  Reuse the same operation ID and clock on retries. Dispatch inspects headers
  and resolves shebangs before submission, never retries an already executed
  command on another backend. VM images must already be booted and contain
  the requested program. No timing threshold participates in routing.

These host-local transitions do not modify signed process wakeup, receipt,
worker or machine-fact state machines; existing bounded model domains are
unchanged. The three strict `tests/posix-*.test.mjs` files exercise the new
transitions and designated source mutations check their guards/charges.
