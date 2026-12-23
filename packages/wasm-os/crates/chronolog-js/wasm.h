/* SPDX-License-Identifier: MIT
 * `WebAssembly` for node. A module is checked as the standard says; each function body becomes code over
 * numbered slots, and one loop runs that code without nesting C calls for a call in the module, so
 * Chronolog's limit on call depth never cuts a program short. The WebAssembly 2.0 instructions without
 * SIMD, and no threads or exceptions: a module that uses those is a CompileError.
 * What a module needs is kept until the process ends. lib/webassembly.js is the JavaScript side. */
#include <math.h>
#include <stdarg.h>
#include <stdbool.h>

typedef union { uint32_t i; uint64_t l; float f; double d; } WVal;
enum { W_ANY = 0, W_I = 0x7f, W_L = 0x7e, W_F = 0x7d, W_D = 0x7c, W_FUNC = 0x70, W_EXTERN = 0x6f };
typedef struct { uint8_t *params, *results; uint32_t np, nr; } WType;
typedef struct { uint8_t *data; uint32_t pages, max; JSValue buffer; } WMem;
typedef struct { uint32_t *at, size, max; uint8_t type; } WTable;
typedef struct { WVal v; uint8_t type, mut; } WGlobal;
typedef struct { uint32_t min, max; uint8_t type; } WLimits;
typedef struct { const uint8_t *start, *end; uint32_t *code; uint32_t slots, locals; } WBody;
typedef struct { uint8_t mode, type; bool exprs; uint32_t table, n; const uint8_t *offset, *items; } WElem;
typedef struct { uint8_t mode; uint32_t n; const uint8_t *offset, *bytes; } WData;
typedef struct { char *at; uint32_t n; } WName; /* any UTF-8, zero bytes too */
typedef struct { uint8_t kind; uint32_t at; WName module, name; } WLink;
typedef struct {
    uint8_t *bytes; WType *types; uint32_t ntypes, *funcs, nfuncs, imported_funcs;
    WLimits *tables, mem; uint32_t ntables, nmems, imported_tables, imported_mems;
    struct { uint8_t type, mut; const uint8_t *init; } *globals; uint32_t nglobals, imported_globals;
    WLink *imports, *exports; uint32_t nimports, nexports;
    WElem *elems; uint32_t nelems; WData *datas; uint32_t ndatas, data_count; bool counted; int64_t start; WBody *bodies;
    uint8_t *named; /* the functions something outside the bodies names: `ref.func` may take those */
} WModule;
typedef struct WInst WInst;
typedef struct { WInst *inst; WType *type; uint32_t index; JSValue host; } WFunc;
struct WInst { WModule *m; WFunc **funcs; WTable **tables; WGlobal **globals; WMem *mem; uint8_t *no_elem, *no_data; };

#define W_PAGE 65536u
#define W_SLOTS (512u * 1024)
#define W_FRAMES (48u * 1024)
#define W_NONE 0xffffffffu

/* ---- reading a module ---- */
static char w_error[256];
static void w_bad(const char *format, ...) {
    if (*w_error) return;
    va_list args; va_start(args, format); vsnprintf(w_error, sizeof w_error, format, args); va_end(args);
}
static void *w_new(size_t n, size_t size) {
    void *p = calloc(n ? n : 1, size);
    if (!p) { fputs("node: out of memory\n", stderr); exit(134); }
    return p;
}
typedef struct { const uint8_t *p, *end; } WRead;
static uint8_t w_u8(WRead *r) { if (r->p < r->end) return *r->p++; w_bad("unexpected end"); return 0; }
static uint64_t w_leb(WRead *r, int bits, bool sign) {
    uint64_t out = 0; int shift = 0;
    for (;;) {
        uint8_t b = w_u8(r);
        out |= shift < 64 ? (uint64_t)(b & 0x7f) << shift : 0; shift += 7;
        if (!(b & 0x80)) {
            if (shift > bits) { /* the last byte holds no bits past the number's own */
                int used = bits - (shift - 7); uint8_t rest = (b & 0x7f) >> (sign ? used - 1 : used);
                if (rest && !(sign && rest == (0x7f >> (used - 1)))) w_bad("invalid integer");
            }
            if (sign && shift < 64 && (b & 0x40)) out |= ~(uint64_t)0 << shift;
            return out;
        }
        if (shift >= bits) { w_bad("invalid integer"); return 0; }
    }
}
static uint32_t w_u32(WRead *r) { return (uint32_t)w_leb(r, 32, false); }
/* A count of things that take at least one byte each */
static uint32_t w_count(WRead *r) { uint32_t n = w_u32(r); if (n > (size_t)(r->end - r->p)) { w_bad("length out of bounds"); return 0; } return n; }
static uint8_t w_type(WRead *r) {
    uint8_t t = w_u8(r);
    if (t == 0x7b) w_bad("SIMD is not in this sandbox's WebAssembly");
    else if (!((t >= W_D && t <= W_I) || t == W_FUNC || t == W_EXTERN)) w_bad("invalid value type 0x%x", t);
    return t;
}
static WName w_name(WRead *r) {
    uint32_t n = w_count(r); char *s = w_new(n + 1, 1);
    if (!*w_error) { memcpy(s, r->p, n); r->p += n; }
    for (uint32_t i = 0; i < n;) {
        uint8_t b = (uint8_t)s[i++]; uint32_t more = b < 0x80 ? 0 : b >= 0xc2 && b < 0xe0 ? 1 : b >= 0xe0 && b < 0xf0 ? 2 : b >= 0xf0 && b < 0xf5 ? 3 : W_NONE, code = more > 3 ? 0 : b & (0x7f >> (more + (more > 0)));
        if (more == W_NONE || more > n - i) { w_bad("invalid UTF-8 string"); break; }
        for (uint32_t j = 0; j < more; j++) { uint8_t c = (uint8_t)s[i++]; if ((c & 0xc0) != 0x80) w_bad("invalid UTF-8 string"); code = code << 6 | (c & 0x3f); }
        if ((more == 2 && (code < 0x800 || (code >= 0xd800 && code < 0xe000))) || (more == 3 && (code < 0x10000 || code > 0x10ffff))) w_bad("invalid UTF-8 string");
    }
    return (WName){s, n};
}
static WLimits w_limits(WRead *r, uint32_t most, const char *what) {
    uint8_t flag = w_u8(r); WLimits l = {0, W_NONE, 0};
    if (flag > 1) w_bad("%s", flag == 3 ? "shared memory is not in this sandbox's WebAssembly" : "invalid limits");
    l.min = w_u32(r); if (flag & 1) l.max = w_u32(r);
    if (l.min > most || (flag & 1 && (l.max < l.min || (most == 65536 && l.max > most)))) w_bad("%s size out of range", what);
    return l;
}
/* An initial value: checked when `inst` is not there yet, computed when it is. */
static WVal w_const(WRead *r, WModule *m, uint8_t type, WInst *inst) {
    WVal st[16] = {{0}}; uint8_t ty[16] = {0}; int n = 0;
    while (!*w_error) {
        uint8_t op = w_u8(r);
        if (op == 0x0b) break;
        if (n >= 15) { w_bad("constant expression too deep"); break; }
        WVal v = {0}; v.l = 0;
        switch (op) {
        case 0x41: v.i = (uint32_t)w_leb(r, 32, true); st[n] = v; ty[n++] = W_I; break;
        case 0x42: v.l = w_leb(r, 64, true); st[n] = v; ty[n++] = W_L; break;
        case 0x43: for (int i = 0; i < 4; i++) v.i |= (uint32_t)w_u8(r) << 8 * i; st[n] = v; ty[n++] = W_F; break;
        case 0x44: for (int i = 0; i < 8; i++) v.l |= (uint64_t)w_u8(r) << 8 * i; st[n] = v; ty[n++] = W_D; break;
        case 0x23: { uint32_t g = w_u32(r); if (g >= m->nglobals || m->globals[g].mut) { w_bad("invalid global in a constant expression"); break; }
            if (inst) v = inst->globals[g]->v; st[n] = v; ty[n++] = m->globals[g].type; break; }
        case 0xd0: st[n] = v; ty[n++] = w_type(r); break;
        case 0xd2: { uint32_t f = w_u32(r); if (f >= m->nfuncs) { w_bad("function index out of range"); break; }
            m->named[f] = 1; if (inst) v.i = (uint32_t)(uintptr_t)inst->funcs[f]; st[n] = v; ty[n++] = W_FUNC; break; }
        case 0x6a: case 0x6b: case 0x6c: case 0x7c: case 0x7d: case 0x7e: {
            uint8_t want = op < 0x70 ? W_I : W_L;
            if (n < 2 || ty[n - 1] != want || ty[n - 2] != want) { w_bad("type mismatch in a constant expression"); break; }
            uint64_t a = st[n - 2].l, b = st[n - 1].l;
            uint64_t out = op == 0x6a || op == 0x7c ? a + b : op == 0x6b || op == 0x7d ? a - b : a * b;
            st[n - 2].l = want == W_I ? (uint32_t)out : out; n--; break; }
        default: w_bad("invalid opcode 0x%x in a constant expression", op);
        }
    }
    if (n != 1 || ty[0] != type) w_bad("type error in a constant expression");
    return st[0];
}

/* ---- the numeric instructions: operand types, result type, opcode, name, what they do ---- */
#define W_ROTL(x, n, w) ((x) << ((n) & (w - 1)) | (x) >> (-(n) & (w - 1)))
#define W_BINARY(X) \
 X(I,I,I,0x46,eq, r = a == b) X(I,I,I,0x47,ne, r = a != b) X(I,I,I,0x48,lts, r = (int32_t)a < (int32_t)b) X(I,I,I,0x49,ltu, r = a < b) \
 X(I,I,I,0x4a,gts, r = (int32_t)a > (int32_t)b) X(I,I,I,0x4b,gtu, r = a > b) X(I,I,I,0x4c,les, r = (int32_t)a <= (int32_t)b) X(I,I,I,0x4d,leu, r = a <= b) \
 X(I,I,I,0x4e,ges, r = (int32_t)a >= (int32_t)b) X(I,I,I,0x4f,geu, r = a >= b) \
 X(L,L,I,0x51,leq, r = a == b) X(L,L,I,0x52,lne, r = a != b) X(L,L,I,0x53,llts, r = (int64_t)a < (int64_t)b) X(L,L,I,0x54,lltu, r = a < b) \
 X(L,L,I,0x55,lgts, r = (int64_t)a > (int64_t)b) X(L,L,I,0x56,lgtu, r = a > b) X(L,L,I,0x57,lles, r = (int64_t)a <= (int64_t)b) X(L,L,I,0x58,lleu, r = a <= b) \
 X(L,L,I,0x59,lges, r = (int64_t)a >= (int64_t)b) X(L,L,I,0x5a,lgeu, r = a >= b) \
 X(F,F,I,0x5b,feq, r = a == b) X(F,F,I,0x5c,fne, r = a != b) X(F,F,I,0x5d,flt, r = a < b) X(F,F,I,0x5e,fgt, r = a > b) X(F,F,I,0x5f,fle, r = a <= b) X(F,F,I,0x60,fge, r = a >= b) \
 X(D,D,I,0x61,deq, r = a == b) X(D,D,I,0x62,dne, r = a != b) X(D,D,I,0x63,dlt, r = a < b) X(D,D,I,0x64,dgt, r = a > b) X(D,D,I,0x65,dle, r = a <= b) X(D,D,I,0x66,dge, r = a >= b) \
 X(I,I,I,0x6a,add, r = a + b) X(I,I,I,0x6b,sub, r = a - b) X(I,I,I,0x6c,mul, r = a * b) \
 X(I,I,I,0x6d,divs, if (!b) TRAP("divide by zero"); if (a == 0x80000000u && b == 0xffffffffu) TRAP("divide result unrepresentable"); r = (uint32_t)((int32_t)a / (int32_t)b)) \
 X(I,I,I,0x6e,divu, if (!b) TRAP("divide by zero"); r = a / b) \
 X(I,I,I,0x6f,rems, if (!b) TRAP("remainder by zero"); r = b == 0xffffffffu ? 0 : (uint32_t)((int32_t)a % (int32_t)b)) \
 X(I,I,I,0x70,remu, if (!b) TRAP("remainder by zero"); r = a % b) \
 X(I,I,I,0x71,and, r = a & b) X(I,I,I,0x72,or, r = a | b) X(I,I,I,0x73,xor, r = a ^ b) X(I,I,I,0x74,shl, r = a << (b & 31)) \
 X(I,I,I,0x75,shrs, r = (uint32_t)((int32_t)a >> (b & 31))) X(I,I,I,0x76,shru, r = a >> (b & 31)) X(I,I,I,0x77,rotl, r = W_ROTL(a, b, 32)) X(I,I,I,0x78,rotr, r = W_ROTL(a, -b, 32)) \
 X(L,L,L,0x7c,ladd, r = a + b) X(L,L,L,0x7d,lsub, r = a - b) X(L,L,L,0x7e,lmul, r = a * b) \
 X(L,L,L,0x7f,ldivs, if (!b) TRAP("divide by zero"); if (a == (uint64_t)1 << 63 && b == ~(uint64_t)0) TRAP("divide result unrepresentable"); r = (uint64_t)((int64_t)a / (int64_t)b)) \
 X(L,L,L,0x80,ldivu, if (!b) TRAP("divide by zero"); r = a / b) \
 X(L,L,L,0x81,lrems, if (!b) TRAP("remainder by zero"); r = b == ~(uint64_t)0 ? 0 : (uint64_t)((int64_t)a % (int64_t)b)) \
 X(L,L,L,0x82,lremu, if (!b) TRAP("remainder by zero"); r = a % b) \
 X(L,L,L,0x83,land, r = a & b) X(L,L,L,0x84,lor, r = a | b) X(L,L,L,0x85,lxor, r = a ^ b) X(L,L,L,0x86,lshl, r = a << (b & 63)) \
 X(L,L,L,0x87,lshrs, r = (uint64_t)((int64_t)a >> (b & 63))) X(L,L,L,0x88,lshru, r = a >> (b & 63)) X(L,L,L,0x89,lrotl, r = W_ROTL(a, b, 64)) X(L,L,L,0x8a,lrotr, r = W_ROTL(a, -b, 64)) \
 X(F,F,F,0x92,fadd, r = a + b) X(F,F,F,0x93,fsub, r = a - b) X(F,F,F,0x94,fmul, r = a * b) X(F,F,F,0x95,fdiv, r = a / b) \
 X(F,F,F,0x96,fmin, r = __builtin_wasm_min_f32(a, b)) X(F,F,F,0x97,fmax, r = __builtin_wasm_max_f32(a, b)) X(F,F,F,0x98,fcopysign, r = __builtin_copysignf(a, b)) \
 X(D,D,D,0xa0,dadd, r = a + b) X(D,D,D,0xa1,dsub, r = a - b) X(D,D,D,0xa2,dmul, r = a * b) X(D,D,D,0xa3,ddiv, r = a / b) \
 X(D,D,D,0xa4,dmin, r = __builtin_wasm_min_f64(a, b)) X(D,D,D,0xa5,dmax, r = __builtin_wasm_max_f64(a, b)) X(D,D,D,0xa6,dcopysign, r = __builtin_copysign(a, b))
#define W_TRUNC(low, high, T) if (a != a || !(a > low && a < high)) TRAP("float unrepresentable in integer range"); r = T a
#define W_SAT(low, high, least, most, T) r = a != a ? 0 : a <= low ? least : a >= high ? most : T a
/* Those from 0x100 on have the prefix 0xfc */
#define W_UNARY(X) \
 X(I,I,0x45,eqz, r = !a) X(L,I,0x50,leqz, r = !a) \
 X(I,I,0x67,clz, r = a ? (uint32_t)__builtin_clz(a) : 32) X(I,I,0x68,ctz, r = a ? (uint32_t)__builtin_ctz(a) : 32) X(I,I,0x69,popcnt, r = (uint32_t)__builtin_popcount(a)) \
 X(L,L,0x79,lclz, r = a ? (uint64_t)__builtin_clzll(a) : 64) X(L,L,0x7a,lctz, r = a ? (uint64_t)__builtin_ctzll(a) : 64) X(L,L,0x7b,lpopcnt, r = (uint64_t)__builtin_popcountll(a)) \
 X(F,F,0x8b,fabs_, r = __builtin_fabsf(a)) X(F,F,0x8c,fneg, r = -a) X(F,F,0x8d,fceil, r = __builtin_ceilf(a)) X(F,F,0x8e,ffloor, r = __builtin_floorf(a)) \
 X(F,F,0x8f,ftrunc, r = __builtin_truncf(a)) X(F,F,0x90,fnearest, r = __builtin_nearbyintf(a)) X(F,F,0x91,fsqrt, r = __builtin_sqrtf(a)) \
 X(D,D,0x99,dabs, r = __builtin_fabs(a)) X(D,D,0x9a,dneg, r = -a) X(D,D,0x9b,dceil, r = __builtin_ceil(a)) X(D,D,0x9c,dfloor, r = __builtin_floor(a)) \
 X(D,D,0x9d,dtrunc, r = __builtin_trunc(a)) X(D,D,0x9e,dnearest, r = __builtin_nearbyint(a)) X(D,D,0x9f,dsqrt, r = __builtin_sqrt(a)) \
 X(L,I,0xa7,wrap, r = (uint32_t)a) \
 X(F,I,0xa8,iftrs, W_TRUNC(-2147483904.0f, 2147483648.0f, (uint32_t)(int32_t))) X(F,I,0xa9,iftru, W_TRUNC(-1.0f, 4294967296.0f, (uint32_t))) \
 X(D,I,0xaa,idtrs, W_TRUNC(-2147483649.0, 2147483648.0, (uint32_t)(int32_t))) X(D,I,0xab,idtru, W_TRUNC(-1.0, 4294967296.0, (uint32_t))) \
 X(I,L,0xac,exts, r = (uint64_t)(int64_t)(int32_t)a) X(I,L,0xad,extu, r = a) \
 X(F,L,0xae,lftrs, W_TRUNC(-9223373136366403584.0f, 9223372036854775808.0f, (uint64_t)(int64_t))) X(F,L,0xaf,lftru, W_TRUNC(-1.0f, 18446744073709551616.0f, (uint64_t))) \
 X(D,L,0xb0,ldtrs, W_TRUNC(-9223372036854777856.0, 9223372036854775808.0, (uint64_t)(int64_t))) X(D,L,0xb1,ldtru, W_TRUNC(-1.0, 18446744073709551616.0, (uint64_t))) \
 X(I,F,0xb2,fis, r = (float)(int32_t)a) X(I,F,0xb3,fiu, r = (float)a) X(L,F,0xb4,fls, r = (float)(int64_t)a) X(L,F,0xb5,flu, r = (float)a) X(D,F,0xb6,demote, r = (float)a) \
 X(I,D,0xb7,dis, r = (double)(int32_t)a) X(I,D,0xb8,diu, r = (double)a) X(L,D,0xb9,dls, r = (double)(int64_t)a) X(L,D,0xba,dlu, r = (double)a) X(F,D,0xbb,promote, r = (double)a) \
 X(I,I,0xc0,ext8, r = (uint32_t)(int32_t)(int8_t)a) X(I,I,0xc1,ext16, r = (uint32_t)(int32_t)(int16_t)a) \
 X(L,L,0xc2,lext8, r = (uint64_t)(int64_t)(int8_t)a) X(L,L,0xc3,lext16, r = (uint64_t)(int64_t)(int16_t)a) X(L,L,0xc4,lext32, r = (uint64_t)(int64_t)(int32_t)a) \
 X(F,I,0x100,sifs, W_SAT(-2147483648.0f, 2147483648.0f, 0x80000000u, 0x7fffffffu, (uint32_t)(int32_t))) X(F,I,0x101,sifu, W_SAT(0.0f, 4294967296.0f, 0u, 0xffffffffu, (uint32_t))) \
 X(D,I,0x102,sids, W_SAT(-2147483648.0, 2147483648.0, 0x80000000u, 0x7fffffffu, (uint32_t)(int32_t))) X(D,I,0x103,sidu, W_SAT(0.0, 4294967296.0, 0u, 0xffffffffu, (uint32_t))) \
 X(F,L,0x104,slfs, W_SAT(-9223372036854775808.0f, 9223372036854775808.0f, (uint64_t)1 << 63, ~(uint64_t)0 >> 1, (uint64_t)(int64_t))) X(F,L,0x105,slfu, W_SAT(0.0f, 18446744073709551616.0f, (uint64_t)0, ~(uint64_t)0, (uint64_t))) \
 X(D,L,0x106,slds, W_SAT(-9223372036854775808.0, 9223372036854775808.0, (uint64_t)1 << 63, ~(uint64_t)0 >> 1, (uint64_t)(int64_t))) X(D,L,0x107,sldu, W_SAT(0.0, 18446744073709551616.0, (uint64_t)0, ~(uint64_t)0, (uint64_t)))
/* Result type, opcode, C type in memory */
#define W_LOADS(X) X(I,0x28,uint32_t) X(L,0x29,uint64_t) X(F,0x2a,uint32_t) X(D,0x2b,uint64_t) X(I,0x2c,int8_t) X(I,0x2d,uint8_t) X(I,0x2e,int16_t) X(I,0x2f,uint16_t) \
 X(L,0x30,int8_t) X(L,0x31,uint8_t) X(L,0x32,int16_t) X(L,0x33,uint16_t) X(L,0x34,int32_t) X(L,0x35,uint32_t)
#define W_STORES(X) X(I,0x36,uint32_t) X(L,0x37,uint64_t) X(F,0x38,uint32_t) X(D,0x39,uint64_t) X(I,0x3a,uint8_t) X(I,0x3b,uint16_t) X(L,0x3c,uint8_t) X(L,0x3d,uint16_t) X(L,0x3e,uint32_t)

enum {
    O_CONST, O_LCONST, O_COPY, O_BR, O_BRZ, O_BRNZ, O_TABLE, O_RET0, O_RET1, O_RETN, O_CALL, O_CALLI, O_UNREACHABLE, O_SELECT,
    O_GGET, O_GSET, O_MSIZE, O_MGROW, O_MINIT, O_DDROP, O_MCOPY, O_MFILL, O_TGET, O_TSET, O_TINIT, O_EDROP, O_TCOPY, O_TGROW, O_TSIZE, O_TFILL, O_RFUNC, O_RNULL,
#define X(ta, tb, tr, op, name, ...) O_##name, O_##name##_k,
    W_BINARY(X)
#undef X
#define X(ta, tr, op, name, ...) O_##name,
    W_UNARY(X)
#undef X
#define X(t, op, c) O_load_##op,
    W_LOADS(X)
#undef X
#define X(t, op, c) O_store_##op,
    W_STORES(X)
#undef X
};
typedef struct { uint8_t a, b, r; uint16_t op; uint8_t size; } WOp;
static const WOp W_OPS[0x108] = {
#define X(ta, tb, tr, code, name, ...) [code] = {W_##ta, W_##tb, W_##tr, O_##name, 0},
    W_BINARY(X)
#undef X
#define X(ta, tr, code, name, ...) [code] = {W_##ta, 0, W_##tr, O_##name, 0},
    W_UNARY(X)
#undef X
#define X(t, code, c) [code] = {W_I, 0, W_##t, O_load_##code, sizeof(c)},
    W_LOADS(X)
#undef X
#define X(t, code, c) [code] = {W_I, W_##t, 0, O_store_##code, sizeof(c)},
    W_STORES(X)
#undef X
};

/* ---- one function: checked, and its code made ---- */
/* Where an operand is: in its own slot (`home`), still in a local, or a constant nobody wrote down yet */
typedef struct { uint8_t type, kind; uint32_t home, local; uint64_t value; } WOperand;
enum { K_HOME, K_LOCAL, K_CONST };
typedef struct { uint8_t op; bool unreachable, dead; uint8_t *in, *out; uint32_t nin, nout, height, pc, patch, other; } WBlock;
typedef struct {
    WRead r; WModule *m; WType *type; uint8_t *local; uint32_t nlocals;
    WOperand *st; uint32_t n, cap, most; WBlock *ct; uint32_t cn, ccap;
    uint32_t *code, nc, codecap, last; bool dead;
} WComp;

static void w_emit(WComp *c, uint32_t word) {
    if (c->dead) return;
    if (c->nc == c->codecap) { c->codecap = c->codecap ? c->codecap * 2 : 256; c->code = realloc(c->code, c->codecap * 4); if (!c->code) w_new(SIZE_MAX, 1); }
    c->code[c->nc++] = word;
}
#define W_E(...) do { const uint32_t words[] = {__VA_ARGS__}; for (size_t wi = 0; wi < sizeof words / 4; wi++) w_emit(c, words[wi]); c->last = 0; } while (0)
/* An instruction that writes slot words[1]: a `local.set` right after it can write the local there instead */
#define W_ED(...) do { uint32_t at = c->nc + 1; W_E(__VA_ARGS__); if (!c->dead) c->last = at; } while (0)

static WOperand *w_push(WComp *c, uint8_t type) {
    if (c->n == c->cap) { c->cap = c->cap ? c->cap * 2 : 64; c->st = realloc(c->st, c->cap * sizeof *c->st); if (!c->st) w_new(SIZE_MAX, 1); }
    c->st[c->n] = (WOperand){type, K_HOME, c->nlocals + c->n, 0, 0};
    if (++c->n > c->most) c->most = c->n;
    return &c->st[c->n - 1];
}
static WOperand w_pop(WComp *c, uint8_t want) {
    WBlock *b = &c->ct[c->cn - 1];
    if (c->n <= b->height) {
        if (!b->unreachable) w_bad("not enough arguments on the stack");
        return (WOperand){want, K_HOME, c->nlocals + c->n, 0, 0};
    }
    WOperand o = c->st[--c->n];
    if (want && o.type && o.type != want) w_bad("type mismatch: expected type 0x%x, found 0x%x", want, o.type);
    if (!o.type) o.type = want;
    return o;
}
static void w_settle(WComp *c, WOperand *o, uint32_t to) {
    if (o->kind == K_LOCAL) W_ED(O_COPY, to, o->local);
    else if (o->kind == K_CONST) { if (o->value >> 32) W_ED(O_LCONST, to, (uint32_t)o->value, (uint32_t)(o->value >> 32)); else W_ED(O_CONST, to, (uint32_t)o->value); }
    else if (o->home != to) W_ED(O_COPY, to, o->home);
}
static uint32_t w_slot(WComp *c, WOperand o) {
    if (o.kind == K_LOCAL) return o.local;
    if (o.kind == K_CONST) w_settle(c, &o, o.home);
    return o.home;
}
static void w_settle_top(WComp *c, uint32_t count) {
    for (uint32_t i = count > c->n ? 0 : c->n - count; i < c->n; i++) if (c->st[i].kind != K_HOME) { w_settle(c, &c->st[i], c->st[i].home); c->st[i].kind = K_HOME; }
}
static void w_begin(WComp *c, uint8_t op, uint8_t *in, uint32_t nin, uint8_t *out, uint32_t nout) {
    if (c->cn == c->ccap) { c->ccap = c->ccap ? c->ccap * 2 : 16; c->ct = realloc(c->ct, c->ccap * sizeof *c->ct); if (!c->ct) w_new(SIZE_MAX, 1); }
    for (uint32_t i = nin; i-- > 0;) w_pop(c, in[i]);
    c->ct[c->cn++] = (WBlock){op, false, c->dead, in, out, nin, nout, c->n, c->nc, 0, 0};
    for (uint32_t i = 0; i < nin; i++) w_push(c, in[i]);
}
static void w_never(WComp *c) { WBlock *b = &c->ct[c->cn - 1]; c->n = b->height; b->unreachable = true; c->dead = true; c->last = 0; }
/* The jump at code word `at` goes to the start of a loop, or to an end not reached yet: those form a list */
static void w_aim(WComp *c, WBlock *b, uint32_t at) { if (c->dead) return; if (b->op == 0x03) c->code[at] = b->pc; else { c->code[at] = b->patch; b->patch = at; } }
static void w_land(WComp *c, uint32_t patch) { while (patch) { uint32_t next = c->code[patch]; c->code[patch] = c->nc; patch = next; } c->last = 0; }
static WBlock *w_label(WComp *c, uint32_t depth) { if (depth < c->cn) return &c->ct[c->cn - 1 - depth]; w_bad("invalid branch depth: %u", depth); return &c->ct[0]; }
/* Whether what a branch takes along is already where its target looks for it */
static bool w_in_place(WComp *c, WBlock *b, uint32_t n) {
    for (uint32_t i = 0; i < n; i++) { WOperand *o = &c->st[c->n - n + i]; if (o->kind != K_HOME || o->home != c->nlocals + b->height + i) return false; }
    return true;
}
/* A branch with the operands on top; they stay on the stack */
static void w_branch(WComp *c, WBlock *b, uint32_t n) {
    if (c->dead) return;
    bool whole = b == c->ct;
    if (whole && n == 1) { uint32_t s = w_slot(c, c->st[c->n - 1]); W_E(O_RET1, s); return; }
    for (uint32_t i = 0; i < n; i++) w_settle(c, &c->st[c->n - n + i], c->nlocals + b->height + i);
    if (whole) { if (n) W_E(O_RETN, n, c->nlocals); else W_E(O_RET0); return; }
    W_E(O_BR, 0); w_aim(c, b, c->nc - 1);
}
/* Checks what a branch to `b` takes along and leaves it on the stack; its number. With `any`, what an
 * unreachable stack gave stays free to be of another type for the next label of a br_table. */
static uint32_t w_takes(WComp *c, WBlock *b, bool any) {
    uint32_t n = b->op == 0x03 ? b->nin : b->nout; uint8_t *t = b->op == 0x03 ? b->in : b->out;
    WOperand *kept = w_new(n, sizeof *kept);
    for (uint32_t i = n; i-- > 0;) {
        bool open = c->n <= c->ct[c->cn - 1].height || !c->st[c->n - 1].type;
        kept[i] = w_pop(c, t[i]); if (open && any) kept[i].type = W_ANY;
    }
    for (uint32_t i = 0; i < n; i++) { WOperand *o = w_push(c, t[i]); uint32_t home = o->home; *o = kept[i]; o->home = home; }
    free(kept);
    return n;
}
static void w_set_local(WComp *c, uint32_t x, WOperand o) {
    bool held = false;
    for (uint32_t i = 0; i < c->n; i++) if (c->st[i].kind == K_LOCAL && c->st[i].local == x) { held = true; break; }
    if (!held && o.kind == K_HOME && c->last && !c->dead && c->code[c->last] == o.home) { c->code[c->last] = x; c->last = 0; return; }
    if (held) {
        /* The new value may be read from a slot written before the old one is put away */
        for (uint32_t i = 0; i < c->n; i++) if (c->st[i].kind == K_LOCAL && c->st[i].local == x) { w_settle(c, &c->st[i], c->st[i].home); c->st[i].kind = K_HOME; }
    }
    if (o.kind == K_LOCAL && o.local == x) return;
    w_settle(c, &o, x); c->last = 0;
}
static void w_block_type(WComp *c, uint8_t **in, uint32_t *nin, uint8_t **out, uint32_t *nout) {
    static uint8_t one[256];
    *nin = *nout = 0; *in = *out = NULL;
    uint8_t b = c->r.p < c->r.end ? *c->r.p : 0;
    if (b == 0x40) { c->r.p++; return; }
    if (b & 0x40 && !(b & 0x80)) { b = w_type(&c->r); one[b] = b; *out = &one[b]; *nout = 1; return; }
    int64_t t = (int64_t)w_leb(&c->r, 33, true);
    if (t < 0 || t >= c->m->ntypes) { w_bad("block type index %lld is not a signature", (long long)t); return; }
    WType *type = &c->m->types[t]; *in = type->params; *nin = type->np; *out = type->results; *nout = type->nr;
}
static void w_call(WComp *c, WType *t) {
    for (uint32_t i = t->np; i-- > 0;) w_pop(c, t->params[i]);
}
static uint8_t w_table_type(WComp *c, uint32_t t) { if (t < c->m->ntables) return c->m->tables[t].type; w_bad("table index %u out of range", t); return 0; }
static void w_needs_memory(WComp *c) { if (!c->m->nmems) w_bad("memory index 0 exceeds number of declared memories (0)"); }

static void w_compile(WModule *m, uint32_t index) {
    WBody *body = &m->bodies[index - m->imported_funcs];
    if (body->code) return;
    WComp comp = {.r = {body->start, body->end}, .m = m, .type = &m->types[m->funcs[index]]}, *c = &comp;
    uint32_t groups = w_count(&c->r); uint64_t total = c->type->np;
    const uint8_t *locals = c->r.p;
    for (uint32_t i = 0; i < groups && !*w_error; i++) { total += w_u32(&c->r); w_type(&c->r); if (total > 50000) w_bad("local count too large"); }
    if (*w_error) return;
    c->local = w_new(total, 1); memcpy(c->local, c->type->params, c->type->np); c->nlocals = c->type->np;
    c->r.p = locals;
    for (uint32_t i = 0; i < groups; i++) { uint32_t n = w_u32(&c->r); uint8_t t = w_type(&c->r); memset(c->local + c->nlocals, t, n); c->nlocals += n; }
    /* Words 0 and 1 are never the target of a patch, so 0 ends a list */
    c->ct = NULL; w_begin(c, 0x02, NULL, 0, c->type->results, c->type->nr);
    WOperand a, b, d;
    while (c->cn && !*w_error) {
        uint32_t op = w_u8(&c->r), x, y;
        if (op == 0xfc) { op = 0x100 + w_u32(&c->r); if (op > 0x111) { w_bad("invalid numeric opcode 0xfc%x", op - 0x100); break; } }
        const WOp *w = op < 0x108 ? &W_OPS[op] : NULL;
        if (w && w->size && w->b == 0) { /* a load */
            w_needs_memory(c); x = w_u32(&c->r); if (x > 6 || 1u << x > w->size) w_bad("invalid alignment"); y = w_u32(&c->r);
            a = w_pop(c, W_I); x = w_slot(c, a); W_ED(w->op, w_push(c, w->r)->home, x, y); continue;
        }
        if (w && w->size) { /* a store */
            w_needs_memory(c); x = w_u32(&c->r); if (x > 6 || 1u << x > w->size) w_bad("invalid alignment"); y = w_u32(&c->r);
            b = w_pop(c, w->b); a = w_pop(c, W_I); x = w_slot(c, a); uint32_t v = w_slot(c, b); W_E(w->op, x, v, y); continue;
        }
        if (w && w->b) {
            b = w_pop(c, w->b); a = w_pop(c, w->a); x = w_slot(c, a);
            bool small = b.kind == K_CONST && (w->b == W_I || (w->b == W_L && (int64_t)b.value == (int32_t)b.value));
            y = small ? (uint32_t)b.value : w_slot(c, b);
            W_ED(w->op + small, w_push(c, w->r)->home, x, y); continue;
        }
        if (w && w->a) { a = w_pop(c, w->a); x = w_slot(c, a); W_ED(w->op, w_push(c, w->r)->home, x); continue; }
        uint8_t *in, *out; uint32_t nin, nout; WBlock *k; WOperand *o;
        switch (op) {
        case 0x00: W_E(O_UNREACHABLE); w_never(c); break;
        case 0x01: break;
        case 0x02: case 0x03: w_block_type(c, &in, &nin, &out, &nout); w_settle_top(c, c->n); c->last = 0; w_begin(c, op, in, nin, out, nout); break;
        case 0x04:
            w_block_type(c, &in, &nin, &out, &nout); a = w_pop(c, W_I); x = w_slot(c, a); w_settle_top(c, c->n);
            /* The condition may be a local or sit above what was just settled, so it is still what it was */
            W_E(O_BRZ, x, 0); x = c->nc - 1; w_begin(c, op, in, nin, out, nout); c->ct[c->cn - 1].other = c->dead ? 0 : x; break;
        case 0x05: case 0x0b:
            k = &c->ct[c->cn - 1];
            if (op == 0x05 && k->op != 0x04) { w_bad("else does not match an if"); break; }
            w_settle_top(c, k->nout);
            for (uint32_t i = k->nout; i-- > 0;) w_pop(c, k->out[i]);
            if (c->n != k->height) { w_bad("expected %u elements on the stack for fallthru, found %u", k->nout, c->n - k->height + k->nout); break; }
            if (op == 0x05) {
                if (!c->dead) { W_E(O_BR, 0); w_aim(c, k, c->nc - 1); }
                c->dead = k->dead; k->op = 0x05; k->unreachable = false; w_land(c, k->other); k->other = 0;
                for (uint32_t i = 0; i < k->nin; i++) w_push(c, k->in[i]);
                break;
            }
            if (k->op == 0x04) {
                if (k->nin != k->nout || (k->nin && memcmp(k->in, k->out, k->nin))) w_bad("type error in fallthru: an if without else changes the stack");
                w_land(c, k->other);
            }
            if (c->cn == 1) { if (!c->dead) { if (k->nout == 1) W_E(O_RET1, c->nlocals); else if (k->nout) W_E(O_RETN, k->nout, c->nlocals); else W_E(O_RET0); } c->cn = 0; break; }
            c->dead = k->dead; w_land(c, k->patch); out = k->out; nout = k->nout; c->cn--;
            for (uint32_t i = 0; i < nout; i++) w_push(c, out[i]);
            break;
        case 0x0c: k = w_label(c, w_u32(&c->r)); w_branch(c, k, w_takes(c, k, false)); w_never(c); break;
        case 0x0d:
            x = w_u32(&c->r); a = w_pop(c, W_I); k = w_label(c, x); y = w_slot(c, a); nin = w_takes(c, k, false);
            if (k != c->ct && w_in_place(c, k, nin)) { W_E(O_BRNZ, y, 0); w_aim(c, k, c->nc - 1); }
            else { W_E(O_BRZ, y, 0); x = c->nc - 1; w_branch(c, k, nin); if (!c->dead) c->code[x] = c->nc; c->last = 0; }
            break;
        case 0x0e: {
            uint32_t count = w_count(&c->r); a = w_pop(c, W_I); y = w_slot(c, a);
            uint32_t *depth = w_new(count + 1, 4); W_E(O_TABLE, y, count); uint32_t table = c->nc;
            for (uint32_t i = 0; i <= count; i++) { depth[i] = w_u32(&c->r); w_emit(c, 0); }
            nin = W_NONE;
            for (uint32_t i = 0; i <= count && !*w_error; i++) {
                k = w_label(c, depth[i]); uint32_t n = w_takes(c, k, true);
                if (nin != W_NONE && n != nin) w_bad("br_table: label arity inconsistent");
                nin = n; if (c->dead) continue;
                if (k != c->ct && w_in_place(c, k, n)) { w_aim(c, k, table + i); continue; }
                uint32_t same = 0; while (same < i && depth[same] != depth[i]) same++;
                if (same < i) c->code[table + i] = c->code[table + same]; else { c->code[table + i] = c->nc; w_branch(c, k, n); }
            }
            free(depth); w_never(c); break;
        }
        case 0x0f: k = c->ct; w_branch(c, k, w_takes(c, k, false)); w_never(c); break;
        case 0x10: {
            x = w_u32(&c->r); if (x >= m->nfuncs) { w_bad("function index #%u is out of bounds", x); break; }
            WType *t = &m->types[m->funcs[x]]; w_settle_top(c, t->np); w_call(c, t); W_E(O_CALL, x, c->nlocals + c->n);
            for (uint32_t i = 0; i < t->nr; i++) w_push(c, t->results[i]);
            break;
        }
        case 0x11: {
            x = w_u32(&c->r); y = w_u32(&c->r); if (x >= m->ntypes) { w_bad("type index %u is not a signature definition", x); break; }
            if (w_table_type(c, y) != W_FUNC) w_bad("call_indirect: table #%u is not of function type", y);
            WType *t = &m->types[x]; a = w_pop(c, W_I); uint32_t s = w_slot(c, a); w_settle_top(c, t->np); w_call(c, t); W_E(O_CALLI, x, y, s, c->nlocals + c->n);
            for (uint32_t i = 0; i < t->nr; i++) w_push(c, t->results[i]);
            break;
        }
        case 0x1a: w_pop(c, W_ANY); break;
        case 0x1b: case 0x1c: {
            uint8_t t = 0; if (op == 0x1c) { if (w_u32(&c->r) != 1) w_bad("invalid select"); t = w_type(&c->r); }
            d = w_pop(c, W_I); b = w_pop(c, t); a = w_pop(c, t);
            if (op == 0x1b) { if ((a.type && b.type && a.type != b.type) || a.type == W_FUNC || a.type == W_EXTERN || b.type == W_FUNC || b.type == W_EXTERN) w_bad("select: type mismatch"); t = a.type ? a.type : b.type; }
            x = w_slot(c, a); y = w_slot(c, b); uint32_t s = w_slot(c, d); W_ED(O_SELECT, w_push(c, t)->home, x, y, s); break;
        }
        case 0x20: case 0x21: case 0x22:
            x = w_u32(&c->r); if (x >= c->nlocals) { w_bad("invalid local index: %u", x); break; }
            if (op != 0x20) { a = w_pop(c, c->local[x]); w_set_local(c, x, a); }
            if (op != 0x21) { o = w_push(c, c->local[x]); o->kind = K_LOCAL; o->local = x; }
            break;
        case 0x23: x = w_u32(&c->r); if (x >= m->nglobals) { w_bad("invalid global index: %u", x); break; } W_ED(O_GGET, w_push(c, m->globals[x].type)->home, x); break;
        case 0x24: x = w_u32(&c->r); if (x >= m->nglobals || !m->globals[x].mut) { w_bad(x < m->nglobals ? "immutable global #%u cannot be assigned" : "invalid global index: %u", x); break; }
            a = w_pop(c, m->globals[x].type); y = w_slot(c, a); W_E(O_GSET, y, x); break;
        case 0x25: x = w_u32(&c->r); { uint8_t t = w_table_type(c, x); a = w_pop(c, W_I); y = w_slot(c, a); W_ED(O_TGET, w_push(c, t)->home, y, x); } break;
        case 0x26: x = w_u32(&c->r); { uint8_t t = w_table_type(c, x); b = w_pop(c, t); a = w_pop(c, W_I); y = w_slot(c, a); uint32_t v = w_slot(c, b); W_E(O_TSET, y, v, x); } break;
        case 0x3f: case 0x40: w_needs_memory(c); if (w_u8(&c->r)) w_bad("invalid memory index");
            if (op == 0x3f) W_ED(O_MSIZE, w_push(c, W_I)->home); else { a = w_pop(c, W_I); x = w_slot(c, a); W_ED(O_MGROW, w_push(c, W_I)->home, x); } break;
        case 0x41: x = (uint32_t)w_leb(&c->r, 32, true); o = w_push(c, W_I); o->kind = K_CONST; o->value = x; break;
        case 0x42: { uint64_t v = w_leb(&c->r, 64, true); o = w_push(c, W_L); o->kind = K_CONST; o->value = v; break; }
        case 0x43: { uint32_t v = 0; for (int i = 0; i < 4; i++) v |= (uint32_t)w_u8(&c->r) << 8 * i; o = w_push(c, W_F); o->kind = K_CONST; o->value = v; break; }
        case 0x44: { uint64_t v = 0; for (int i = 0; i < 8; i++) v |= (uint64_t)w_u8(&c->r) << 8 * i; o = w_push(c, W_D); o->kind = K_CONST; o->value = v; break; }
        /* The same bits under another type */
        case 0xbc: case 0xbd: case 0xbe: case 0xbf: {
            static const uint8_t from[] = {W_F, W_D, W_I, W_L}, to[] = {W_I, W_L, W_F, W_D};
            a = w_pop(c, from[op - 0xbc]); o = w_push(c, to[op - 0xbc]);
            if (a.kind != K_HOME) { o->kind = a.kind; o->local = a.local; o->value = a.value; }
            break;
        }
        case 0xd0: { uint8_t t = w_type(&c->r); if (t != W_FUNC && t != W_EXTERN) w_bad("invalid reference type"); o = w_push(c, t); o->kind = K_CONST; break; }
        case 0xd1: a = w_pop(c, W_ANY); if (a.type && a.type != W_FUNC && a.type != W_EXTERN) w_bad("ref.is_null: expected a reference"); x = w_slot(c, a); W_ED(O_RNULL, w_push(c, W_I)->home, x); break;
        case 0xd2: x = w_u32(&c->r); if (x >= m->nfuncs) { w_bad("function index #%u is out of bounds", x); break; } if (!m->named[x]) w_bad("undeclared reference to function #%u", x); W_ED(O_RFUNC, w_push(c, W_FUNC)->home, x); break;
        case 0x108: case 0x10a: case 0x10b: case 0x10c: case 0x10e: case 0x111: { /* three operands: memory.init/copy/fill, table.init/copy/fill */
            uint8_t ta = W_I, tb = W_I, tc = W_I; uint32_t code = 0; x = y = 0;
            if (op == 0x108) { x = w_u32(&c->r); y = w_u8(&c->r); w_needs_memory(c); if (!m->counted || x >= m->data_count) w_bad("invalid data segment index: %u", x); code = O_MINIT; }
            else if (op == 0x10a) { y = w_u8(&c->r) | w_u8(&c->r); w_needs_memory(c); code = O_MCOPY; }
            else if (op == 0x10b) { y = w_u8(&c->r); w_needs_memory(c); code = O_MFILL; }
            else if (op == 0x10c) { x = w_u32(&c->r); y = w_u32(&c->r); if (x >= m->nelems || m->elems[x].type != w_table_type(c, y)) w_bad("invalid element segment index: %u", x); code = O_TINIT; }
            else if (op == 0x10e) { x = w_u32(&c->r); y = w_u32(&c->r); if (w_table_type(c, x) != w_table_type(c, y)) w_bad("table.copy: type mismatch"); code = O_TCOPY; }
            else { x = w_u32(&c->r); tb = w_table_type(c, x); code = O_TFILL; }
            if (op <= 0x10b && y) w_bad("invalid memory index");
            d = w_pop(c, tc); b = w_pop(c, tb); a = w_pop(c, ta);
            uint32_t s = w_slot(c, a), t = w_slot(c, b), u = w_slot(c, d); W_E(code, s, t, u, x, y); break;
        }
        case 0x109: x = w_u32(&c->r); if (!m->counted || x >= m->data_count) w_bad("invalid data segment index: %u", x); W_E(O_DDROP, x); break;
        case 0x10d: x = w_u32(&c->r); if (x >= m->nelems) w_bad("invalid element segment index: %u", x); W_E(O_EDROP, x); break;
        case 0x10f: x = w_u32(&c->r); { uint8_t t = w_table_type(c, x); a = w_pop(c, W_I); b = w_pop(c, t); uint32_t v = w_slot(c, b), s = w_slot(c, a); W_ED(O_TGROW, w_push(c, W_I)->home, v, s, x); } break;
        case 0x110: x = w_u32(&c->r); w_table_type(c, x); W_ED(O_TSIZE, w_push(c, W_I)->home, x); break;
        case 0xfd: w_bad("SIMD is not in this sandbox's WebAssembly"); break;
        case 0xfe: w_bad("threads are not in this sandbox's WebAssembly"); break;
        case 0x06: case 0x07: case 0x08: case 0x09: case 0x0a: case 0x18: case 0x19: case 0x1f: w_bad("exceptions are not in this sandbox's WebAssembly"); break;
        case 0x12: case 0x13: w_bad("tail calls are not in this sandbox's WebAssembly"); break;
        default: w_bad("invalid opcode 0x%x", op);
        }
        if (c->nlocals + c->most > 60000) w_bad("function too large");
    }
    if (!*w_error && c->r.p != c->r.end) w_bad("operators remaining after end of function");
    free(c->local); free(c->st); free(c->ct);
    if (*w_error) { char why[200]; snprintf(why, sizeof why, "%s", w_error); snprintf(w_error, sizeof w_error, "Compiling function #%u failed: %s", index, why); free(c->code); return; }
    body->slots = c->nlocals + c->most + 1; body->locals = c->nlocals; body->code = c->code;
}

static WModule *w_parse(const uint8_t *from, size_t len) {
    *w_error = 0;
    WModule *m = w_new(1, sizeof *m); m->start = -1; m->bytes = w_new(len, 1); memcpy(m->bytes, from, len);
    WRead all = {m->bytes, m->bytes + len}, *r = &all;
    if (len < 8 || memcmp(m->bytes, "\0asm\1\0\0\0", 8)) { w_bad(len < 4 || memcmp(m->bytes, "\0asm", 4) ? "expected magic word 00 61 73 6d, found %02x %02x %02x %02x @+0" : "expected version 01 00 00 00",
        len > 0 ? from[0] : 0, len > 1 ? from[1] : 0, len > 2 ? from[2] : 0, len > 3 ? from[3] : 0); return m; }
    r->p += 8;
    static const uint8_t order[] = {0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 12, 13, 11, 6};
    uint8_t before = 0; uint32_t declared = 0, bodies = 0;
    while (r->p < r->end && !*w_error) {
        uint8_t id = w_u8(r); uint32_t size = w_u32(r);
        if (*w_error || size > (size_t)(r->end - r->p)) { w_bad("section (code %u) extends past end of the module", id); break; }
        WRead sect = {r->p, r->p + size}, *s = &sect; r->p += size;
        if (id == 0) { free(w_name(s).at); continue; }
        if (id > 13) { w_bad("unknown section code #0x%02x", id); break; }
        if (order[id] <= before) { w_bad("unexpected section <%u>", id); break; }
        before = order[id];
        if (!m->named && before > order[3]) m->named = w_new(m->nfuncs, 1);
        uint32_t n = id == 8 ? 0 : id == 12 ? 0 : w_count(s);
        #define EACH for (uint32_t i = 0; i < n && !*w_error; i++)
        if (id == 1) { m->types = w_new(n, sizeof *m->types); m->ntypes = n; EACH {
            uint8_t form = w_u8(s); if (form != 0x60) { w_bad("unknown type form: 0x%x", form); break; }
            WType *t = &m->types[i];
            t->np = w_count(s); t->params = w_new(t->np, 1); for (uint32_t j = 0; j < t->np; j++) t->params[j] = w_type(s);
            t->nr = w_count(s); t->results = w_new(t->nr, 1); for (uint32_t j = 0; j < t->nr; j++) t->results[j] = w_type(s);
            if (t->np > 1000 || t->nr > 1000) w_bad("too many parameters");
        } }
        else if (id == 2) { m->imports = w_new(n, sizeof *m->imports); m->nimports = n;
            m->funcs = w_new(n, 4); m->tables = w_new(n, sizeof *m->tables); m->globals = w_new(n, sizeof *m->globals); EACH {
            WLink *l = &m->imports[i]; l->module = w_name(s); l->name = w_name(s); l->kind = w_u8(s);
            if (l->kind == 0) { uint32_t t = w_u32(s); if (t >= m->ntypes) w_bad("type index %u out of bounds", t); l->at = m->nfuncs; m->funcs[m->nfuncs++] = t; m->imported_funcs++; }
            else if (l->kind == 1) { uint8_t t = w_type(s); l->at = m->ntables; m->tables[m->ntables] = w_limits(s, 10000000, "table"); m->tables[m->ntables++].type = t; m->imported_tables++; }
            else if (l->kind == 2) { m->mem = w_limits(s, 65536, "memory"); m->nmems++; m->imported_mems++; }
            else if (l->kind == 3) { l->at = m->nglobals; m->globals[m->nglobals].type = w_type(s); m->globals[m->nglobals++].mut = w_u8(s); m->imported_globals++; if (m->globals[m->nglobals - 1].mut > 1) w_bad("invalid mutability bit"); }
            else w_bad(l->kind == 4 ? "exceptions are not in this sandbox's WebAssembly" : "unknown import desc code 0x%02x", l->kind);
        } }
        else if (id == 3) { declared = n; m->funcs = realloc(m->funcs, (m->nfuncs + n + 1) * 4); EACH { uint32_t t = w_u32(s); if (t >= m->ntypes) w_bad("type index %u out of bounds", t); m->funcs[m->nfuncs++] = t; } }
        else if (id == 4) { m->tables = realloc(m->tables, (m->ntables + n + 1) * sizeof *m->tables); EACH { uint8_t t = w_type(s); if (t != W_FUNC && t != W_EXTERN) w_bad("invalid table type"); m->tables[m->ntables] = w_limits(s, 10000000, "table"); m->tables[m->ntables++].type = t; } }
        else if (id == 5) EACH { m->mem = w_limits(s, 65536, "memory"); m->nmems++; }
        else if (id == 6) { m->globals = realloc(m->globals, (m->nglobals + n + 1) * sizeof *m->globals); EACH {
            uint8_t t = w_type(s), mut = w_u8(s); if (mut > 1) w_bad("invalid mutability bit"); const uint8_t *init = s->p; w_const(s, m, t, NULL);
            m->globals[m->nglobals].type = t; m->globals[m->nglobals].mut = mut; m->globals[m->nglobals++].init = init; } }
        else if (id == 7) { m->exports = w_new(n, sizeof *m->exports); m->nexports = n; EACH {
            WLink *l = &m->exports[i]; l->name = w_name(s); l->kind = w_u8(s); l->at = w_u32(s);
            uint32_t most = l->kind == 0 ? m->nfuncs : l->kind == 1 ? m->ntables : l->kind == 2 ? m->nmems : l->kind == 3 ? m->nglobals : 0;
            if (l->at >= most) w_bad("invalid export \"%.80s\"", l->name.at); else if (l->kind == 0) m->named[l->at] = 1;
            for (uint32_t j = 0; j < i && n < 5000; j++) if (m->exports[j].name.n == l->name.n && !memcmp(m->exports[j].name.at, l->name.at, l->name.n)) w_bad("Duplicate export name '%.80s'", l->name.at);
        } }
        else if (id == 8) { m->start = w_u32(s); if (m->start >= m->nfuncs || m->types[m->funcs[m->start]].np || m->types[m->funcs[m->start]].nr) w_bad("invalid start function"); }
        else if (id == 9) { m->elems = w_new(n, sizeof *m->elems); EACH {
            WElem *e = &m->elems[i]; uint32_t flag = w_u32(s); if (flag > 7) { w_bad("illegal flag value %u", flag); break; }
            e->mode = flag & 1 ? (flag & 2 ? 2 : 1) : 0; e->exprs = flag & 4; e->type = W_FUNC;
            if (e->mode == 0) { if (flag & 2) e->table = w_u32(s); e->offset = s->p; w_const(s, m, W_I, NULL); }
            if (flag & 3) { if (e->exprs) e->type = w_type(s); else if (w_u8(s)) w_bad("illegal element kind"); }
            if (e->mode == 0 && (e->table >= m->ntables || m->tables[e->table].type != e->type)) w_bad("out of bounds table index %u", e->table);
            e->n = w_count(s); e->items = s->p;
            for (uint32_t j = 0; j < e->n && !*w_error; j++) if (e->exprs) w_const(s, m, e->type, NULL); else { uint32_t f = w_u32(s); if (f >= m->nfuncs) w_bad("function index out of bounds"); else m->named[f] = 1; }
            m->nelems++;
        } }
        else if (id == 12) { m->data_count = w_u32(s); m->counted = true; }
        else if (id == 10) { if (n != declared) { w_bad("function and code section have inconsistent lengths"); break; }
            m->bodies = w_new(n, sizeof *m->bodies); bodies = n; EACH { uint32_t length = w_count(s); m->bodies[i].start = s->p; m->bodies[i].end = s->p += length; } }
        else if (id == 11) { m->datas = w_new(n, sizeof *m->datas); m->ndatas = n; if (m->counted && m->data_count != n) w_bad("data segments count %u mismatch (%u expected)", n, m->data_count); EACH {
            WData *d = &m->datas[i]; uint32_t flag = w_u32(s); if (flag > 2) { w_bad("invalid flag %u for a data segment", flag); break; }
            d->mode = flag & 1; if (flag == 2 && w_u32(s)) w_bad("invalid memory index"); if (!d->mode) { if (!m->nmems) w_bad("invalid memory index 0"); d->offset = s->p; w_const(s, m, W_I, NULL); }
            d->n = w_count(s); d->bytes = s->p; if (!*w_error) s->p += d->n;
        } }
        else if (id == 13) w_bad("exceptions are not in this sandbox's WebAssembly");
        if (!*w_error && s->p != s->end) w_bad("section (code %u) was shorter than expected size", id);
        #undef EACH
    }
    if (!*w_error && bodies != declared) w_bad("function count is %u, but code section is absent", declared);
    if (!*w_error && m->counted && m->ndatas != m->data_count) w_bad("data segments count 0 mismatch (%u expected)", m->data_count);
    if (!m->named) m->named = w_new(m->nfuncs, 1);
    if (m->nmems > 1) w_bad("multiple memories are not in this sandbox's WebAssembly");
    /* A large module's functions are checked when each is first called: programs often use a small part of it */
    if (len < 1u << 20) for (uint32_t i = m->imported_funcs; i < m->nfuncs && !*w_error; i++) w_compile(m, i);
    return m;
}

/* ---- running ---- */
static JSContext *w_ctx;
static const char W_THROWN[] = "", W_DEEP[] = "Maximum call stack size exceeded", W_OOB[] = "memory access out of bounds", W_TOOB[] = "table index is out of bounds";
typedef struct { WFunc *f; const uint32_t *pc; WVal *fp; } WFrame;
static WVal *w_stack, *w_top; static WFrame *w_frames; static uint32_t w_depth;

static bool w_same(const WType *a, const WType *b) {
    return a == b || (a->np == b->np && a->nr == b->nr && !memcmp(a->params, b->params, a->np) && !memcmp(a->results, b->results, a->nr));
}
/* References travel as numbers: a function's address, or where lib/webassembly.js keeps the value */
static JSValue w_to_js(WVal v, uint8_t type) {
    return type == W_I ? JS_NewInt32(w_ctx, (int32_t)v.i) : type == W_L ? JS_NewBigInt64(w_ctx, (int64_t)v.l) : type == W_F ? JS_NewFloat64(w_ctx, v.f) : type == W_D ? JS_NewFloat64(w_ctx, v.d) : JS_NewUint32(w_ctx, v.i);
}
static int w_from_js(WVal *v, uint8_t type, JSValueConst x) {
    v->l = 0; double d = 0; int64_t l; int rc;
    if (type == W_L) { rc = JS_ToBigInt64(w_ctx, &l, x); v->l = (uint64_t)l; return rc; }
    if (type == W_F || type == W_D) { rc = JS_ToFloat64(w_ctx, &d, x); if (type == W_F) v->f = (float)d; else v->d = d; return rc; }
    int32_t i = 0; rc = JS_ToInt32(w_ctx, &i, x); v->i = (uint32_t)i; return rc;
}
static uint32_t w_grow(WMem *mem, uint32_t more) {
    uint32_t old = mem->pages; uint64_t want = (uint64_t)old + more;
    if (want > (mem->max < 32768 ? mem->max : 32768)) return W_NONE;
    if (more) {
        uint8_t *data = realloc(mem->data, want * W_PAGE);
        if (!data) return W_NONE;
        memset(data + (size_t)old * W_PAGE, 0, (size_t)more * W_PAGE); mem->data = data; mem->pages = (uint32_t)want;
    }
    if (!JS_IsUndefined(mem->buffer)) { JS_DetachArrayBuffer(w_ctx, mem->buffer); JS_FreeValue(w_ctx, mem->buffer); mem->buffer = JS_UNDEFINED; }
    return old;
}
static uint32_t w_table_grow(WTable *t, uint32_t more, uint32_t fill) {
    uint32_t old = t->size; uint64_t want = (uint64_t)old + more;
    if (want > (t->max < 10000000 ? t->max : 10000000)) return W_NONE;
    uint32_t *at = realloc(t->at, (want ? want : 1) * 4); if (!at) return W_NONE;
    t->at = at; t->size = (uint32_t)want; for (uint32_t i = old; i < want; i++) at[i] = fill;
    return old;
}
static const char *w_table_init(WInst *inst, uint32_t segment, WTable *t, uint32_t to, uint32_t from, uint32_t n) {
    WElem *e = &inst->m->elems[segment]; uint32_t size = inst->no_elem[segment] ? 0 : e->n;
    if ((uint64_t)from + n > size || (uint64_t)to + n > t->size) return W_TOOB;
    WRead r = {e->items, (const uint8_t *)UINTPTR_MAX};
    for (uint32_t i = 0; i < from + n; i++) {
        uint32_t v = e->exprs ? w_const(&r, inst->m, e->type, inst).i : (uint32_t)(uintptr_t)inst->funcs[w_u32(&r)];
        if (i >= from) t->at[to + i - from] = v;
    }
    return NULL;
}
static const char *w_host(WFunc *f, WVal *at) {
    JSValue args[32], out; WType *t = f->type; JSValue *argv = t->np > 32 ? w_new(t->np, sizeof *argv) : args;
    for (uint32_t i = 0; i < t->np; i++) argv[i] = w_to_js(at[i], t->params[i]);
    out = JS_Call(w_ctx, f->host, JS_UNDEFINED, (int)t->np, argv);
    for (uint32_t i = 0; i < t->np; i++) JS_FreeValue(w_ctx, argv[i]);
    if (argv != args) free(argv);
    bool failed = JS_IsException(out);
    if (!failed && t->nr == 1) failed = w_from_js(&at[0], t->results[0], out) < 0;
    else if (!failed) for (uint32_t i = 0; i < t->nr && !failed; i++) { JSValue v = JS_GetPropertyUint32(w_ctx, out, i); failed = JS_IsException(v) || w_from_js(&at[i], t->results[i], v) < 0; JS_FreeValue(w_ctx, v); }
    JS_FreeValue(w_ctx, out);
    return failed ? W_THROWN : NULL;
}

/* Calls `f` with its arguments at `fp`, where its results are afterwards. NULL, or why it stopped. */
static const char *w_run(WFunc *f, WVal *fp) {
    if (!JS_IsUndefined(f->host)) return w_host(f, fp);
    const uint32_t base = w_depth; WVal *const outside = w_top; const char *why = NULL;
    const uint32_t *pc = NULL, *code = NULL; WInst *inst = NULL; uint8_t *mem = NULL; uint64_t size = 0;
    #define TRAP(text) do { why = text; goto stop; } while (0)
    #define MEMORY() do { WMem *held = inst->mem; if (held) { mem = held->data; size = (uint64_t)held->pages * W_PAGE; } } while (0)
    #define NEXT(n) pc += n; continue
enter: {
        WModule *m = f->inst->m; WBody *b = &m->bodies[f->index - m->imported_funcs];
        if (!b->code) { *w_error = 0; w_compile(m, f->index); if (*w_error) TRAP(w_error); }
        if (fp + b->slots > w_stack + W_SLOTS || w_depth == W_FRAMES) TRAP(W_DEEP);
        memset(fp + f->type->np, 0, (b->locals - f->type->np) * sizeof *fp);
        inst = f->inst; code = pc = b->code; w_top = fp + b->slots; MEMORY();
    }
    for (;;) {
        switch (*pc) {
        case O_CONST: fp[pc[1]].l = pc[2]; NEXT(3);
        case O_LCONST: fp[pc[1]].l = pc[2] | (uint64_t)pc[3] << 32; NEXT(4);
        case O_COPY: fp[pc[1]] = fp[pc[2]]; NEXT(3);
        case O_BR: pc = code + pc[1]; continue;
        case O_BRZ: pc = fp[pc[1]].i ? pc + 3 : code + pc[2]; continue;
        case O_BRNZ: pc = fp[pc[1]].i ? code + pc[2] : pc + 3; continue;
        case O_TABLE: { uint32_t i = fp[pc[1]].i; pc = code + pc[3 + (i < pc[2] ? i : pc[2])]; continue; }
        case O_RETN: for (uint32_t i = 0; i < pc[1]; i++) fp[i] = fp[pc[2] + i]; goto leave;
        case O_RET1: fp[0] = fp[pc[1]]; goto leave;
        case O_RET0: goto leave;
        case O_CALL: { WFunc *to = inst->funcs[pc[1]]; WVal *at = fp + pc[2]; pc += 3;
            if (JS_IsUndefined(to->host)) { w_frames[w_depth++] = (WFrame){f, pc, fp}; f = to; fp = at; goto enter; }
            if ((why = w_host(to, at))) goto stop; MEMORY(); continue; }
        case O_CALLI: { WTable *t = inst->tables[pc[2]]; uint32_t i = fp[pc[3]].i; WVal *at = fp + pc[4];
            if (i >= t->size) TRAP(W_TOOB);
            WFunc *to = (WFunc *)(uintptr_t)t->at[i];
            if (!to || !w_same(to->type, &inst->m->types[pc[1]])) TRAP("null function or function signature mismatch");
            pc += 5;
            if (JS_IsUndefined(to->host)) { w_frames[w_depth++] = (WFrame){f, pc, fp}; f = to; fp = at; goto enter; }
            if ((why = w_host(to, at))) goto stop; MEMORY(); continue; }
        case O_UNREACHABLE: TRAP("unreachable");
        case O_SELECT: fp[pc[1]] = fp[pc[4]].i ? fp[pc[2]] : fp[pc[3]]; NEXT(5);
        case O_GGET: fp[pc[1]] = inst->globals[pc[2]]->v; NEXT(3);
        case O_GSET: inst->globals[pc[2]]->v = fp[pc[1]]; NEXT(3);
        case O_MSIZE: fp[pc[1]].l = inst->mem->pages; NEXT(2);
        case O_MGROW: fp[pc[1]].l = w_grow(inst->mem, fp[pc[2]].i); MEMORY(); NEXT(3);
        case O_MINIT: { WData *d = &inst->m->datas[pc[4]]; uint32_t to = fp[pc[1]].i, from = fp[pc[2]].i, n = fp[pc[3]].i;
            if ((uint64_t)from + n > (inst->no_data[pc[4]] ? 0 : d->n) || (uint64_t)to + n > size) TRAP(W_OOB); if (n) memcpy(mem + to, d->bytes + from, n); NEXT(6); }
        case O_DDROP: inst->no_data[pc[1]] = 1; NEXT(2);
        case O_MCOPY: { uint32_t to = fp[pc[1]].i, from = fp[pc[2]].i, n = fp[pc[3]].i; if ((uint64_t)from + n > size || (uint64_t)to + n > size) TRAP(W_OOB); if (n) memmove(mem + to, mem + from, n); NEXT(6); }
        case O_MFILL: { uint32_t to = fp[pc[1]].i, n = fp[pc[3]].i; if ((uint64_t)to + n > size) TRAP(W_OOB); if (n) memset(mem + to, (int)fp[pc[2]].i, n); NEXT(6); }
        case O_TGET: { WTable *t = inst->tables[pc[3]]; uint32_t i = fp[pc[2]].i; if (i >= t->size) TRAP(W_TOOB); fp[pc[1]].l = t->at[i]; NEXT(4); }
        case O_TSET: { WTable *t = inst->tables[pc[3]]; uint32_t i = fp[pc[1]].i; if (i >= t->size) TRAP(W_TOOB); t->at[i] = fp[pc[2]].i; NEXT(4); }
        case O_TINIT: if ((why = w_table_init(inst, pc[4], inst->tables[pc[5]], fp[pc[1]].i, fp[pc[2]].i, fp[pc[3]].i))) goto stop; NEXT(6);
        case O_EDROP: inst->no_elem[pc[1]] = 1; NEXT(2);
        case O_TCOPY: { WTable *t = inst->tables[pc[4]], *s = inst->tables[pc[5]]; uint32_t to = fp[pc[1]].i, from = fp[pc[2]].i, n = fp[pc[3]].i;
            if ((uint64_t)from + n > s->size || (uint64_t)to + n > t->size) TRAP(W_TOOB); if (n) memmove(t->at + to, s->at + from, (size_t)n * 4); NEXT(6); }
        case O_TGROW: fp[pc[1]].l = w_table_grow(inst->tables[pc[4]], fp[pc[3]].i, fp[pc[2]].i); NEXT(5);
        case O_TSIZE: fp[pc[1]].l = inst->tables[pc[2]]->size; NEXT(3);
        case O_TFILL: { WTable *t = inst->tables[pc[4]]; uint32_t to = fp[pc[1]].i, n = fp[pc[3]].i; if ((uint64_t)to + n > t->size) TRAP(W_TOOB); for (uint32_t i = 0; i < n; i++) t->at[to + i] = fp[pc[2]].i; NEXT(6); }
        case O_RFUNC: fp[pc[1]].l = (uint32_t)(uintptr_t)inst->funcs[pc[2]]; NEXT(3);
        case O_RNULL: fp[pc[1]].l = !fp[pc[2]].i; NEXT(3);
        #define C_I uint32_t
        #define C_L uint64_t
        #define C_F float
        #define C_D double
        #define G_I(s) fp[s].i
        #define G_L(s) fp[s].l
        #define G_F(s) fp[s].f
        #define G_D(s) fp[s].d
        #define K_I (pc[3])
        #define K_L ((uint64_t)(int64_t)(int32_t)pc[3])
        #define K_F 0
        #define K_D 0
        #define X(ta, tb, tr, op, name, ...) \
            case O_##name: { const C_##ta a = G_##ta(pc[2]); const C_##tb b = G_##tb(pc[3]); C_##tr r; __VA_ARGS__; G_##tr(pc[1]) = r; NEXT(4); } \
            case O_##name##_k: { const C_##ta a = G_##ta(pc[2]); const C_##tb b = K_##tb; C_##tr r; __VA_ARGS__; G_##tr(pc[1]) = r; NEXT(4); }
        W_BINARY(X)
        #undef X
        #define X(ta, tr, op, name, ...) case O_##name: { const C_##ta a = G_##ta(pc[2]); C_##tr r; __VA_ARGS__; G_##tr(pc[1]) = r; NEXT(3); }
        W_UNARY(X)
        #undef X
        #define B_I uint32_t
        #define B_L uint64_t
        #define B_F uint32_t
        #define B_D uint64_t
        #define X(t, op, c) case O_load_##op: { uint64_t at = (uint64_t)fp[pc[2]].i + pc[3]; if (at + sizeof(c) > size) TRAP(W_OOB); c v; memcpy(&v, mem + at, sizeof v); fp[pc[1]].l = (B_##t)v; NEXT(4); }
        W_LOADS(X)
        #undef X
        #define X(t, op, c) case O_store_##op: { uint64_t at = (uint64_t)fp[pc[1]].i + pc[3]; if (at + sizeof(c) > size) TRAP(W_OOB); c v = (c)fp[pc[2]].l; memcpy(mem + at, &v, sizeof v); NEXT(4); }
        W_STORES(X)
        #undef X
        }
leave:
        if (w_depth == base) { w_top = outside; return NULL; }
        { WFrame *back = &w_frames[--w_depth]; f = back->f; fp = back->fp; pc = back->pc; inst = f->inst;
          WBody *b = &inst->m->bodies[f->index - inst->m->imported_funcs]; code = b->code; w_top = fp + b->slots; mem = NULL; size = 0; MEMORY(); }
    }
stop:
    w_depth = base; w_top = outside;
    return why;
}

/* ---- what lib/webassembly.js calls: wasm(what, …) ---- */
static JSValue js_wasm(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    w_ctx = ctx;
    uint32_t what = 0, a = 0, b = 0, c = 0; JS_ToUint32(ctx, &what, argv[0]);
    if (what && what != 8 && argc > 1 && JS_ToUint32(ctx, &a, argv[1]) < 0) return JS_EXCEPTION;
    #define AT(T) ((T *)(uintptr_t)a)
    switch (what) {
    case 0: { /* parse(bytes) -> [module, [[module, name, kind, place]…], [[name, kind, place]…]], or why not */
        size_t len; uint8_t *data = bytes_of(ctx, argv[1], &len); if (!data && len) return JS_EXCEPTION;
        WModule *m = w_parse(data, len);
        if (*w_error) return JS_NewString(ctx, w_error);
        JSValue out = JS_NewArray(ctx), imports = JS_NewArray(ctx), exports = JS_NewArray(ctx);
        for (uint32_t i = 0; i < m->nimports; i++) { WLink *l = &m->imports[i]; JSValue e = JS_NewArray(ctx);
            JS_SetPropertyUint32(ctx, e, 0, JS_NewStringLen(ctx, l->module.at, l->module.n)); JS_SetPropertyUint32(ctx, e, 1, JS_NewStringLen(ctx, l->name.at, l->name.n)); JS_SetPropertyUint32(ctx, e, 2, JS_NewUint32(ctx, l->kind));
            JS_SetPropertyUint32(ctx, e, 3, JS_NewUint32(ctx, l->kind == 3 ? m->globals[l->at].type | m->globals[l->at].mut << 8 : l->at)); JS_SetPropertyUint32(ctx, imports, i, e); }
        for (uint32_t i = 0; i < m->nexports; i++) { WLink *l = &m->exports[i]; JSValue e = JS_NewArray(ctx);
            JS_SetPropertyUint32(ctx, e, 0, JS_NewStringLen(ctx, l->name.at, l->name.n)); JS_SetPropertyUint32(ctx, e, 1, JS_NewUint32(ctx, l->kind)); JS_SetPropertyUint32(ctx, exports, i, e); }
        JS_SetPropertyUint32(ctx, out, 0, JS_NewUint32(ctx, (uint32_t)(uintptr_t)m)); JS_SetPropertyUint32(ctx, out, 1, imports); JS_SetPropertyUint32(ctx, out, 2, exports);
        return out;
    }
    case 1: { /* host(module, import, function) -> function */
        JS_ToUint32(ctx, &b, argv[2]); WModule *m = AT(WModule); WFunc *f = w_new(1, sizeof *f);
        f->type = &m->types[m->funcs[m->imports[b].at]]; f->host = JS_DupValue(ctx, argv[3]); return JS_NewUint32(ctx, (uint32_t)(uintptr_t)f);
    }
    case 2: { WMem *m = w_new(1, sizeof *m); JS_ToUint32(ctx, &m->max, argv[2]); m->buffer = JS_UNDEFINED; m->data = w_new(1, 1); if (w_grow(m, a) == W_NONE) return JS_NewUint32(ctx, 0); return JS_NewUint32(ctx, (uint32_t)(uintptr_t)m); }
    case 3: { WMem *m = AT(WMem); if (JS_IsUndefined(m->buffer)) m->buffer = JS_NewArrayBuffer(ctx, m->data, (size_t)m->pages * W_PAGE, 0, NULL, NULL, false); return JS_DupValue(ctx, m->buffer); }
    case 4: JS_ToUint32(ctx, &b, argv[2]); return JS_NewInt32(ctx, (int32_t)w_grow(AT(WMem), b));
    case 5: { WTable *t = w_new(1, sizeof *t); t->type = (uint8_t)a; JS_ToUint32(ctx, &b, argv[2]); JS_ToUint32(ctx, &t->max, argv[3]); JS_ToUint32(ctx, &c, argv[4]); if (w_table_grow(t, b, c) == W_NONE) return JS_NewUint32(ctx, 0); return JS_NewUint32(ctx, (uint32_t)(uintptr_t)t); }
    case 6: { /* table(table) -> [type, size]; (table, i) -> what is there; (table, i, value) puts it there; (table, more, value, true) grows it */
        WTable *t = AT(WTable);
        if (argc == 2) { JSValue out = JS_NewArray(ctx); JS_SetPropertyUint32(ctx, out, 0, JS_NewUint32(ctx, t->type)); JS_SetPropertyUint32(ctx, out, 1, JS_NewUint32(ctx, t->size)); return out; }
        JS_ToUint32(ctx, &b, argv[2]); if (argc > 3) JS_ToUint32(ctx, &c, argv[3]);
        if (argc > 4) return JS_NewInt32(ctx, (int32_t)w_table_grow(t, b, c));
        if (b >= t->size) return JS_NewInt32(ctx, -1);
        if (argc > 3) t->at[b] = c;
        return JS_NewUint32(ctx, t->at[b]);
    }
    case 7: { /* global(type, mutable, value) -> global */
        WGlobal *g = w_new(1, sizeof *g); g->type = (uint8_t)a; g->mut = (uint8_t)JS_ToBool(ctx, argv[2]);
        if (w_from_js(&g->v, g->type, argv[3]) < 0) return JS_EXCEPTION; return JS_NewUint32(ctx, (uint32_t)(uintptr_t)g);
    }
    case 8: { /* value(global[, value]) */
        JS_ToUint32(ctx, &a, argv[1]); WGlobal *g = AT(WGlobal); if (argc > 2 && w_from_js(&g->v, g->type, argv[2]) < 0) return JS_EXCEPTION; return w_to_js(g->v, g->type);
    }
    case 9: { /* instantiate(module, imports) -> [exports, start], or [why not, import] */
        WModule *m = AT(WModule); WInst *inst = w_new(1, sizeof *inst); JSValue out = JS_NewArray(ctx); const char *why = NULL; uint32_t i;
        inst->m = m; inst->funcs = w_new(m->nfuncs, sizeof(void *)); inst->tables = w_new(m->ntables, sizeof(void *)); inst->globals = w_new(m->nglobals, sizeof(void *)); inst->no_elem = w_new(m->nelems, 1); inst->no_data = w_new(m->ndatas, 1);
        for (i = 0; i < m->nimports; i++) {
            JSValue v = JS_GetPropertyUint32(ctx, argv[2], i); JS_ToUint32(ctx, &b, v); JS_FreeValue(ctx, v); void *p = (void *)(uintptr_t)b; WLink *l = &m->imports[i];
            if (l->kind == 0) { inst->funcs[l->at] = p; if (!w_same(((WFunc *)p)->type, &m->types[m->funcs[l->at]])) why = "imported function does not match the expected type"; }
            else if (l->kind == 1) { WTable *t = inst->tables[l->at] = p; WLimits *x = &m->tables[l->at]; if (t->type != x->type) why = "imported table does not match the expected type"; else if (t->size < x->min) why = "table import has fewer elements than the module needs"; else if (x->max != W_NONE && t->max > x->max) why = "table import has a larger maximum size than the module declares"; }
            else if (l->kind == 2) { WMem *t = inst->mem = p; if (t->pages < m->mem.min) why = "memory import is smaller than the module needs"; else if (m->mem.max != W_NONE && t->max > m->mem.max) why = "memory import has a larger maximum than the module declares"; }
            else { WGlobal *g = inst->globals[l->at] = p; if (g->type != m->globals[l->at].type || g->mut != m->globals[l->at].mut) why = "imported global does not match the expected type or mutability"; }
            if (why) { JS_SetPropertyUint32(ctx, out, 0, JS_NewString(ctx, why)); JS_SetPropertyUint32(ctx, out, 1, JS_NewUint32(ctx, i)); return out; }
        }
        for (i = m->imported_funcs; i < m->nfuncs; i++) { WFunc *f = inst->funcs[i] = w_new(1, sizeof *f); f->inst = inst; f->index = i; f->type = &m->types[m->funcs[i]]; f->host = JS_UNDEFINED; }
        for (i = m->imported_tables; i < m->ntables; i++) { WTable *t = inst->tables[i] = w_new(1, sizeof *t); t->type = m->tables[i].type; t->max = m->tables[i].max; if (w_table_grow(t, m->tables[i].min, 0) == W_NONE) why = "Out of memory: Cannot allocate Wasm table"; }
        if (m->nmems && !inst->mem) { WMem *mem = inst->mem = w_new(1, sizeof *mem); mem->max = m->mem.max; mem->buffer = JS_UNDEFINED; if (w_grow(mem, m->mem.min) == W_NONE) why = "Out of memory: Cannot allocate Wasm memory for new instance"; }
        *w_error = 0;
        for (i = m->imported_globals; i < m->nglobals; i++) { WGlobal *g = inst->globals[i] = w_new(1, sizeof *g); g->type = m->globals[i].type; g->mut = m->globals[i].mut; WRead r = {m->globals[i].init, (const uint8_t *)UINTPTR_MAX}; g->v = w_const(&r, m, g->type, inst); }
        for (i = 0; i < m->nelems && !why; i++) { WElem *e = &m->elems[i];
            if (e->mode == 0) { WRead r = {e->offset, (const uint8_t *)UINTPTR_MAX}; why = w_table_init(inst, i, inst->tables[e->table], w_const(&r, m, W_I, inst).i, 0, e->n); }
            if (e->mode != 1) inst->no_elem[i] = 1; }
        for (i = 0; i < m->ndatas && !why; i++) { WData *d = &m->datas[i]; if (d->mode) continue;
            WRead r = {d->offset, (const uint8_t *)UINTPTR_MAX}; uint32_t to = w_const(&r, m, W_I, inst).i; inst->no_data[i] = 1;
            if ((uint64_t)to + d->n > (uint64_t)inst->mem->pages * W_PAGE) why = "data segment is out of bounds"; else if (d->n) memcpy(inst->mem->data + to, d->bytes, d->n); }
        if (why) { JS_SetPropertyUint32(ctx, out, 0, JS_NewString(ctx, why)); return out; }
        JSValue list = JS_NewArray(ctx);
        for (i = 0; i < m->nexports; i++) { WLink *l = &m->exports[i]; void *p = l->kind == 0 ? (void *)inst->funcs[l->at] : l->kind == 1 ? (void *)inst->tables[l->at] : l->kind == 2 ? (void *)inst->mem : (void *)inst->globals[l->at]; JS_SetPropertyUint32(ctx, list, i, JS_NewUint32(ctx, (uint32_t)(uintptr_t)p)); }
        JS_SetPropertyUint32(ctx, out, 0, list); JS_SetPropertyUint32(ctx, out, 1, JS_NewUint32(ctx, m->start < 0 ? 0 : (uint32_t)(uintptr_t)inst->funcs[m->start]));
        return out;
    }
    case 10: { /* call(function, …arguments) */
        WFunc *f = AT(WFunc); WType *t = f->type; const char *why = NULL;
        if (!w_stack) { w_top = w_stack = w_new(W_SLOTS, sizeof *w_stack); w_frames = w_new(W_FRAMES, sizeof *w_frames); }
        WVal *at = w_top; uint32_t most = t->np > t->nr ? t->np : t->nr;
        if (at + most + 1 > w_stack + W_SLOTS) why = W_DEEP;
        /* Turning an argument into a number may run the program's own code, and that may call again */
        w_top = at + most;
        for (uint32_t i = 0; i < t->np && !why; i++) if (w_from_js(&at[i], t->params[i], (int)i + 2 < argc ? argv[i + 2] : JS_UNDEFINED) < 0) why = W_THROWN;
        if (!why) why = w_run(f, at);
        w_top = at;
        if (why == W_THROWN) return JS_EXCEPTION;
        if (why == W_DEEP) return JS_ThrowRangeError(ctx, "%s", why);
        if (why) { JSValue error = JS_NewError(ctx); JS_SetPropertyStr(ctx, error, "wasm", JS_NewString(ctx, why)); return JS_Throw(ctx, error); }
        if (t->nr == 0) return JS_UNDEFINED;
        if (t->nr == 1) return w_to_js(at[0], t->results[0]);
        JSValue out = JS_NewArray(ctx); for (uint32_t i = 0; i < t->nr; i++) JS_SetPropertyUint32(ctx, out, i, w_to_js(at[i], t->results[i]));
        return out;
    }
    case 11: { /* type(function) -> [parameters, results, index] */
        WFunc *f = AT(WFunc); JSValue out = JS_NewArray(ctx), params = JS_NewArray(ctx), results = JS_NewArray(ctx);
        for (uint32_t i = 0; i < f->type->np; i++) JS_SetPropertyUint32(ctx, params, i, JS_NewUint32(ctx, f->type->params[i]));
        for (uint32_t i = 0; i < f->type->nr; i++) JS_SetPropertyUint32(ctx, results, i, JS_NewUint32(ctx, f->type->results[i]));
        JS_SetPropertyUint32(ctx, out, 0, params); JS_SetPropertyUint32(ctx, out, 1, results); JS_SetPropertyUint32(ctx, out, 2, JS_NewUint32(ctx, f->index)); return out;
    }
    case 12: { WGlobal *g = AT(WGlobal); return JS_NewUint32(ctx, g->type | g->mut << 8); }
    }
    return JS_UNDEFINED;
    #undef AT
}
