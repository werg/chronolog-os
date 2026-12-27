/* SPDX-License-Identifier: MIT
 * What `wasm.h` lacks for the JavaScript interface: why a module was refused, tags and exceptions, shared memories, vectors. */
#ifndef CWASM_H
#define CWASM_H
#include "wasm.h"
#ifdef __cplusplus
extern "C" {
#endif

enum { WASM_V128 = 4, WASM_EXNREF = 130 }; /* a value of these kinds has nothing in `of` */
enum { WASM_EXTERN_TAG = 4 };

/* Why the last wasm_module_new, wasm_module_validate or wasm_instance_new of this store failed; valid until the next one */
const char *cwasm_error(const wasm_store_t *);
/* Frees everything nothing refers to any more, if none of the store's code is running. It also does so by itself. */
void cwasm_collect(wasm_store_t *);

typedef struct wasm_tag_t wasm_tag_t;
typedef struct wasm_exn_t wasm_exn_t;
wasm_tag_t *cwasm_tag_new(wasm_store_t *, const wasm_functype_t *);
wasm_functype_t *cwasm_tag_type(const wasm_tag_t *);
wasm_functype_t *cwasm_externtype_as_tag_functype(const wasm_externtype_t *); /* borrowed */
wasm_tag_t *cwasm_extern_as_tag(wasm_extern_t *);
wasm_extern_t *cwasm_tag_as_extern(wasm_tag_t *);
wasm_tag_t *cwasm_js_tag(wasm_store_t *); /* the tag of what JavaScript throws, one externref; borrowed */
wasm_exn_t *cwasm_exn_new(wasm_store_t *, const wasm_tag_t *, const wasm_val_vec_t *);
wasm_tag_t *cwasm_exn_tag(const wasm_exn_t *); /* borrowed */
void cwasm_exn_values(const wasm_exn_t *, wasm_val_vec_t *out);
wasm_exn_t *cwasm_ref_as_exn(wasm_ref_t *);
wasm_ref_t *cwasm_exn_as_ref(wasm_exn_t *);
/* An exception leaves a function as a trap that holds it; a callback returns one to throw it */
wasm_trap_t *cwasm_trap_of_exn(const wasm_exn_t *);
wasm_exn_t *cwasm_trap_exn(const wasm_trap_t *); /* borrowed, or null */
bool cwasm_trap_is_stack_overflow(const wasm_trap_t *);

wasm_memorytype_t *cwasm_memorytype_new_shared(const wasm_limits_t *);
bool cwasm_memorytype_is_shared(const wasm_memorytype_t *);
bool cwasm_memory_is_shared(const wasm_memory_t *);
/* The pages it had, or -1: right also when another thread grows it at the same time */
int32_t cwasm_memory_grow(wasm_memory_t *, uint32_t pages);
/* The same shared memory for another store, on another thread */
typedef struct wasm_shared_memory_t wasm_shared_memory_t;
wasm_shared_memory_t *cwasm_memory_share(const wasm_memory_t *);
wasm_memory_t *cwasm_memory_obtain(wasm_store_t *, const wasm_shared_memory_t *);
void cwasm_shared_memory_delete(wasm_shared_memory_t *);
/* Where the bytes of shared memories come from, if something else has a part in them: `make` gives zeros, 8-byte aligned, with one owner; `keep` adds an owner
 * and `end` takes one away; `room` is the size that `make` was asked for, or 0 for bytes that are not from it. All stores together have one such place. */
typedef struct cwasm_bytes_t { void *(*make)(size_t); void (*keep)(void *); void (*end)(void *); size_t (*room)(void *); } cwasm_bytes_t;
void cwasm_shared_bytes(const cwasm_bytes_t *);
/* The shared memory whose bytes these are, also if no store has it any more; null if they are not a shared memory's, or `pages` are more than its room */
wasm_memory_t *cwasm_memory_over(wasm_store_t *, void *bytes, uint32_t pages, uint32_t most);
/* A module's bytes, as long as it is there */
void cwasm_module_bytes(const wasm_module_t *, wasm_byte_vec_t *borrowed);
/* Changes whenever a memory of the store has grown, and so may lie elsewhere */
uint32_t cwasm_growths(const wasm_store_t *);

uint32_t cwasm_func_index(const wasm_func_t *); /* in its module; the JavaScript name of an exported function */
void *cwasm_func_host_env(const wasm_func_t *); /* the `env` of one made with a callback, else null */
/* The bytes of every custom section with this name, borrowed from the module; gives how many there are */
size_t cwasm_module_custom_sections(const wasm_module_t *, const char *name, size_t name_size, wasm_byte_vec_t *out, size_t room);
/* A call with arguments and results in memory: 8 bytes each, 16 for a vector; references as numbers, and something else must keep those */
wasm_trap_t *cwasm_func_call_raw(const wasm_func_t *, void *values);
#ifdef __cplusplus
}
#endif
#endif
