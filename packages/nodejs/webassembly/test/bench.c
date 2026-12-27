// SPDX-License-Identifier: MIT
// Work for bench-main.cc: as a module of its own (translated, or in another engine), or linked into the program
#include <stdint.h>
#include <stddef.h>
#ifdef GUEST
#define EXPORT
#else
#define EXPORT __attribute__((visibility("default")))
#endif
static uint32_t rnd = 1; static uint32_t next(void) { rnd = rnd * 1664525u + 1013904223u; return rnd >> 8; }
static uint8_t text[1 << 16]; static uint32_t words[1 << 15]; static double a[96][96], b[96][96], c[96][96];

EXPORT uint32_t bench_hash(uint32_t n) { // sha-256's mixing over a buffer
  uint32_t h[8] = {1, 2, 3, 4, 5, 6, 7, 8}, w[64];
  for (uint32_t r = 0; r < n; r++) for (size_t at = 0; at + 64 <= sizeof text; at += 64) {
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)text[at + 4 * i] << 24 | (uint32_t)text[at + 4 * i + 1] << 16 | (uint32_t)text[at + 4 * i + 2] << 8 | text[at + 4 * i + 3];
    for (int i = 16; i < 64; i++) { uint32_t x = w[i - 15], y = w[i - 2]; w[i] = w[i - 16] + ((x >> 7 | x << 25) ^ (x >> 18 | x << 14) ^ x >> 3) + w[i - 7] + ((y >> 17 | y << 15) ^ (y >> 19 | y << 13) ^ y >> 10); }
    uint32_t s[8]; for (int i = 0; i < 8; i++) s[i] = h[i];
    for (int i = 0; i < 64; i++) {
      uint32_t t1 = s[7] + ((s[4] >> 6 | s[4] << 26) ^ (s[4] >> 11 | s[4] << 21) ^ (s[4] >> 25 | s[4] << 7)) + ((s[4] & s[5]) ^ (~s[4] & s[6])) + 0x428a2f98u * (uint32_t)i + w[i];
      uint32_t t2 = ((s[0] >> 2 | s[0] << 30) ^ (s[0] >> 13 | s[0] << 19) ^ (s[0] >> 22 | s[0] << 10)) + ((s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]));
      for (int k = 7; k > 0; k--) s[k] = s[k - 1];
      s[4] += t1; s[0] = t1 + t2;
    }
    for (int i = 0; i < 8; i++) h[i] += s[i];
  }
  return h[0];
}
static int less(uint32_t x, uint32_t y) { return x < y; } static int more(uint32_t x, uint32_t y) { return x > y; }
int (*volatile order[2])(uint32_t, uint32_t) = {less, more};
static void sort(uint32_t *v, int lo, int hi, int (*f)(uint32_t, uint32_t)) { // calls through the table
  while (lo < hi) {
    uint32_t p = v[(lo + hi) / 2]; int i = lo, j = hi;
    while (i <= j) { while (f(v[i], p)) i++; while (f(p, v[j])) j--; if (i <= j) { uint32_t t = v[i]; v[i] = v[j]; v[j] = t; i++; j--; } }
    if (j - lo < hi - i) { sort(v, lo, j, f); lo = i; } else { sort(v, i, hi, f); hi = j; }
  }
}
EXPORT uint32_t bench_sort(uint32_t n) {
  uint32_t s = 0; for (uint32_t r = 0; r < n; r++) { for (int i = 0; i < 1 << 15; i++) words[i] = next(); sort(words, 0, (1 << 15) - 1, order[r & 1]); s += words[100]; } return s;
}
EXPORT uint32_t bench_matrix(uint32_t n) {
  for (int i = 0; i < 96; i++) for (int j = 0; j < 96; j++) { a[i][j] = i + j; b[i][j] = i - j; }
  for (uint32_t r = 0; r < n; r++) for (int i = 0; i < 96; i++) for (int j = 0; j < 96; j++) { double s = 0; for (int k = 0; k < 96; k++) s += a[i][k] * b[k][j]; c[i][j] = s; }
  return (uint32_t)c[5][7];
}
static uint32_t fib(uint32_t n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
EXPORT uint32_t bench_calls(uint32_t n) { return fib(n); }
struct node { struct node *next; uint32_t key, value; }; static struct node nodes[8192], *heads[1024];
EXPORT uint32_t bench_map(uint32_t n) { // small loads through pointers
  uint32_t s = 0;
  for (int i = 0; i < 1024; i++) heads[i] = 0;
  for (uint32_t i = 0; i < 8192; i++) { nodes[i].key = i * 7; nodes[i].value = i; struct node **h = &heads[i * 7 * 2654435761u >> 22]; nodes[i].next = *h; *h = &nodes[i]; }
  for (uint32_t r = 0; r < n; r++) for (uint32_t i = 0; i < 8192; i++) for (struct node *p = heads[i * 7 * 2654435761u >> 22]; p; p = p->next) if (p->key == i * 7) { s += p->value; break; }
  return s;
}
