# WebAssembly for programs that are WebAssembly

A program of the process kernel cannot make an instance of a module, but it can `dlopen` a library that shares its memory and function table. This turns any
module into such a library and gives the program the C interface of `wasm.h`. Node's `WebAssembly` object (`js/`, under it one file for each engine) stands on that.

- `parse.cc`, `translate.cc`, `translate.h`: reads and checks a module and writes the library, in one pass over the code. The same bytes in give the same bytes out,
  so the kernel's kept builds are found again. Knows nothing of the kernel; `test/translate-main.cc` runs it on any machine.
- `runtime.cc`, `wasm.h`, `cwasm.h`: stores, instances, memories, tables, traps, exceptions. `wasm.h` is the standard interface, `cwasm.h` what it lacks.
- `js/`: the JavaScript interface, `webassembly.js` and over Node-API `webassembly.cc`; `engine.h` is what it asks of an engine beyond that.
- `edge/engine.cc`: that for the QuickJS of Edge.js, in place of its `edge_wasm.cc`. `edge-patch.py` puts it all there.

## The library of a module

One library has one instance at a time. Its own mutable globals are the instance: where each memory and table lies and how large it is, the module's globals, the
functions it imports. So no function takes an instance as a parameter, and a function reference is one number, a place in the program's table. When an instance is gone
the next one of the module gets its library.

- **Memory.** A region of the program's memory. Every access checks the index against the length, unless an earlier check of the same local covers it. A memory that grows
  past its room moves; a shared one has its room from the start and never does. Another thread may have made a shared memory larger, so a check that fails there looks at
  the length again before it traps.
- **Tables.** Pairs of a value and the number of its type. A call checks bounds, null and type, then calls through the program's table.
- **Traps and exceptions.** The program must never really trap: the kernel would end it. Checks call `cwasm_trap`, which throws a C++ exception of our own through the
  module's frames to `wasm_func_call`. Handlers of the module do not catch it. What JavaScript throws passes the same way, under `WebAssembly.JSTag`.
- **Stack.** Each function takes from the program's stack what stands for its call depth, and reports an overflow before the kernel's limit ends the process.
- **Tail calls** leave their target and arguments in a cell, and the function that was called first runs it. Side modules cannot have the instructions themselves.

## What a program needs to link it

`env.dlopen`, `env.dlsym` and `env.dlerror` as imports; memory and table exported, `--growable-table`; `__stack_pointer`, `__heap_base`, `aligned_alloc`,
`__cpp_exception` and `__c_longjmp` exported; Wasm exceptions in their present form (`-mllvm -wasm-use-legacy-eh=false`). For native addons `../names.ts` gives all of it.

## Refused, with a CompileError

Garbage-collected types (`struct`, `array`, `i31`, `rec`, casts), custom page sizes, wide arithmetic, stack switching, tables of over 10,000,000 elements. A memory has at
most 65,535 pages, also with 64-bit indices, and JavaScript cannot make memories or tables with 64-bit indices itself.

## Tests

`test/`: each file says at its top how it is run. `spec-main.cc` runs the standard's own test suite, `fuzz-main.cc` random modules against Node, `mutate.ts` damaged
modules against Node's checks, `api.mjs`, `worker.mjs` and `shared.mjs` the JavaScript interface; those three print the same in Node on Linux
(`--experimental-wasm-exnref`; `wasm-tools parse` makes their modules from `fixtures/`). `real.mjs` runs packages from npm.
