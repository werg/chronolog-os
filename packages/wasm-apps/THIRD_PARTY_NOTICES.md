# Third-party notices for the compiled Wasm fixture

`artifacts/chronolog-filter.wasm` statically includes startup and library code
from wasi-libc in WASI SDK 25.0. The project's MIT license covers
`src/chronolog-filter.c`; the accompanying upstream notices apply to the linked
library code. Preserve this document and the `licenses/` directory when
redistributing the compiled fixture.

## Exact source provenance

The compiled artifact's raw SHA-256 is
`f3fb7aabd16f3d71a1fe361d86cd59c13daead20d339b693f0667cba50825a44`.
The compiler archive, its SHA-256, and compiler/linker identities are recorded in
[`toolchain.json`](toolchain.json).

The source revisions associated with that SDK release are:

| Source | Revision |
| --- | --- |
| [WASI SDK release `wasi-sdk-25`](https://github.com/WebAssembly/wasi-sdk/tree/ccdf52e17eec09577e7e25acef96c4d630bfb8d7) | `ccdf52e17eec09577e7e25acef96c4d630bfb8d7` |
| [Its wasi-libc submodule](https://github.com/WebAssembly/wasi-libc/tree/574b88da481569b65a237cb80daf9a2d5aeaf82d) | `574b88da481569b65a237cb80daf9a2d5aeaf82d` |
| [Its LLVM submodule](https://github.com/llvm/llvm-project/tree/ab4b5a2db582958af1ee308a790cfdb42bd24720) | `ab4b5a2db582958af1ee308a790cfdb42bd24720` |

The pinned Linux x86_64 SDK archive does not contain separate license or notice
files. The copies below come from its exact wasi-libc source revision, identified
by the SDK release's submodule entry. They are unchanged upstream files except
for the explicitly identified dlmalloc notice excerpt.

## Included license texts and notices

| Component | Upstream notice | Included copy |
| --- | --- | --- |
| wasi-libc, including its WASI startup and adapter code | [License overview](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/LICENSE) | [wasi-libc-LICENSE.txt](licenses/wasi-libc-LICENSE.txt) |
| wasi-libc license alternatives | [Apache 2.0 with LLVM exceptions](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/LICENSE-APACHE-LLVM), [Apache 2.0](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/LICENSE-APACHE), and [MIT](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/LICENSE-MIT) | [wasi-libc-APACHE-LLVM.txt](licenses/wasi-libc-APACHE-LLVM.txt), [wasi-libc-APACHE.txt](licenses/wasi-libc-APACHE.txt), [wasi-libc-MIT.txt](licenses/wasi-libc-MIT.txt) |
| musl portions, including string and exit helpers | [musl copyright and license](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/libc-top-half/musl/COPYRIGHT) | [musl-COPYRIGHT.txt](licenses/musl-COPYRIGHT.txt) |
| Cloudlibc portions, including `read` and `write` | [Cloudlibc BSD license](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/libc-bottom-half/cloudlibc/LICENSE) | [cloudlibc-LICENSE.txt](licenses/cloudlibc-LICENSE.txt) |
| dlmalloc allocator | [Opening public-domain/CC0 notice in `malloc.c`](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/dlmalloc/src/malloc.c) | [dlmalloc-NOTICE.txt](licenses/dlmalloc-NOTICE.txt), an exact excerpt of the opening notice and version information |

The linked Cloudlibc `read.c` and `write.c` also identify their copyright as
`Copyright (c) 2015-2016 Nuxi, https://nuxi.nl/` and use `BSD-2-Clause`.
The included Cloudlibc license retains its aggregate copyright, redistribution
conditions, and disclaimer. The complete musl notice retains its contributor
list and additional attribution information.

## Checked linked components

A rebuild with the pinned compiler and flags, adding only a linker map, produced
the exact artifact SHA-256 above. The map selects `crt1-command.o` and these
members of the SDK's `libc.a`:

```text
read.o, write.o, dlmalloc.o, _Exit.o, __main_void.o, __wasilibc_real.o,
abort.o, sbrk.o, exit.o, memset.o, strcmp.o, strlen.o, errno.o
```

That map contains no selected compiler-rt archive member. The SDK's compiler,
linker, and other tool binaries are build inputs and are not redistributed in
this package. A different program or compiler version may select additional
runtime components. Recheck the link map and refresh these notices whenever the
fixture's code, dependencies, or toolchain change.
