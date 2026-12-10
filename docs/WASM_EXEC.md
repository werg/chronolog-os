# Replacing a live Linux/Wasm process

This [fixture](../experiments/linux-wasm/exec-probe.c) runs a real Linux
`execve("/init", ...)` from a private clone callback. It asks whether a
checkpoint taken **after the kernel commits the new image but before the old
Wasm call stack unwinds** can resume without returning to the old program.
It deliberately executes the same pinned file twice. An unchanged module
digest does not imply an unchanged process image.

## Observable process behavior

The test uses the [context-tracking kernel](../experiments/linux-wasm/context-source-lock.json)
and the port's static wasm32 syscall ABI on one logical CPU. The only function
the original C module imports is `linux.syscall`. Linux handles these operations:

1. PID 1 opens `/init`, duplicates its file descriptor as 64 and 65 and marks
   only 65 close-on-exec. A callback clone with `SIGCHLD` and no `CLONE_VM`
   starts in a copy of the parent's memory. It does not duplicate a live
   stack or return from the same call twice.
2. The child changes an initialized variable and writes its private state.
   An attempted `execve("/missing", ...)` must return `-ENOENT` without
   clearing either the old data or descriptor 65.
3. The child executes `/init` with its PID in the argument vector and a new
   environment. Success must abandon the callback. The new `_start` validates
   the original PID, parent PID, reinitialized variable and zeroed BSS.
   The kernel's `wasm_get_args` returns the relocated arguments and environment
   once; a second read returns `-EINVAL`. Descriptor 65 now yields `-EBADF`
   while descriptor 64 still works.
4. The replacement exits with status 42. PID 1 observes that same child in
   `wait4`, reads status `42 << 8`, verifies its own memory and descriptor 65
   survived, and powers off. Four single-byte reads across the parent, old
   child, replacement, and parent must spell the Wasm magic `00 61 73 6d`.
   This tests continuity of the shared open-file offset across both operations.

## What the replay checks

The [gate](../experiments/linux-wasm/kernel-exec-continuation.mjs) first runs
through two fixed amounts of paid user work. The old and new image each run a
loop with no syscall or yield. Both must enter the kernel's `interrupt_user`.
The child task keeps its work ledger and PID across the change of image.

A reference run records cumulative instruction and host work at two real
imports. A second run uses those deltas as checkpoint allowances. The first
stop follows `user.compile_end` with a fresh pending memory. The next follows
`user.instantiate(1)`, while Linux is leaving the successful syscall. Until
`user.unwind`, a checkpoint has to retain the old instance, its suspended
syscall and the new allocation. The old memory can no longer service user
access after installation. The extra 16 MiB guest capacity is allowed only
for this experiment: a 32 MiB kernel and at most three 16 MiB user memories.

On unwind, the adapter checks the saved kernel stack pointer and a single
advance of the kernel's exec count. It drops the retiring memory, discards
the superseded frames, restores the outer call depth and starts the new
instance exactly once. An ordinary syscall-return event for successful
`execve` fails the test.

For each targeted step the retained and cold executors must agree on the
entire successor checkpoint and the returned outcome. Separate negative
checks alter the memory alias, installation flag, staged bytes and image
generation without relying on digest failure. A second schedule uses unrelated
checkpoint allowances. It must reach the same guest projection, trace and
paid kernel, user and host work. Snapshot/restore overhead is tracked separately
and depends on the number of pauses.

## Recorded run

The [generated observation](../experiments/linux-wasm/exec-observed-result.json)
records PID 26 moving from callback image 2 to start image 3. The retiring
child's work counter reached 16,384. The replacement reported zero for that
counter, then reached 16,384 in its own loop. The task completed four paid
slices across both images. The kernel recorded 24 system calls and four
paired interrupt entries/exits. All four cold transitions matched their
retained successors. The unrelated schedule took 19 transitions from the
pre-exec loop to the same poweroff. These are execution counts, not a
throughput benchmark.

## Reproducing the run

Follow the [source-build instructions](../experiments/linux-wasm/README.md)
through the baseline kernel and built-kernel probe. Use separate work
directories outside this repository. The SDK directory must have its verified
archive beside it. Use a clean Chronolog checkout at
`41ab2a51bc6600a7794e0bd9dd0a4dc5233b00bc` with its frozen dependencies
installed via pnpm 10.12.4. Reuse the context build if already produced for
the signal experiment.

```sh
node experiments/linux-wasm/kernel-context-build.mjs \
  --work "$CONTEXT_WORK" --base-work "$BASE_WORK" --sdk "$WASI_SDK"
node experiments/linux-wasm/kernel-exec-fixture.mjs \
  --work "$EXEC_WORK" --kernel-work "$CONTEXT_WORK" \
  --base-work "$BASE_WORK" --sdk "$WASI_SDK"
node experiments/linux-wasm/compiler-provenance.mjs \
  --root "$CHRONOLOG_SOURCE" --expected-rev 41ab2a51bc6600a7794e0bd9dd0a4dc5233b00bc \
  --output "$EXEC_WORK/kernel-auto-compiler-provenance-result.json" --mode record
node experiments/linux-wasm/kernel-exec-continuation.mjs \
  --work "$EXEC_WORK" --chronolog "$CHRONOLOG_SOURCE" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts"
```

The gate writes `exec-continuation-result.json` after rechecking the fixture,
compiler provenance and prepared inventories. It covers one approved image,
a private child and direct syscall entry. It does not qualify different
executables, shared address spaces, exec from a signal handler, an ELF loader
or a production Linux reducer profile. The remaining work is tracked in the
[native Linux plan](WASM_PLAN.md).
