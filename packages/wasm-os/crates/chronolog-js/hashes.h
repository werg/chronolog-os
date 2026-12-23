/* SPDX-License-Identifier: MIT */
/* The digests of node:crypto, HMAC, PBKDF2 and scrypt: small and plain. */
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

enum { H_MD5, H_SHA1, H_SHA224, H_SHA256, H_SHA384, H_SHA512, H_RMD160, H_COUNT };
static const struct { const char *name; uint8_t size, block, state, word, big; } HASHES[] = {
    {"md5", 16, 64, 16, 4, 0}, {"sha1", 20, 64, 20, 4, 1}, {"sha224", 28, 64, 32, 4, 1}, {"sha256", 32, 64, 32, 4, 1},
    {"sha384", 48, 128, 64, 8, 1}, {"sha512", 64, 128, 64, 8, 1}, {"ripemd160", 20, 64, 20, 4, 0},
};
typedef struct { int kind; union { uint32_t w[8]; uint64_t d[8]; } h; uint64_t length; uint32_t used; uint8_t buffer[128]; } Hash;

#define ROL(x, n) ((uint32_t)(x) << (n) | (uint32_t)(x) >> (32 - (n)))
#define ROR(x, n) ROL(x, 32 - (n))
#define ROR64(x, n) ((uint64_t)(x) >> (n) | (uint64_t)(x) << (64 - (n)))
static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
static uint32_t le32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }
static const uint64_t K512[80] = {
    0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc, 0x3956c25bf348b538, 0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118,
    0xd807aa98a3030242, 0x12835b0145706fbe, 0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2, 0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235, 0xc19bf174cf692694,
    0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65, 0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5,
    0x983e5152ee66dfab, 0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4, 0xc6e00bf33da88fc2, 0xd5a79147930aa725, 0x06ca6351e003826f, 0x142929670a0e6e70,
    0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed, 0x53380d139d95b3df, 0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
    0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30, 0xd192e819d6ef5218, 0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8,
    0x19a4c116b8d2d0c8, 0x1e376c085141ab53, 0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8, 0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373, 0x682e6ff3d6b2b8a3,
    0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec, 0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b,
    0xca273eceea26619c, 0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178, 0x06f067aa72176fba, 0x0a637dc5a2c898a6, 0x113f9804bef90dae, 0x1b710b35131c471b,
    0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc, 0x431d67c49c100d4c, 0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817 };

static void md5_block(uint32_t *h, const uint8_t *p) {
    static const uint8_t S[] = {7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21};
    static const uint32_t K[64] = {
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391 };
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3];
    for (int i = 0; i < 64; i++) {
        uint32_t f, g;
        if (i < 16) f = (b & c) | (~b & d), g = i;
        else if (i < 32) f = (d & b) | (~d & c), g = (5 * i + 1) & 15;
        else if (i < 48) f = b ^ c ^ d, g = (3 * i + 5) & 15;
        else f = c ^ (b | ~d), g = (7 * i) & 15;
        uint32_t t = d;
        d = c; c = b;
        b += ROL(a + f + K[i] + le32(p + 4 * g), S[i / 16 * 4 + i % 4]);
        a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d;
}
static void sha1_block(uint32_t *h, const uint8_t *p) {
    uint32_t w[80], a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
        w[i] = i < 16 ? be32(p + 4 * i) : ROL(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        uint32_t f = i < 20 ? ((b & c) | (~b & d)) + 0x5a827999 : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1 : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc : (b ^ c ^ d) + 0xca62c1d6;
        uint32_t t = ROL(a, 5) + f + e + w[i];
        e = d; d = c; c = ROL(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
}
static void sha256_block(uint32_t *h, const uint8_t *p) {
    uint32_t w[64], s[8];
    memcpy(s, h, 32);
    for (int i = 0; i < 64; i++) {
        if (i < 16) w[i] = be32(p + 4 * i);
        else {
            uint32_t x = w[i - 15], y = w[i - 2];
            w[i] = w[i - 16] + (ROR(x, 7) ^ ROR(x, 18) ^ x >> 3) + w[i - 7] + (ROR(y, 17) ^ ROR(y, 19) ^ y >> 10);
        }
        uint32_t t = s[7] + (ROR(s[4], 6) ^ ROR(s[4], 11) ^ ROR(s[4], 25)) + ((s[4] & s[5]) ^ (~s[4] & s[6])) + (uint32_t)(K512[i] >> 32) + w[i];
        uint32_t u = (ROR(s[0], 2) ^ ROR(s[0], 13) ^ ROR(s[0], 22)) + ((s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]));
        memmove(s + 1, s, 28);
        s[4] += t;
        s[0] = t + u;
    }
    for (int i = 0; i < 8; i++) h[i] += s[i];
}
static void sha512_block(uint64_t *h, const uint8_t *p) {
    uint64_t w[80], s[8];
    memcpy(s, h, 64);
    for (int i = 0; i < 80; i++) {
        if (i < 16) w[i] = (uint64_t)be32(p + 8 * i) << 32 | be32(p + 8 * i + 4);
        else {
            uint64_t x = w[i - 15], y = w[i - 2];
            w[i] = w[i - 16] + (ROR64(x, 1) ^ ROR64(x, 8) ^ x >> 7) + w[i - 7] + (ROR64(y, 19) ^ ROR64(y, 61) ^ y >> 6);
        }
        uint64_t t = s[7] + (ROR64(s[4], 14) ^ ROR64(s[4], 18) ^ ROR64(s[4], 41)) + ((s[4] & s[5]) ^ (~s[4] & s[6])) + K512[i] + w[i];
        uint64_t u = (ROR64(s[0], 28) ^ ROR64(s[0], 34) ^ ROR64(s[0], 39)) + ((s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]));
        memmove(s + 1, s, 56);
        s[4] += t;
        s[0] = t + u;
    }
    for (int i = 0; i < 8; i++) h[i] += s[i];
}
static void rmd160_block(uint32_t *h, const uint8_t *p) {
    static const uint8_t R[2][80] = {
        {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8, 3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12, 1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2, 4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13},
        {5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12, 6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2, 15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13, 8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14, 12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11}};
    static const uint8_t S[2][80] = {
        {11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8, 7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12, 11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5, 11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12, 9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6},
        {8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6, 9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11, 9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5, 15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8, 8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11}};
    static const uint32_t K[2][5] = {{0, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xa953fd4e}, {0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0}};
    uint32_t v[2][5];
    for (int l = 0; l < 2; l++) {
        uint32_t *s = v[l];
        memcpy(s, h, 20);
        for (int i = 0; i < 80; i++) {
            uint32_t b = s[1], c = s[2], d = s[3], f;
            switch (l ? 4 - i / 16 : i / 16) {
            case 0: f = b ^ c ^ d; break;
            case 1: f = (b & c) | (~b & d); break;
            case 2: f = (b | ~c) ^ d; break;
            case 3: f = (b & d) | (c & ~d); break;
            default: f = b ^ (c | ~d);
            }
            uint32_t t = ROL(s[0] + f + le32(p + 4 * R[l][i]) + K[l][i / 16], S[l][i]) + s[4];
            s[0] = s[4]; s[4] = d; s[3] = ROL(c, 10); s[2] = b; s[1] = t;
        }
    }
    uint32_t t = h[1] + v[0][2] + v[1][3];
    h[1] = h[2] + v[0][3] + v[1][4];
    h[2] = h[3] + v[0][4] + v[1][0];
    h[3] = h[4] + v[0][0] + v[1][1];
    h[4] = h[0] + v[0][1] + v[1][2];
    h[0] = t;
}
static void hash_block(Hash *s, const uint8_t *p) {
    switch (s->kind) {
    case H_MD5: md5_block(s->h.w, p); break;
    case H_SHA1: sha1_block(s->h.w, p); break;
    case H_SHA224: case H_SHA256: sha256_block(s->h.w, p); break;
    case H_RMD160: rmd160_block(s->h.w, p); break;
    default: sha512_block(s->h.d, p);
    }
}
static void hash_start(Hash *s, int kind) {
    static const uint32_t SMALL[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
    static const uint32_t H224[8] = {0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4};
    static const uint64_t H512[8] = {0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1, 0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179};
    static const uint64_t H384[8] = {0xcbbb9d5dc1059ed8, 0x629a292a367cd507, 0x9159015a3070dd17, 0x152fecd8f70e5939, 0x67332667ffc00b31, 0x8eb44a8768581511, 0xdb0c2e0d64f98fa7, 0x47b5481dbefa4fa4};
    memset(s, 0, sizeof *s);
    s->kind = kind;
    if (kind == H_SHA224) memcpy(s->h.w, H224, 32);
    else if (kind == H_SHA256) for (int i = 0; i < 8; i++) s->h.w[i] = (uint32_t)(H512[i] >> 32);
    else if (kind == H_SHA384) memcpy(s->h.d, H384, 64);
    else if (kind == H_SHA512) memcpy(s->h.d, H512, 64);
    else memcpy(s->h.w, SMALL, 20);
}
static void hash_add(Hash *s, const uint8_t *p, size_t n) {
    uint32_t block = HASHES[s->kind].block;
    s->length += n;
    if (s->used) {
        uint32_t take = block - s->used < n ? block - s->used : (uint32_t)n;
        memcpy(s->buffer + s->used, p, take);
        s->used += take; p += take; n -= take;
        if (s->used < block) return;
        hash_block(s, s->buffer);
        s->used = 0;
    }
    for (; n >= block; p += block, n -= block) hash_block(s, p);
    if (n) memcpy(s->buffer, p, n);
    s->used = (uint32_t)n;
}
static void hash_end(Hash *s, uint8_t *out) {
    uint32_t block = HASHES[s->kind].block, big = HASHES[s->kind].big, word = HASHES[s->kind].word;
    uint64_t bits = s->length * 8;
    s->buffer[s->used++] = 0x80;
    if (s->used > block - block / 8) { memset(s->buffer + s->used, 0, block - s->used); hash_block(s, s->buffer); s->used = 0; }
    memset(s->buffer + s->used, 0, block - s->used);
    for (int i = 0; i < 8; i++) s->buffer[block - 8 + i] = (uint8_t)(bits >> 8 * (big ? 7 - i : i));
    hash_block(s, s->buffer);
    for (uint32_t i = 0; i < HASHES[s->kind].size; i++) {
        uint64_t v = word == 8 ? s->h.d[i / 8] : s->h.w[i / 4];
        out[i] = (uint8_t)(v >> 8 * (big ? word - 1 - i % word : i % word));
    }
}
typedef struct { Hash inner, outer; } Hmac;
static void hmac_start(Hmac *m, int kind, const uint8_t *key, size_t n) {
    uint32_t block = HASHES[kind].block;
    uint8_t k[128] = {0}, pad[128];
    if (n > block) { Hash h; hash_start(&h, kind); hash_add(&h, key, n); hash_end(&h, k); }
    else if (n) memcpy(k, key, n);
    for (int side = 0; side < 2; side++) {
        for (uint32_t i = 0; i < block; i++) pad[i] = k[i] ^ (side ? 0x5c : 0x36);
        Hash *h = side ? &m->outer : &m->inner;
        hash_start(h, kind);
        hash_add(h, pad, block);
    }
}
static void hmac_end(Hmac *m, uint8_t *out) {
    uint8_t digest[64];
    int kind = m->inner.kind;
    hash_end(&m->inner, digest);
    hash_add(&m->outer, digest, HASHES[kind].size);
    hash_end(&m->outer, out);
}
static void pbkdf2(int kind, const uint8_t *password, size_t password_len, const uint8_t *salt, size_t salt_len, uint32_t rounds, uint8_t *out, size_t len) {
    Hmac keyed;
    uint32_t size = HASHES[kind].size;
    hmac_start(&keyed, kind, password, password_len);
    for (uint32_t i = 1; len; i++) {
        uint8_t u[64], t[64], index[4] = {i >> 24, i >> 16, i >> 8, i};
        Hmac m = keyed;
        hash_add(&m.inner, salt, salt_len);
        hash_add(&m.inner, index, 4);
        hmac_end(&m, u);
        memcpy(t, u, size);
        for (uint32_t r = 1; r < rounds; r++) {
            m = keyed;
            hash_add(&m.inner, u, size);
            hmac_end(&m, u);
            for (uint32_t j = 0; j < size; j++) t[j] ^= u[j];
        }
        size_t take = len < size ? len : size;
        memcpy(out, t, take);
        out += take;
        len -= take;
    }
}
static void salsa8(uint32_t *b) {
    uint32_t x[16];
    memcpy(x, b, 64);
    for (int i = 0; i < 4; i++) {
#define QR(a, b, c, d) x[b] ^= ROL(x[a] + x[d], 7); x[c] ^= ROL(x[b] + x[a], 9); x[d] ^= ROL(x[c] + x[b], 13); x[a] ^= ROL(x[d] + x[c], 18)
        QR(0, 4, 8, 12); QR(5, 9, 13, 1); QR(10, 14, 2, 6); QR(15, 3, 7, 11);
        QR(0, 1, 2, 3); QR(5, 6, 7, 4); QR(10, 11, 8, 9); QR(15, 12, 13, 14);
    }
    for (int i = 0; i < 16; i++) b[i] += x[i];
}
static void block_mix(uint32_t *b, uint32_t *y, uint32_t r) {
    uint32_t x[16];
    memcpy(x, b + (2 * r - 1) * 16, 64);
    for (uint32_t i = 0; i < 2 * r; i++) {
        for (int j = 0; j < 16; j++) x[j] ^= b[i * 16 + j];
        salsa8(x);
        memcpy(y + (i / 2 + (i & 1 ? r : 0)) * 16, x, 64);
    }
    memcpy(b, y, 128 * r);
}
static int scrypt(const uint8_t *password, size_t password_len, const uint8_t *salt, size_t salt_len, uint32_t n, uint32_t r, uint32_t p, uint8_t *out, size_t len) {
    size_t words = 32 * (size_t)r;
    uint32_t *b = malloc(words * 4 * p), *v = malloc(words * 4 * n), *y = malloc(words * 4);
    int ok = b && v && y;
    if (ok) {
        pbkdf2(H_SHA256, password, password_len, salt, salt_len, 1, (uint8_t *)b, words * 4 * p);
        for (uint32_t i = 0; i < p; i++) {
            uint32_t *x = b + i * words;
            for (uint32_t j = 0; j < n; j++) { memcpy(v + j * words, x, words * 4); block_mix(x, y, r); }
            for (uint32_t j = 0; j < n; j++) {
                uint32_t *from = v + (x[words - 16] & (n - 1)) * words;
                for (size_t k = 0; k < words; k++) x[k] ^= from[k];
                block_mix(x, y, r);
            }
        }
        pbkdf2(H_SHA256, password, password_len, (uint8_t *)b, words * 4 * p, 1, out, len);
    }
    free(b); free(v); free(y);
    return ok;
}
