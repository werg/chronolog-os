/* SPDX-License-Identifier: MIT */
/* libffi's call API for wasm32-wasip1: see ffi.h for what it lowers and what it refuses. */
#include "ffi.h"
#include "ffi_wasm.h"

#include <stdint.h>
#include <string.h>

ffi_type ffi_type_void = {1, 1, FFI_TYPE_VOID, NULL};
ffi_type ffi_type_uint8 = {1, 1, FFI_TYPE_UINT8, NULL};
ffi_type ffi_type_sint8 = {1, 1, FFI_TYPE_SINT8, NULL};
ffi_type ffi_type_uint16 = {2, 2, FFI_TYPE_UINT16, NULL};
ffi_type ffi_type_sint16 = {2, 2, FFI_TYPE_SINT16, NULL};
ffi_type ffi_type_uint32 = {4, 4, FFI_TYPE_UINT32, NULL};
ffi_type ffi_type_sint32 = {4, 4, FFI_TYPE_SINT32, NULL};
ffi_type ffi_type_uint64 = {8, 8, FFI_TYPE_UINT64, NULL};
ffi_type ffi_type_sint64 = {8, 8, FFI_TYPE_SINT64, NULL};
ffi_type ffi_type_float = {4, 4, FFI_TYPE_FLOAT, NULL};
ffi_type ffi_type_double = {8, 8, FFI_TYPE_DOUBLE, NULL};
ffi_type ffi_type_longdouble = {16, 16, FFI_TYPE_LONGDOUBLE, NULL};
ffi_type ffi_type_pointer = {4, 4, FFI_TYPE_POINTER, NULL};

#define FLAG_VARIADIC 1u
#define FLAG_SRET 2u

static size_t align_up(size_t n, size_t a) { return a > 1 ? (n + a - 1) / a * a : n; }

static const ffi_wasm_thunk *thunk_for(unsigned long long signature) {
  size_t lo = 0, hi = ffi_wasm_thunk_count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (ffi_wasm_thunks[mid].signature < signature) lo = mid + 1;
    else hi = mid;
  }
  return lo < ffi_wasm_thunk_count && ffi_wasm_thunks[lo].signature == signature ? &ffi_wasm_thunks[lo] : NULL;
}

/* Checks a type and, as libffi does, lays out a struct whose size is still 0 from its elements. */
static ffi_status init_type(ffi_type *t, int depth) {
  if (t == NULL || depth > 64) return FFI_BAD_TYPEDEF;
  if (t->type == FFI_TYPE_STRUCT) {
    if (t->elements == NULL) return FFI_BAD_TYPEDEF;
    size_t size = 0;
    unsigned short align = 1;
    for (ffi_type **e = t->elements; *e != NULL; e++) {
      ffi_status s = init_type(*e, depth + 1);
      if (s != FFI_OK) return s;
      if ((*e)->type == FFI_TYPE_VOID) return FFI_BAD_TYPEDEF;
      size = align_up(size, (*e)->alignment) + (*e)->size;
      if ((*e)->alignment > align) align = (*e)->alignment;
    }
    if (t->size == 0) {
      t->size = align_up(size, align);
      t->alignment = align;
    }
    return t->alignment == 0 ? FFI_BAD_TYPEDEF : FFI_OK;
  }
  if (t->type == FFI_TYPE_COMPLEX || t->type > FFI_TYPE_POINTER) return FFI_BAD_TYPEDEF;
  return FFI_OK;
}

static int is_empty(const ffi_type *t) { return t->type == FFI_TYPE_STRUCT && t->size == 0; }

/* What clang passes a struct or union as when it has one element (recursively) of its own size; NULL otherwise. */
static const ffi_type *single(const ffi_type *t) {
  while (t->type == FFI_TYPE_STRUCT) {
    const ffi_type *found = NULL;
    for (ffi_type **e = t->elements; *e != NULL; e++) {
      if (is_empty(*e)) continue;
      if (found != NULL) return NULL;
      found = *e;
    }
    if (found == NULL || found->size != t->size) return NULL;
    t = found;
  }
  return t;
}

/* The wasm value type of a scalar, or FFI_WASM_VOID for one that is not a single value. */
static int value_type(const ffi_type *t) {
  switch (t->type) {
  case FFI_TYPE_INT: case FFI_TYPE_UINT8: case FFI_TYPE_SINT8: case FFI_TYPE_UINT16: case FFI_TYPE_SINT16:
  case FFI_TYPE_UINT32: case FFI_TYPE_SINT32: case FFI_TYPE_POINTER:
    return FFI_WASM_I32;
  case FFI_TYPE_UINT64: case FFI_TYPE_SINT64:
    return FFI_WASM_I64;
  case FFI_TYPE_FLOAT:
    return FFI_WASM_F32;
  case FFI_TYPE_DOUBLE:
    return FFI_WASM_F64;
  default:
    return FFI_WASM_VOID;
  }
}

/* How one variable argument sits in the buffer. */
enum { VA_SKIP, VA_POINTER, VA_INT, VA_DOUBLE, VA_BYTES };
typedef struct { int kind; size_t size, align; const ffi_type *leaf; } va_slot;

static int va_layout(const ffi_type *t, va_slot *out) {
  out->leaf = t;
  if (t->type == FFI_TYPE_VOID) return 0;
  if (is_empty(t)) { out->kind = VA_SKIP; out->size = 0; out->align = 1; return 1; }
  const ffi_type *s = t->type == FFI_TYPE_STRUCT ? single(t) : t;
  if (s == NULL) { out->kind = VA_POINTER; out->size = 4; out->align = 4; return 1; }
  out->leaf = s;
  if (t->type == FFI_TYPE_STRUCT || s->type == FFI_TYPE_LONGDOUBLE) {
    /* A one-element struct is not promoted; it sits as its element. */
    if (s->type != FFI_TYPE_LONGDOUBLE && value_type(s) == FFI_WASM_VOID) return 0;
    out->kind = VA_BYTES; out->size = s->size; out->align = s->alignment < 4 ? 4 : s->alignment;
    return 1;
  }
  switch (value_type(s)) {
  case FFI_WASM_I32: out->kind = VA_INT; out->size = 4; out->align = 4; return 1;  /* promoted to int */
  case FFI_WASM_F32: out->kind = VA_DOUBLE; out->size = 8; out->align = 8; return 1;  /* promoted to double */
  case FFI_WASM_I64: case FFI_WASM_F64: out->kind = VA_BYTES; out->size = 8; out->align = 8; return 1;
  default: return 0;
  }
}

static ffi_status prep(ffi_cif *cif, ffi_abi abi, unsigned nfixed, unsigned ntotal, ffi_type *rtype,
                       ffi_type **atypes, int variadic) {
  if (cif == NULL || rtype == NULL) return FFI_BAD_TYPEDEF;
  if (abi != FFI_WASM32) return FFI_BAD_ABI;
  if (nfixed > ntotal || (ntotal > 0 && atypes == NULL)) return FFI_BAD_TYPEDEF;
  if (rtype->type != FFI_TYPE_VOID && init_type(rtype, 0) != FFI_OK) return FFI_BAD_TYPEDEF;
  for (unsigned i = 0; i < ntotal; i++) {
    if (init_type(atypes[i], 0) != FFI_OK || atypes[i]->type == FFI_TYPE_VOID) return FFI_BAD_TYPEDEF;
  }
  unsigned long long signature = 0;
  unsigned n = 0, flags = variadic ? FLAG_VARIADIC : 0;
#define PUSH(v) do { \
    if (n >= FFI_WASM_MAX_PARAMS) return FFI_BAD_TYPEDEF; \
    signature |= (unsigned long long)((v) - 1) << (8 + 2 * n); \
    n++; \
  } while (0)
  int result = FFI_WASM_VOID;
  if (rtype->type != FFI_TYPE_VOID && !is_empty(rtype)) {
    const ffi_type *s = rtype->type == FFI_TYPE_STRUCT ? single(rtype) : rtype;
    if (s != NULL && s->type != FFI_TYPE_LONGDOUBLE) {
      result = value_type(s);
      if (result == FFI_WASM_VOID) return FFI_BAD_TYPEDEF;
    } else {
      flags |= FLAG_SRET;
      PUSH(FFI_WASM_I32);
    }
  }
  for (unsigned i = 0; i < nfixed; i++) {
    const ffi_type *t = atypes[i];
    if (is_empty(t)) continue;
    const ffi_type *s = t->type == FFI_TYPE_STRUCT ? single(t) : t;
    if (s == NULL) {
      PUSH(FFI_WASM_I32);  /* by pointer to a copy */
    } else if (s->type == FFI_TYPE_LONGDOUBLE) {
      PUSH(FFI_WASM_I64);
      PUSH(FFI_WASM_I64);
    } else {
      int v = value_type(s);
      if (v == FFI_WASM_VOID) return FFI_BAD_TYPEDEF;
      PUSH(v);
    }
  }
  size_t bytes = 0;
  if (variadic) {
    for (unsigned i = nfixed; i < ntotal; i++) {
      va_slot slot;
      if (!va_layout(atypes[i], &slot)) return FFI_BAD_TYPEDEF;
      if (slot.kind == VA_SKIP) continue;
      bytes = align_up(bytes, slot.align) + slot.size;
    }
    PUSH(FFI_WASM_I32);  /* the buffer */
  }
#undef PUSH
  signature |= (unsigned long long)result | ((unsigned long long)n << 3);
  if (thunk_for(signature) == NULL) return FFI_BAD_TYPEDEF;
  cif->abi = abi;
  cif->nargs = ntotal;
  cif->arg_types = atypes;
  cif->rtype = rtype;
  cif->bytes = (unsigned)bytes;
  cif->flags = flags;
  cif->nfixedargs = nfixed;
  cif->nparams = n;
  cif->wasm_signature = signature;
  return FFI_OK;
}

ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned int nargs, ffi_type *rtype, ffi_type **atypes) {
  return prep(cif, abi, nargs, nargs, rtype, atypes, 0);
}

ffi_status ffi_prep_cif_var(ffi_cif *cif, ffi_abi abi, unsigned int nfixedargs, unsigned int ntotalargs,
                            ffi_type *rtype, ffi_type **atypes) {
  return prep(cif, abi, nfixedargs, ntotalargs, rtype, atypes, 1);
}

static void load(const ffi_type *t, const void *v, ffi_wasm_slot *slot) {
  switch (t->type) {
  case FFI_TYPE_UINT8: slot->i32 = *(const uint8_t *)v; break;
  case FFI_TYPE_SINT8: slot->i32 = *(const int8_t *)v; break;
  case FFI_TYPE_UINT16: slot->i32 = *(const uint16_t *)v; break;
  case FFI_TYPE_SINT16: slot->i32 = *(const int16_t *)v; break;
  case FFI_TYPE_INT: case FFI_TYPE_UINT32: case FFI_TYPE_SINT32: case FFI_TYPE_POINTER:
    memcpy(&slot->i32, v, 4); break;
  case FFI_TYPE_UINT64: case FFI_TYPE_SINT64: memcpy(&slot->i64, v, 8); break;
  case FFI_TYPE_FLOAT: memcpy(&slot->f32, v, 4); break;
  case FFI_TYPE_DOUBLE: memcpy(&slot->f64, v, 8); break;
  default: break;
  }
}

/* A scalar result as libffi returns it: integers narrower than ffi_arg widened to one. */
static void store(const ffi_type *t, const ffi_wasm_slot *r, void *rvalue) {
  switch (t->type) {
  case FFI_TYPE_UINT8: *(ffi_arg *)rvalue = (uint8_t)r->i32; break;
  case FFI_TYPE_SINT8: *(ffi_sarg *)rvalue = (int8_t)r->i32; break;
  case FFI_TYPE_UINT16: *(ffi_arg *)rvalue = (uint16_t)r->i32; break;
  case FFI_TYPE_SINT16: *(ffi_sarg *)rvalue = (int16_t)r->i32; break;
  case FFI_TYPE_INT: case FFI_TYPE_SINT32: *(ffi_sarg *)rvalue = r->i32; break;
  case FFI_TYPE_UINT32: case FFI_TYPE_POINTER: *(ffi_arg *)rvalue = (uint32_t)r->i32; break;
  case FFI_TYPE_UINT64: case FFI_TYPE_SINT64: memcpy(rvalue, &r->i64, 8); break;
  case FFI_TYPE_FLOAT: memcpy(rvalue, &r->f32, 4); break;
  case FFI_TYPE_DOUBLE: memcpy(rvalue, &r->f64, 8); break;
  default: break;
  }
}

void ffi_call(ffi_cif *cif, void (*fn)(void), void *rvalue, void **avalue) {
  const ffi_wasm_thunk *thunk = thunk_for(cif->wasm_signature);
  ffi_wasm_slot params[FFI_WASM_MAX_PARAMS];
  ffi_wasm_slot result;
  unsigned n = 0;
  memset(params, 0, sizeof params);
  memset(&result, 0, sizeof result);
  if (cif->flags & FLAG_SRET) {
    void *out = rvalue != NULL ? rvalue : __builtin_alloca(cif->rtype->size);
    params[n++].i32 = (int32_t)(intptr_t)out;
  }
  for (unsigned i = 0; i < cif->nfixedargs; i++) {
    const ffi_type *t = cif->arg_types[i];
    if (is_empty(t)) continue;
    const ffi_type *s = t->type == FFI_TYPE_STRUCT ? single(t) : t;
    if (s == NULL) {
      /* The callee may change its argument: it gets a copy, as clang's caller makes one. */
      void *copy = __builtin_alloca(t->size);
      memcpy(copy, avalue[i], t->size);
      params[n++].i32 = (int32_t)(intptr_t)copy;
    } else if (s->type == FFI_TYPE_LONGDOUBLE) {
      memcpy(&params[n++].i64, avalue[i], 8);
      memcpy(&params[n++].i64, (const char *)avalue[i] + 8, 8);
    } else {
      load(s, avalue[i], &params[n++]);
    }
  }
  if (cif->flags & FLAG_VARIADIC) {
    char *buffer = __builtin_alloca(cif->bytes > 0 ? cif->bytes : 16);
    size_t at = 0;
    for (unsigned i = cif->nfixedargs; i < cif->nargs; i++) {
      va_slot slot;
      va_layout(cif->arg_types[i], &slot);
      if (slot.kind == VA_SKIP) continue;
      at = align_up(at, slot.align);
      if (slot.kind == VA_POINTER) {
        void *copy = __builtin_alloca(cif->arg_types[i]->size);
        memcpy(copy, avalue[i], cif->arg_types[i]->size);
        int32_t p = (int32_t)(intptr_t)copy;
        memcpy(buffer + at, &p, 4);
      } else if (slot.kind == VA_INT) {
        ffi_wasm_slot v;
        load(slot.leaf, avalue[i], &v);
        memcpy(buffer + at, &v.i32, 4);
      } else if (slot.kind == VA_DOUBLE) {
        double d = *(const float *)avalue[i];
        memcpy(buffer + at, &d, 8);
      } else {
        memcpy(buffer + at, avalue[i], slot.size);
      }
      at += slot.size;
    }
    params[n++].i32 = (int32_t)(intptr_t)buffer;
  }
  thunk->call((void *)fn, params, &result);
  if (rvalue == NULL || (cif->flags & FLAG_SRET) || cif->rtype->type == FFI_TYPE_VOID || is_empty(cif->rtype)) return;
  if (cif->rtype->type == FFI_TYPE_STRUCT) memcpy(rvalue, &result, cif->rtype->size);
  else store(cif->rtype, &result, rvalue);
}

ffi_status ffi_get_struct_offsets(ffi_abi abi, ffi_type *struct_type, size_t *offsets) {
  if (abi != FFI_WASM32) return FFI_BAD_ABI;
  if (struct_type == NULL || struct_type->type != FFI_TYPE_STRUCT) return FFI_BAD_TYPEDEF;
  ffi_status s = init_type(struct_type, 0);
  if (s != FFI_OK) return s;
  size_t at = 0;
  for (ffi_type **e = struct_type->elements; *e != NULL; e++) {
    at = align_up(at, (*e)->alignment);
    if (offsets != NULL) *offsets++ = at;
    at += (*e)->size;
  }
  return FFI_OK;
}

/* WebAssembly makes no code at run time, so there is no closure to give. */
void *ffi_closure_alloc(size_t size, void **code) {
  (void)size;
  if (code != NULL) *code = NULL;
  return NULL;
}

void ffi_closure_free(void *closure) { (void)closure; }

ffi_status ffi_prep_closure_loc(ffi_closure *closure, ffi_cif *cif, void (*fun)(ffi_cif *, void *, void **, void *),
                                void *user_data, void *codeloc) {
  (void)closure; (void)cif; (void)fun; (void)user_data; (void)codeloc;
  return FFI_BAD_ABI;
}

ffi_status ffi_prep_closure(ffi_closure *closure, ffi_cif *cif, void (*fun)(ffi_cif *, void *, void **, void *),
                            void *user_data) {
  return ffi_prep_closure_loc(closure, cif, fun, user_data, NULL);
}
