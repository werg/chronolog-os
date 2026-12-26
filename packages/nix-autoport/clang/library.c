/* SPDX-License-Identifier: MIT */
/* The last step of a library's link.
 *
 * wasm-ld gives a library's thread_local variables an address as in a program with one thread, and forgets that a
 * library may lie anywhere: a write to one went to the first bytes of memory. So each `global.get __tls_base` becomes a
 * call of library-tls.c's `__chronolog_tls_base`, and the data become the one segment that a library has.
 * (wasm-ld can list the places itself, with --emit-relocs, but crashes on a library that has the address of a function
 * from outside and never calls it, as most of Python's do.)
 *
 * The compiler of the OS has this built in (driver.c); the builds of Python's extension modules run it as a program:
 * library <file>, which exits with 3 for LIBRARY_NEEDS_TLS. */
#include "library.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { uint8_t *at; size_t n, room; } Bytes;
typedef struct { const uint8_t *p, *end; int bad; } Reader;
typedef struct { uint32_t offset, size; const uint8_t *at; } Segment;

static const char *file;

static int failed(const char *why) {
  fprintf(stderr, "%s: cannot finish the library: %s\n", file, why);
  return LIBRARY_FAILED;
}

static void put(Bytes *b, const void *from, size_t n) {
  if (b->n + n > b->room) {
    b->room = (b->n + n) * 2;
    b->at = realloc(b->at, b->room);
    if (b->at == NULL) { fprintf(stderr, "%s: out of memory\n", file); exit(LIBRARY_FAILED); }
  }
  if (n > 0) memcpy(b->at + b->n, from, n);
  b->n += n;
}

static void put_leb(Bytes *b, uint32_t v) {
  do {
    const uint8_t byte = (v & 0x7f) | (v > 0x7f ? 0x80 : 0);
    put(b, &byte, 1);
    v >>= 7;
  } while (v > 0);
}

static void put_section(Bytes *out, uint8_t id, const Bytes *content) {
  put(out, &id, 1);
  put_leb(out, content->n);
  put(out, content->at, content->n);
}

static uint8_t byte(Reader *r) {
  if (r->p >= r->end) { r->bad = 1; return 0; }
  return *r->p++;
}

/* A number of up to 64 bits, signed or not: the low 32 are what is asked for */
static uint32_t leb(Reader *r) {
  uint32_t v = 0;
  for (int shift = 0; shift < 70; shift += 7) {
    const uint8_t b = byte(r);
    if (shift < 32) v |= (uint32_t)(b & 0x7f) << shift;
    if (!(b & 0x80)) return v;
  }
  r->bad = 1;
  return 0;
}

/* i32.const's operand */
static uint32_t sleb(Reader *r) {
  uint32_t v = 0;
  for (int shift = 0; shift < 35; shift += 7) {
    const uint8_t b = byte(r);
    v |= (uint32_t)(b & 0x7f) << shift;
    if (!(b & 0x80)) {
      if ((b & 0x40) && shift + 7 < 32) v |= ~0u << (shift + 7);
      return v;
    }
  }
  r->bad = 1;
  return 0;
}

static Reader part(Reader *r, size_t n) {
  Reader inner = { r->p, r->p + n, 0 };
  if (n > (size_t)(r->end - r->p)) { r->bad = 1; inner.end = r->end; }
  r->p = inner.end;
  return inner;
}

static int is(Reader name, const char *text) {
  return (size_t)(name.end - name.p) == strlen(text) && memcmp(name.p, text, strlen(text)) == 0;
}

static void limits(Reader *r) {
  const uint32_t flags = leb(r);
  leb(r);
  if (flags & 1) leb(r);
}

/* i32.const n, or global.get __memory_base with or without i32.const n and i32.add: n */
static uint32_t distance(Reader *r) {
  uint32_t n = 0;
  uint8_t op = byte(r);
  if (op == 0x23) {
    leb(r);
    op = byte(r);
    if (op == 0x0b) return 0;
    if (op != 0x41) { r->bad = 1; return 0; }
    n = sleb(r);
    if (byte(r) != 0x6a) r->bad = 1;
  } else if (op == 0x41) n = sleb(r);
  else r->bad = 1;
  if (byte(r) != 0x0b) r->bad = 1;
  return n;
}

/* One instruction: 1, and what it is where that is asked for, or 0 for one that no linker input here has */
static int instruction(Reader *r, uint8_t *op, uint32_t *operand) {
  *op = byte(r);
  switch (*op) {
    case 0x02: case 0x03: case 0x04: case 0x06: /* blocks */
    case 0x07: case 0x08: case 0x09: case 0x0c: case 0x0d: case 0x10: case 0x12: case 0x14: case 0x15: case 0x18:
    case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26:
    case 0x3f: case 0x40: case 0x41: case 0x42: case 0xd0: case 0xd2: case 0xd5: case 0xd6:
      *operand = leb(r);
      return 1;
    case 0x11: case 0x13: leb(r); leb(r); return 1; /* call_indirect */
    case 0x0e: case 0x1c: /* br_table, select with types */
      for (uint32_t k = leb(r); k > 0 && !r->bad; k--) leb(r);
      if (*op == 0x0e) leb(r);
      return 1;
    case 0x1f: /* try_table */
      leb(r);
      for (uint32_t k = leb(r); k > 0 && !r->bad; k--) { if (byte(r) < 2) leb(r); leb(r); }
      return 1;
    case 0x43: part(r, 4); return 1;
    case 0x44: part(r, 8); return 1;
    case 0xfc: {
      const uint32_t sub = leb(r);
      if (sub == 8 || sub == 10 || sub == 12 || sub == 14) { leb(r); leb(r); }
      else if (sub == 9 || sub == 11 || sub == 13 || (sub >= 15 && sub <= 17)) leb(r);
      return sub <= 22;
    }
    case 0xfd: {
      const uint32_t sub = leb(r);
      if (sub == 12 || sub == 13) { part(r, 16); return 1; }
      if (sub <= 11 || (sub >= 84 && sub <= 93)) { if (leb(r) & 0x40) leb(r); leb(r); }
      if ((sub >= 21 && sub <= 34) || (sub >= 84 && sub <= 91)) byte(r);
      return 1;
    }
    case 0xfe:
      if (leb(r) == 3) { byte(r); return 1; }
      if (leb(r) & 0x40) leb(r);
      leb(r);
      return 1;
    default:
      if (*op >= 0x28 && *op <= 0x3e) { if (leb(r) & 0x40) leb(r); leb(r); return 1; }
      return *op <= 0x01 || *op == 0x05 || *op == 0x0a || *op == 0x0b || *op == 0x0f || *op == 0x19 || *op == 0x1a || *op == 0x1b ||
        (*op >= 0x45 && *op <= 0xc4) || *op == 0xd1 || *op == 0xd3 || *op == 0xd4;
  }
}

/* The code section with a call of `function` in each place that takes the global; how many those are, or -1 */
static int64_t take_from_function(Reader code, uint32_t global, uint32_t function, Bytes *out) {
  int64_t found = 0;
  const uint32_t count = leb(&code);
  put_leb(out, count);
  for (uint32_t k = 0; k < count && !code.bad; k++) {
    Reader r = part(&code, leb(&code));
    const uint8_t *from = r.p;
    Bytes body = { NULL, 0, 0 };
    for (uint32_t n = leb(&r); n > 0 && !r.bad; n--) { leb(&r); leb(&r); }
    while (r.p < r.end) {
      const uint8_t *at = r.p;
      uint8_t op;
      uint32_t operand = 0;
      if (!instruction(&r, &op, &operand) || r.bad) { free(body.at); return -1; }
      if (op != 0x23 || operand != global) continue;
      put(&body, from, at - from);
      put(&body, "\x10", 1);
      put_leb(&body, function);
      from = r.p;
      found++;
    }
    put(&body, from, r.end - from);
    put_leb(out, body.n);
    put(out, body.at, body.n);
    free(body.at);
  }
  return code.bad ? -1 : found;
}

/* A constant expression, whatever its value: a number, an address, a null reference */
static void constant(Reader *r) {
  uint8_t op;
  uint32_t operand;
  do if (!instruction(r, &op, &operand)) r->bad = 1; while (op != 0x0b && !r->bad);
}

static int finish(const uint8_t *bytes, size_t n, Bytes *out) {
  enum { NONE = -1 };
  Reader all = { bytes, bytes + n, 0 };
  if (n < 8 || memcmp(bytes, "\0asm\1\0\0", 8) != 0) return failed("it is no Wasm module");
  all.p += 8;

  /* What there is */
  int64_t tls = NONE, base_function = NONE, image_global = NONE, tls_at = NONE, image_at = NONE;
  uint32_t globals = 0, memory_base = 0, align = 0;
  int has_base = 0;
  Reader code = { NULL, NULL, 0 }, defined = { NULL, NULL, 0 };
  Segment *segments = NULL;
  uint32_t count = 0;
  while (all.p < all.end && !all.bad) {
    const uint8_t id = byte(&all);
    Reader r = part(&all, leb(&all));
    if (id == 0) {
      const Reader name = part(&r, leb(&r));
      if (is(name, "dylink.0")) {
        while (r.p < r.end && !r.bad) {
          const uint8_t kind = byte(&r);
          Reader entry = part(&r, leb(&r));
          if (kind == 1) { leb(&entry); align = leb(&entry); }
        }
      }
    } else if (id == 2) {
      for (uint32_t k = leb(&r); k > 0 && !r.bad; k--) {
        part(&r, leb(&r));
        const Reader name = part(&r, leb(&r));
        const uint8_t kind = byte(&r);
        if (kind == 0) leb(&r);
        else if (kind == 1) { byte(&r); limits(&r); }
        else if (kind == 2) limits(&r);
        else if (kind == 3) {
          byte(&r); byte(&r);
          if (is(name, "__memory_base")) { memory_base = globals; has_base = 1; }
          globals++;
        } else if (kind == 4) { byte(&r); leb(&r); }
        else r.bad = 1;
      }
    } else if (id == 6) defined = r;
    else if (id == 7) {
      for (uint32_t k = leb(&r); k > 0 && !r.bad; k--) {
        const Reader name = part(&r, leb(&r));
        const uint8_t kind = byte(&r);
        const uint32_t index = leb(&r);
        if (kind == 3 && is(name, "__tls_base")) tls = index;
        if (kind == 0 && is(name, "__chronolog_tls_base")) base_function = index;
        if (kind == 3 && is(name, "__chronolog_tls_image")) image_global = index;
      }
    } else if (id == 10) code = r;
    else if (id == 11) {
      count = leb(&r);
      if (count > (size_t)(r.end - r.p)) return failed("its data section is not whole");
      segments = calloc(count + 1, sizeof *segments);
      if (segments == NULL) return failed("out of memory");
      for (uint32_t k = 0; k < count && !r.bad; k++) {
        if (leb(&r) != 0) return failed("it has a data segment without an address");
        segments[k].offset = distance(&r);
        const Reader content = part(&r, leb(&r));
        segments[k].size = content.end - content.p;
        segments[k].at = content.p;
      }
    }
    if (r.bad) return failed("a section is not as expected");
  }
  if (all.bad) return failed("it is not whole");
  if (count > 0 && !has_base) return failed("its data have a fixed address");

  /* The values of the two globals */
  if (defined.p != NULL) {
    const uint32_t own = leb(&defined);
    for (uint32_t k = 0; k < own && !defined.bad; k++) {
      byte(&defined); byte(&defined);
      const int wanted = (int64_t)globals + k == tls || (int64_t)globals + k == image_global;
      const uint32_t value = wanted ? distance(&defined) : 0;
      if (!wanted) constant(&defined);
      if ((int64_t)globals + k == tls) tls_at = value;
      if ((int64_t)globals + k == image_global) image_at = value;
    }
    if (defined.bad) return failed("a global is not as expected");
  }

  /* The data as one segment, up to the last byte that is not zero */
  size_t end = 0;
  uint32_t tls_size = 0;
  for (uint32_t k = 0; k < count; k++) {
    if (segments[k].offset > 0x40000000 || segments[k].size > 0x40000000) return failed("a data segment lies too far away");
    if (segments[k].offset + segments[k].size > end) end = segments[k].offset + segments[k].size;
    if (tls_at == segments[k].offset && segments[k].size > 0) tls_size = segments[k].size;
  }
  uint8_t *data = calloc(end + 1, 1);
  if (data == NULL) return failed("out of memory");
  for (uint32_t k = 0; k < count; k++) if (segments[k].size > 0) memcpy(data + segments[k].offset, segments[k].at, segments[k].size);

  Bytes threaded = { NULL, 0, 0 };
  const int64_t uses = tls == NONE || code.p == NULL ? 0 : take_from_function(code, tls, base_function == NONE ? 0 : base_function, &threaded);
  if (uses < 0) return failed("it has an instruction that is not known here");
  if (uses > 0) {
    if (base_function == NONE || image_global == NONE) { free(threaded.at); free(data); free(segments); return LIBRARY_NEEDS_TLS; }
    if (tls_size == 0 || image_at < 0 || (size_t)image_at + 16 > end) return failed("its thread_local variables were not found");
    /* Whatever they need, their place in the library has */
    uint32_t aligned = 1u << (align < 16 ? align : 16);
    while (aligned > 1 && tls_at % aligned != 0) aligned /= 2;
    const uint32_t image[4] = { image_at, tls_at, tls_size, aligned < 4 ? 4 : aligned };
    for (int k = 0; k < 16; k++) data[image_at + k] = image[k / 4] >> 8 * (k % 4);
  }
  while (end > 0 && data[end - 1] == 0) end--;

  /* The module again, without what is not needed any more */
  put(out, bytes, 8);
  all = (Reader){ bytes + 8, bytes + n, 0 };
  while (all.p < all.end) {
    const uint8_t *from = all.p;
    const uint8_t id = byte(&all);
    Reader r = part(&all, leb(&all));
    const Reader whole = r;
    Bytes section = { NULL, 0, 0 };
    if (id == 0) {
      const Reader name = part(&r, leb(&r));
      if (is(name, "name")) {
        put(&section, whole.p, r.p - whole.p);
        while (r.p < r.end) { /* all but the names of data segments */
          const uint8_t *entry = r.p;
          const uint8_t kind = byte(&r);
          part(&r, leb(&r));
          if (kind != 9) put(&section, entry, r.p - entry);
        }
        put_section(out, id, &section);
        free(section.at);
        continue;
      }
    } else if (id == 7) {
      Bytes kept = { NULL, 0, 0 };
      uint32_t left = 0;
      for (uint32_t k = leb(&r); k > 0; k--) {
        const uint8_t *entry = r.p;
        const Reader name = part(&r, leb(&r));
        const uint8_t kind = byte(&r);
        leb(&r);
        if ((kind == 3 && (is(name, "__tls_base") || is(name, "__chronolog_tls_image"))) || (kind == 0 && is(name, "__chronolog_tls_base"))) continue;
        put(&kept, entry, r.p - entry);
        left++;
      }
      put_leb(&section, left);
      put(&section, kept.at, kept.n);
      put_section(out, id, &section);
      free(kept.at);
      free(section.at);
      continue;
    } else if (id == 10 && uses > 0) {
      put_section(out, id, &threaded);
      continue;
    } else if (id == 11 || id == 12) {
      if (id == 12) put_leb(&section, count > 0);
      else {
        put_leb(&section, count > 0);
        if (count > 0) {
          put_leb(&section, 0);
          put(&section, "\x23", 1);
          put_leb(&section, memory_base);
          put(&section, "\x0b", 1);
          put_leb(&section, end);
          put(&section, data, end);
        }
      }
      put_section(out, id, &section);
      free(section.at);
      continue;
    }
    put(out, from, all.p - from);
  }
  free(threaded.at);
  free(data);
  free(segments);
  return LIBRARY_DONE;
}

static Bytes whole_file(const char *path) {
  Bytes in = { NULL, 0, 0 };
  static uint8_t buffer[65536];
  FILE *f = fopen(path, "rb");
  if (f == NULL) return in;
  for (size_t got; (got = fread(buffer, 1, sizeof buffer, f)) > 0;) put(&in, buffer, got);
  fclose(f);
  return in;
}

int library_loads(const char *path) {
  file = path;
  Bytes in = whole_file(path);
  if (in.n < 8) { free(in.at); return 0; }
  Reader all = { in.at + 8, in.at + in.n, 0 };
  int found = 0;
  while (all.p < all.end && !all.bad && !found) {
    const uint8_t id = byte(&all);
    Reader r = part(&all, leb(&all));
    if (id != 2) continue;
    for (uint32_t k = leb(&r); k > 0 && !r.bad && !found; k--) {
      const Reader module = part(&r, leb(&r)), name = part(&r, leb(&r));
      const uint8_t kind = byte(&r);
      found = kind == 0 && is(module, "env") && (is(name, "dlopen") || is(name, "dlsym") || is(name, "dladdr"));
      if (kind == 0) leb(&r);
      else if (kind == 1) { byte(&r); limits(&r); }
      else if (kind == 2) limits(&r);
      else { byte(&r); leb(&r); }
    }
  }
  free(in.at);
  return found;
}

static const char OBJECTS[] = "chronolog.objects";

int library_keep(const char *path, const char *object) {
  Bytes in = whole_file(object), content = { NULL, 0, 0 }, section = { NULL, 0, 0 };
  if (in.at == NULL) return LIBRARY_FAILED;
  put_leb(&content, sizeof OBJECTS - 1);
  put(&content, OBJECTS, sizeof OBJECTS - 1);
  put(&content, in.at, in.n);
  put_section(&section, 0, &content);
  FILE *f = fopen(path, "ab");
  const int kept = f != NULL && fwrite(section.at, 1, section.n, f) == section.n;
  if (f == NULL || fclose(f) != 0 || !kept) return failed("it cannot be written");
  free(in.at);
  free(content.at);
  free(section.at);
  return LIBRARY_DONE;
}

int library_objects(const char *path, const char *object) {
  Bytes in = whole_file(path);
  int found = 0;
  if (in.n > 8 && memcmp(in.at, "\0asm", 4) == 0) {
    Reader all = { in.at + 8, in.at + in.n, 0 };
    while (all.p < all.end && !all.bad && !found) {
      const uint8_t id = byte(&all);
      Reader r = part(&all, leb(&all));
      if (id != 0 || !is(part(&r, leb(&r)), OBJECTS) || r.bad) continue;
      FILE *f = fopen(object, "wb");
      const size_t n = r.end - r.p;
      found = f != NULL && fwrite(r.p, 1, n, f) == n;
      if (f != NULL && fclose(f) != 0) found = 0;
    }
  }
  free(in.at);
  return found;
}

int library_finish(const char *path) {
  file = path;
  Bytes in = whole_file(path), out = { NULL, 0, 0 };
  if (in.at == NULL) return failed("it cannot be read");
  const int result = finish(in.at, in.n, &out);
  if (result != LIBRARY_DONE) { free(in.at); return result; }
  FILE *f = fopen(path, "wb");
  if (f == NULL || fwrite(out.at, 1, out.n, f) != out.n || fclose(f) != 0) return failed("it cannot be written");
  free(in.at);
  free(out.at);
  return LIBRARY_DONE;
}

#ifdef LIBRARY_MAIN
int main(int argc, char **argv) {
  if (argc != 2) { fprintf(stderr, "usage: library <file>\n"); return 2; }
  return library_finish(argv[1]);
}
#endif
