// SPDX-License-Identifier: MIT
// What webassembly.cc asks of a JavaScript engine beyond Node-API, and what it gives the engine's file for that.
#pragma once
#include "../cwasm.h"
#include <node_api.h>
#include <string>
#include <vector>

struct State;    // of one environment
struct KeptFunction; // a JavaScript function that a module imports, kept alive: the engine's
struct Signature { std::vector<wasm_valkind_t> params, results; bool odd = false, numbers = true; }; // odd: with a type that has no value in JavaScript; numbers: of i32, i64, f32 and f64 only
// Behind a JavaScript function of an export. What every call reads is here, so that a call asks nobody for it.
struct Exported { State *s; wasm_func_t *f; Signature g; napi_env env; wasm_store_t *store; const uint32_t *growths; };

// ---- webassembly.cc ----
State *wasm_install(napi_env, std::string *error); // defines the global `WebAssembly`; null with `error` set
void wasm_uninstall(State *);                      // before the environment ends
napi_value wasm_to_message(State *, napi_value);   // what stands for a module or a shared memory, or null
napi_value wasm_from_message(State *, napi_value);
wasm_memory_t *wasm_memory_of(State *, napi_value); // of a WebAssembly.Memory, or null
napi_env wasm_env(State *);
// A call of an export. With numbers only, the engine converts them and calls cwasm_func_call_raw; after a trap, or when
// cwasm_growths(store) is no longer *growths, it calls wasm_after_raw: false if an exception is pending. Otherwise
// wasm_call does it all: null with an exception pending.
bool wasm_after_raw(State *, wasm_trap_t *);
napi_value wasm_call(Exported *, size_t argc, const napi_value *argv);
void wasm_exported_delete(Exported *); // when the engine collects the function

// ---- the engine's file ----
bool engine_setup(napi_env, std::string *error); // once in each environment
napi_value engine_export(napi_env, Exported *, const char *name); // the function; it owns the Exported
KeptFunction *engine_function_keep(napi_env, napi_value);
napi_value engine_function_value(napi_env, KeptFunction *);
void engine_function_drop(napi_env, KeptFunction *);
// A call of an import whose values are all numbers, with at most one result (`result` null: none); it needs no handle
// scope. False if it threw: engine_thrown then takes what it threw, inside a scope.
bool engine_call_numbers(napi_env, KeptFunction *, const Signature &, const wasm_val_t *args, wasm_val_t *result);
napi_value engine_thrown(napi_env);
bool engine_terminating(napi_env); // the thread is being ended
const cwasm_bytes_t *engine_shared_bytes(); // the bytes of shared memories, counted by the engine
napi_status engine_shared_buffer(napi_env, void *data, size_t, napi_value *); // a SharedArrayBuffer over them
