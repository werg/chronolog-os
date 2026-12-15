/* SPDX-License-Identifier: MIT */
/*
 * The libffi port's checks (tests/libffi-wasi.test.mjs runs the build of this file): each call
 * through ffi_call against the same call made directly, and what the port refuses. Prints one
 * line per check ("ok <name>" or "FAIL <name>: ...") and then "<n> checks, <f> failed".
 */
#include <ffi.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static int checks, failed;
#define CHECK(name, cond, ...) do { \
    checks++; \
    if (cond) printf("ok %s\n", name); \
    else { failed++; printf("FAIL %s: ", name); printf(__VA_ARGS__); printf("\n"); } \
  } while (0)

struct one { double d; };
struct onei { char c; };
struct two { int a, b; };
struct nest { struct one o; };
struct big { double x; long long y; char z[13]; };
struct empty {};
struct padded { char c; } __attribute__((aligned(8)));  /* one element, not of its size: by pointer */

/* Each function is called through ffi_call and directly. */
static int64_t mix(int8_t a, uint16_t b, float c, double d) { return (int64_t)a * 1000 + b + (int64_t)(c * 10) + (int64_t)(d * 100); }
static signed char negative(void) { return -5; }
static unsigned short big_ushort(void) { return 65000; }
static double six(int a, double b, int c, double d, int e, double f) { return a + b * 2 + c * 3 + d * 4 + e * 5 + f * 6; }
static int sixteen(int a, int b, int c, int d, int e, int f, int g, int h, int i, int j, int k, int l, int m, int n, int o, int p) {
  return a + 2 * b + 3 * c + 4 * d + 5 * e + 6 * f + 7 * g + 8 * h + 9 * i + 10 * j + 11 * k + 12 * l + 13 * m + 14 * n + 15 * o + 16 * p;
}
static float halve(float x) { return x / 2; }
static uint64_t wide(uint64_t x, int32_t y) { return x * 3 + (uint64_t)y; }
static void *advance(char *p, int n) { return p + n; }
static struct one scale_one(struct one x, double k) { struct one r = {x.d * k}; return r; }
static struct onei next_char(struct onei x) { struct onei r = {(char)(x.c + 1)}; return r; }
static struct two swap_two(struct two x) { struct two r = {x.b, x.a}; ((volatile struct two *)&x)->a = 99; return r; }  /* changes its copy only */
static int sum_two(struct two x, int k) { int s = x.a + x.b + k; x.a = 0; return s; }
static struct nest nest_twice(struct nest x) { struct nest r = {{x.o.d * 2}}; return r; }
static struct big big_make(int seed) { struct big r; r.x = seed * 1.5; r.y = (long long)seed << 40; memset(r.z, 'a' + seed, sizeof r.z); return r; }
static long double ld_mul(long double a, long double b) { return a * b; }
static int after_empty(struct empty e, int x) { (void)e; return x + 1; }
static void nothing(int *p) { *p = 7; }
static int padded_char(struct padded p, int k) { return p.c + k; }

/* "i" int, "d" double, "l" long long, "h" a short (promoted), "f" a float (promoted), "L" long
   double, "t" struct two (by pointer), "o" struct one (as its double), "p" a string. */
static double va_sum(const char *fmt, ...) {
  va_list ap;
  double s = 0;
  va_start(ap, fmt);
  for (const char *c = fmt; *c; c++) {
    switch (*c) {
    case 'i': s += va_arg(ap, int); break;
    case 'h': s += va_arg(ap, int); break;
    case 'd': s += va_arg(ap, double); break;
    case 'f': s += va_arg(ap, double); break;
    case 'l': s += (double)va_arg(ap, long long); break;
    case 'L': s += (double)va_arg(ap, long double); break;
    case 't': { struct two t = va_arg(ap, struct two); s += t.a * 10 + t.b; break; }
    case 'o': s += va_arg(ap, struct one).d; break;
    case 'p': s += (double)strlen(va_arg(ap, const char *)); break;
    }
  }
  va_end(ap);
  return s;
}

static ffi_type *two_elements[] = {&ffi_type_sint32, &ffi_type_sint32, NULL};
static ffi_type two_type = {0, 0, FFI_TYPE_STRUCT, two_elements};
static ffi_type *one_elements[] = {&ffi_type_double, NULL};
static ffi_type one_type = {0, 0, FFI_TYPE_STRUCT, one_elements};
static ffi_type *onei_elements[] = {&ffi_type_sint8, NULL};
static ffi_type onei_type = {0, 0, FFI_TYPE_STRUCT, onei_elements};
static ffi_type *nest_elements[] = {&one_type, NULL};
static ffi_type nest_type = {0, 0, FFI_TYPE_STRUCT, nest_elements};
static ffi_type *z_elements[] = {&ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8,
  &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8, &ffi_type_sint8,
  &ffi_type_sint8, NULL};
static ffi_type z_type = {0, 0, FFI_TYPE_STRUCT, z_elements};
static ffi_type *big_elements[] = {&ffi_type_double, &ffi_type_sint64, &z_type, NULL};
static ffi_type big_type = {0, 0, FFI_TYPE_STRUCT, big_elements};
static ffi_type *padded_elements[] = {&ffi_type_sint8, NULL};
static ffi_type padded_type = {8, 8, FFI_TYPE_STRUCT, padded_elements};  /* laid out as ctypes does, aligned */
static ffi_type *empty_elements[] = {NULL};
static ffi_type empty_type = {0, 0, FFI_TYPE_STRUCT, empty_elements};

static ffi_status prep(ffi_cif *cif, ffi_type *ret, unsigned n, ffi_type **args) { return ffi_prep_cif(cif, FFI_DEFAULT_ABI, n, ret, args); }

int main(void) {
  ffi_cif cif;
  {
    ffi_type *args[] = {&ffi_type_sint8, &ffi_type_uint16, &ffi_type_float, &ffi_type_double};
    int8_t a = -3; uint16_t b = 60000; float c = 2.5f; double d = 1.25; int64_t r = 0;
    void *values[] = {&a, &b, &c, &d};
    ffi_status s = prep(&cif, &ffi_type_sint64, 4, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(mix), &r, values);
    CHECK("scalars of every value type", s == FFI_OK && r == mix(a, b, c, d), "status %d, %lld != %lld", s, (long long)r, (long long)mix(a, b, c, d));
  }
  {
    ffi_sarg r = 0; ffi_arg u = 0;
    ffi_status s1 = prep(&cif, &ffi_type_sint8, 0, NULL);
    if (s1 == FFI_OK) ffi_call(&cif, FFI_FN(negative), &r, NULL);
    ffi_status s2 = prep(&cif, &ffi_type_uint16, 0, NULL);
    if (s2 == FFI_OK) ffi_call(&cif, FFI_FN(big_ushort), &u, NULL);
    CHECK("narrow results widened to ffi_arg", s1 == FFI_OK && s2 == FFI_OK && r == -5 && u == 65000, "%ld %lu", (long)r, (unsigned long)u);
  }
  {
    ffi_type *args[] = {&ffi_type_sint32, &ffi_type_double, &ffi_type_sint32, &ffi_type_double, &ffi_type_sint32, &ffi_type_double};
    int a = 1, c = 3, e = 5; double b = 0.5, d = 0.25, f = 0.125, r = 0;
    void *values[] = {&a, &b, &c, &d, &e, &f};
    ffi_status s = prep(&cif, &ffi_type_double, 6, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(six), &r, values);
    CHECK("six arguments of int and double", s == FFI_OK && r == six(a, b, c, d, e, f), "status %d, %g", s, r);
  }
  {
    ffi_type *args[16];
    int v[16]; void *values[16];
    for (int i = 0; i < 16; i++) { args[i] = &ffi_type_sint32; v[i] = i * 7 - 20; values[i] = &v[i]; }
    ffi_sarg r = 0;
    ffi_status s = prep(&cif, &ffi_type_sint32, 16, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(sixteen), &r, values);
    int direct = sixteen(v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11], v[12], v[13], v[14], v[15]);
    CHECK("sixteen int arguments", s == FFI_OK && r == direct, "status %d, %ld != %d", s, (long)r, direct);
  }
  {
    ffi_type *args[] = {&ffi_type_float};
    float x = 5.0f, r = 0;
    void *values[] = {&x};
    ffi_status s = prep(&cif, &ffi_type_float, 1, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(halve), &r, values);
    ffi_type *wargs[] = {&ffi_type_uint64, &ffi_type_sint32};
    uint64_t w = 1ull << 40, wr = 0; int32_t y = -1;
    void *wvalues[] = {&w, &y};
    ffi_status s2 = prep(&cif, &ffi_type_uint64, 2, wargs);
    if (s2 == FFI_OK) ffi_call(&cif, FFI_FN(wide), &wr, wvalues);
    CHECK("float and 64-bit results", s == FFI_OK && r == 2.5f && s2 == FFI_OK && wr == wide(w, y), "%g %llu", r, (unsigned long long)wr);
  }
  {
    char text[] = "hello";
    char *p = text; int n = 3; ffi_arg r = 0;
    ffi_type *args[] = {&ffi_type_pointer, &ffi_type_sint32};
    void *values[] = {&p, &n};
    ffi_status s = prep(&cif, &ffi_type_pointer, 2, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(advance), &r, values);
    CHECK("pointers", s == FFI_OK && (char *)(uintptr_t)r == text + 3, "status %d", s);
  }
  {
    /* What ctypes.memmove does: libc's memmove through its address. */
    char dst[8] = "-------", src[8] = "abcdefg"; char *d = dst, *sp = src; size_t n = 4; ffi_arg r = 0;
    ffi_type *args[] = {&ffi_type_pointer, &ffi_type_pointer, &ffi_type_uint32};
    void *values[] = {&d, &sp, &n};
    ffi_status s = prep(&cif, &ffi_type_pointer, 3, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(memmove), &r, values);
    CHECK("libc memmove by its address", s == FFI_OK && strcmp(dst, "abcd---") == 0 && (char *)(uintptr_t)r == dst, "%s", dst);
  }
  {
    struct one x = {1.5}, r = {0}; double k = 4;
    ffi_type *args[] = {&one_type, &ffi_type_double};
    void *values[] = {&x, &k};
    ffi_status s = prep(&cif, &one_type, 2, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(scale_one), &r, values);
    struct onei c = {'a'}, cr = {0};
    ffi_type *cargs[] = {&onei_type};
    void *cvalues[] = {&c};
    ffi_status s2 = prep(&cif, &onei_type, 1, cargs);
    if (s2 == FFI_OK) ffi_call(&cif, FFI_FN(next_char), &cr, cvalues);
    struct nest nx = {{3}}, nr = {{0}};
    ffi_type *nargs[] = {&nest_type};
    void *nvalues[] = {&nx};
    ffi_status s3 = prep(&cif, &nest_type, 1, nargs);
    if (s3 == FFI_OK) ffi_call(&cif, FFI_FN(nest_twice), &nr, nvalues);
    CHECK("structs of one element, passed and returned as it", s == FFI_OK && r.d == 6 && s2 == FFI_OK && cr.c == 'b' && s3 == FFI_OK && nr.o.d == 6,
          "%g %c %g", r.d, cr.c, nr.o.d);
  }
  {
    struct two x = {1, 2}, r = {0, 0};
    ffi_type *args[] = {&two_type};
    void *values[] = {&x};
    ffi_status s = prep(&cif, &two_type, 1, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(swap_two), &r, values);
    int k = 10; ffi_sarg sum = 0;
    ffi_type *sargs[] = {&two_type, &ffi_type_sint32};
    void *svalues[] = {&x, &k};
    ffi_status s2 = prep(&cif, &ffi_type_sint32, 2, sargs);
    if (s2 == FFI_OK) ffi_call(&cif, FFI_FN(sum_two), &sum, svalues);
    CHECK("larger structs by pointer to a copy, returned through sret", s == FFI_OK && r.a == 2 && r.b == 1 && x.a == 1 && s2 == FFI_OK && sum == 13,
          "%d %d (arg %d) %ld", r.a, r.b, x.a, (long)sum);
  }
  {
    int seed = 3; struct big r; memset(&r, 0, sizeof r);
    ffi_type *args[] = {&ffi_type_sint32};
    void *values[] = {&seed};
    ffi_status s = prep(&cif, &big_type, 1, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(big_make), &r, values);
    struct big d = big_make(seed);
    CHECK("a struct laid out from its elements", s == FFI_OK && big_type.size == sizeof(struct big) && big_type.alignment == _Alignof(struct big) &&
          r.x == d.x && r.y == d.y && memcmp(r.z, d.z, sizeof r.z) == 0, "size %zu align %u", big_type.size, big_type.alignment);
  }
  {
    struct padded x = {'A'}; int k = 1; ffi_sarg r = 0;
    ffi_type *args[] = {&padded_type, &ffi_type_sint32};
    void *values[] = {&x, &k};
    ffi_status s = prep(&cif, &ffi_type_sint32, 2, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(padded_char), &r, values);
    CHECK("a struct of one element padded past it goes by pointer", s == FFI_OK && r == 'B', "status %d, %ld", s, (long)r);
  }
  {
    long double a = 1.5L, b = 3.0L, r = 0;
    ffi_type *args[] = {&ffi_type_longdouble, &ffi_type_longdouble};
    void *values[] = {&a, &b};
    ffi_status s = prep(&cif, &ffi_type_longdouble, 2, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(ld_mul), &r, values);
    CHECK("long double as two i64, returned through sret", s == FFI_OK && r == 4.5L, "%g", (double)r);
  }
  {
    struct empty e; int x = 41; ffi_sarg r = 0; int p = 0;
    ffi_type *args[] = {&empty_type, &ffi_type_sint32};
    void *values[] = {&e, &x};
    ffi_status s = prep(&cif, &ffi_type_sint32, 2, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(after_empty), &r, values);
    int *pp = &p;
    ffi_type *vargs[] = {&ffi_type_pointer};
    void *vvalues[] = {&pp};
    ffi_status s2 = prep(&cif, &ffi_type_void, 1, vargs);
    if (s2 == FFI_OK) ffi_call(&cif, FFI_FN(nothing), NULL, vvalues);
    CHECK("an empty struct is left out; a void result", s == FFI_OK && r == 42 && s2 == FFI_OK && p == 7, "%ld %d", (long)r, p);
  }
  {
    const char *fmt = "ihdflLtop";
    int i = 1; short h = 2; double d = 0.5; float f = 0.25f; long long l = 1ll << 33; long double L = 8;
    struct two t = {3, 4}; struct one o = {0.125}; const char *str = "four";
    ffi_type *args[] = {&ffi_type_pointer, &ffi_type_sint32, &ffi_type_sint16, &ffi_type_double, &ffi_type_float, &ffi_type_sint64,
      &ffi_type_longdouble, &two_type, &one_type, &ffi_type_pointer};
    void *values[] = {&fmt, &i, &h, &d, &f, &l, &L, &t, &o, &str};
    double r = 0;
    ffi_status s = ffi_prep_cif_var(&cif, FFI_DEFAULT_ABI, 1, 10, &ffi_type_double, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(va_sum), &r, values);
    double direct = va_sum(fmt, i, h, d, f, l, L, t, o, str);
    CHECK("variadic arguments in a buffer, promoted as C promotes them", s == FFI_OK && r == direct, "status %d, %g != %g", s, r, direct);
  }
  {
    /* What printf-style calls from ctypes do: libc's snprintf through its address. */
    char buf[32]; char *b = buf; size_t n = sizeof buf; const char *fmt = "%d %s %.2f %lld"; int i = 42; const char *x = "x"; double d = 3.5;
    long long l = -7;
    ffi_type *args[] = {&ffi_type_pointer, &ffi_type_uint32, &ffi_type_pointer, &ffi_type_sint32, &ffi_type_pointer, &ffi_type_double, &ffi_type_sint64};
    void *values[] = {&b, &n, &fmt, &i, &x, &d, &l};
    ffi_sarg r = 0;
    ffi_status s = ffi_prep_cif_var(&cif, FFI_DEFAULT_ABI, 3, 7, &ffi_type_sint32, args);
    if (s == FFI_OK) ffi_call(&cif, FFI_FN(snprintf), &r, values);
    CHECK("libc snprintf by its address", s == FFI_OK && strcmp(buf, "42 x 3.50 -7") == 0 && r == 12, "%s", buf);
  }
  {
    ffi_type *five[] = {&ffi_type_sint64, &ffi_type_sint64, &ffi_type_sint64, &ffi_type_sint64, &ffi_type_sint64};
    ffi_type *many[17];
    for (int i = 0; i < 17; i++) many[i] = &ffi_type_sint32;
    ffi_type complex_type = {16, 8, FFI_TYPE_COMPLEX, NULL};
    ffi_type *cplx[] = {&complex_type};
    CHECK("signatures without a thunk are refused, not called",
          prep(&cif, &ffi_type_void, 5, five) == FFI_BAD_TYPEDEF && prep(&cif, &ffi_type_sint32, 17, many) == FFI_BAD_TYPEDEF &&
          prep(&cif, &ffi_type_void, 1, cplx) == FFI_BAD_TYPEDEF && prep(&cif, &complex_type, 0, NULL) == FFI_BAD_TYPEDEF, "");
    CHECK("another ABI is refused", ffi_prep_cif(&cif, FFI_FIRST_ABI, 0, &ffi_type_void, NULL) == FFI_BAD_ABI, "");
  }
  {
    void *code = (void *)1;
    void *closure = ffi_closure_alloc(sizeof(ffi_closure), &code);
    ffi_closure c;
    prep(&cif, &ffi_type_void, 0, NULL);
    CHECK("closures are refused: no closure memory, and preparing one fails", closure == NULL && code == NULL &&
          ffi_prep_closure_loc(&c, &cif, NULL, NULL, NULL) == FFI_BAD_ABI && FFI_CLOSURES == 0, "");
  }
  printf("%d checks, %d failed\n", checks, failed);
  return failed != 0;
}
