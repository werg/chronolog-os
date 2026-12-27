/* SPDX-License-Identifier: MIT */
/* Real Part 6.1 wasm64 + Binaryen --memory64-lowering benchmark & correctness trial.
 * Freestanding C (zero libc dependency) exercising pointer-heavy binary tree operations
 * and 64-bit bit-stream packing (like zstd) under both wasm32 and lowered wasm64. */
#include <stddef.h>
#include <stdint.h>

typedef struct Node {
  uint64_t key;
  uint64_t hash;
  struct Node *left;
  struct Node *right;
} Node;

static Node pool[16384];

static uint64_t mix64(uint64_t x) {
  x ^= x >> 30;
  x *= 0xbf58476d1ce4e5b9ULL;
  x ^= x >> 27;
  x *= 0x94d049bb133111ebULL;
  x ^= x >> 31;
  return x;
}

static Node *insert(Node *root, Node *slot) {
  if (!root) return slot;
  Node *cur = root;
  for (;;) {
    if (slot->key < cur->key) {
      if (!cur->left) { cur->left = slot; break; }
      cur = cur->left;
    } else {
      if (!cur->right) { cur->right = slot; break; }
      cur = cur->right;
    }
  }
  return root;
}

static uint64_t checksum_tree(const Node *n, uint64_t depth) {
  if (!n) return 0;
  uint64_t acc = mix64(n->key ^ (depth * 0x9e3779b97f4a7c15ULL) ^ n->hash);
  acc ^= checksum_tree(n->left, depth + 1) * 31ULL;
  acc ^= checksum_tree(n->right, depth + 1) * 131ULL;
  return acc;
}

__attribute__((export_name("ptr_size"))) uint32_t ptr_size(void) { return (uint32_t)sizeof(void *); }
__attribute__((export_name("long_size"))) uint32_t long_size(void) { return (uint32_t)sizeof(long); }

__attribute__((export_name("run_bench")))
uint64_t run_bench(void) {
  Node *root = NULL;
  uint64_t state = 0x123456789abcdef0ULL;
  for (int i = 0; i < 16384; i++) {
    pool[i].left = NULL;
    pool[i].right = NULL;
    state = mix64(state + (uint64_t)i);
    pool[i].key = state;
    pool[i].hash = mix64(state ^ (uint64_t)i);
    root = insert(root, &pool[i]);
  }
  uint64_t tree_sum = checksum_tree(root, 1);
  uint64_t bitbuf = 0, bitacc = 0;
  int bits = 0;
  for (int i = 0; i < 16384; i++) {
    uint64_t sym = pool[i].key & 0x1ffULL;
    bitbuf |= sym << bits;
    bits += 9;
    while (bits >= 32) {
      bitacc = mix64(bitacc ^ (bitbuf & 0xffffffffULL));
      bitbuf >>= 32;
      bits -= 32;
    }
  }
  return tree_sum ^ bitacc;
}
