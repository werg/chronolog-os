/* SPDX-License-Identifier: MIT */
/*
 * libffi for wasm32-wasip1: the call half of libffi's API (ffi_prep_cif, ffi_prep_cif_var,
 * ffi_call), for CPython's _ctypes. WebAssembly calls a function pointer with call_indirect, which
 * traps unless the signature matches exactly, so ffi_call lowers a call interface to the wasm
 * signature clang gives the same C function (the wasm32 C ABI) and calls it through a thunk of
 * that signature, one per supported signature (dispatch.c, from gen-dispatch.py):
 *
 *   - up to 4 parameters of any wasm type (i32, i64, f32, f64), up to 6 of i32 and f64, or up to
 *     16 of i32, returning nothing or any one wasm type; or a result's pointer (sret, below) and
 *     up to 4 of any type. Parameters are counted as lowered: a long double is two, the variable
 *     arguments' buffer one. ffi_prep_cif refuses any other signature (FFI_BAD_TYPEDEF), so a
 *     call it accepts never traps for its signature.
 *   - a struct or union of one element (recursively, the same size) is passed and returned as
 *     that element; an empty one is left out; any other is passed by pointer to a copy and
 *     returned through a pointer the caller passes first (sret), as clang does.
 *   - long double (binary128) is two i64 parameters, and returned through sret.
 *   - a variadic call passes its variable arguments in a buffer, each aligned to its alignment
 *     (small integers widened to int, float to double, as C promotes them), as one last i32.
 *
 * Closures (C calling back into Python) need code made at run time, which WebAssembly does not
 * have: ffi_closure_alloc returns NULL and ffi_prep_closure_loc refuses (FFI_CLOSURES is 0).
 * Complex types are refused. No threads, no assembly: plain C, deterministic.
 */
#ifndef LIBFFI_H
#define LIBFFI_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FFI_TYPE_VOID       0
#define FFI_TYPE_INT        1
#define FFI_TYPE_FLOAT      2
#define FFI_TYPE_DOUBLE     3
#define FFI_TYPE_LONGDOUBLE 4
#define FFI_TYPE_UINT8      5
#define FFI_TYPE_SINT8      6
#define FFI_TYPE_UINT16     7
#define FFI_TYPE_SINT16     8
#define FFI_TYPE_UINT32     9
#define FFI_TYPE_SINT32     10
#define FFI_TYPE_UINT64     11
#define FFI_TYPE_SINT64     12
#define FFI_TYPE_STRUCT     13
#define FFI_TYPE_POINTER    14
#define FFI_TYPE_COMPLEX    15
#define FFI_TYPE_LAST       FFI_TYPE_COMPLEX

#define FFI_CLOSURES 0
#define FFI_GO_CLOSURES 0
#define FFI_TRAMPOLINE_SIZE 0
#define FFI_NATIVE_RAW_API 0

typedef unsigned long ffi_arg;
typedef signed long ffi_sarg;

typedef enum ffi_abi {
  FFI_FIRST_ABI = 0,
  FFI_WASM32,
  FFI_LAST_ABI,
  FFI_DEFAULT_ABI = FFI_WASM32
} ffi_abi;

typedef struct _ffi_type {
  size_t size;
  unsigned short alignment;
  unsigned short type;
  struct _ffi_type **elements;
} ffi_type;

typedef enum {
  FFI_OK = 0,
  FFI_BAD_TYPEDEF,
  FFI_BAD_ABI,
  FFI_BAD_ARGTYPE
} ffi_status;

typedef struct {
  ffi_abi abi;
  unsigned nargs;
  ffi_type **arg_types;
  ffi_type *rtype;
  unsigned bytes;         /* the variadic buffer's size */
  unsigned flags;
  /* This port's: the wasm signature, and how the call passes what. */
  unsigned nfixedargs;
  unsigned nparams;
  unsigned long long wasm_signature;
} ffi_cif;

extern ffi_type ffi_type_void;
extern ffi_type ffi_type_uint8;
extern ffi_type ffi_type_sint8;
extern ffi_type ffi_type_uint16;
extern ffi_type ffi_type_sint16;
extern ffi_type ffi_type_uint32;
extern ffi_type ffi_type_sint32;
extern ffi_type ffi_type_uint64;
extern ffi_type ffi_type_sint64;
extern ffi_type ffi_type_float;
extern ffi_type ffi_type_double;
extern ffi_type ffi_type_longdouble;
extern ffi_type ffi_type_pointer;

/* wasm32: char 8, short 16, int and long 32, long long 64 bits. */
#define ffi_type_uchar  ffi_type_uint8
#define ffi_type_schar  ffi_type_sint8
#define ffi_type_ushort ffi_type_uint16
#define ffi_type_sshort ffi_type_sint16
#define ffi_type_uint   ffi_type_uint32
#define ffi_type_sint   ffi_type_sint32
#define ffi_type_ulong  ffi_type_uint32
#define ffi_type_slong  ffi_type_sint32

ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned int nargs, ffi_type *rtype, ffi_type **atypes);
ffi_status ffi_prep_cif_var(ffi_cif *cif, ffi_abi abi, unsigned int nfixedargs, unsigned int ntotalargs,
                            ffi_type *rtype, ffi_type **atypes);
void ffi_call(ffi_cif *cif, void (*fn)(void), void *rvalue, void **avalue);
ffi_status ffi_get_struct_offsets(ffi_abi abi, ffi_type *struct_type, size_t *offsets);

#define FFI_FN(f) ((void (*)(void))f)

/* Closures: declared for callers that build them; never available here. */
typedef struct {
  ffi_cif *cif;
  void (*fun)(ffi_cif *, void *, void **, void *);
  void *user_data;
} ffi_closure;

void *ffi_closure_alloc(size_t size, void **code);
void ffi_closure_free(void *closure);
ffi_status ffi_prep_closure_loc(ffi_closure *closure, ffi_cif *cif, void (*fun)(ffi_cif *, void *, void **, void *),
                                void *user_data, void *codeloc);
ffi_status ffi_prep_closure(ffi_closure *closure, ffi_cif *cif, void (*fun)(ffi_cif *, void *, void **, void *),
                            void *user_data);

#ifdef __cplusplus
}
#endif

#endif
