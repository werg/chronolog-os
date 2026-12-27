/* Text between JavaScript's strings (one or two bytes a unit) and native code's (UTF-8, Latin-1, UTF-16), eight characters at a time where they
   are ASCII. For C and C++. Lone surrogates become U+FFFD in UTF-8, and so does each maximal part of a wrong sequence (WHATWG Encoding). */
#ifndef JS_TEXT_H
#define JS_TEXT_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

typedef uint8_t js_text8 __attribute__((vector_size(8), aligned(1), may_alias));
typedef uint16_t js_text16 __attribute__((vector_size(16), aligned(2), may_alias));
#ifdef __wasm__
#define JS_TEXT static __attribute__((unused, target("simd128")))
#else
#define JS_TEXT static __attribute__((unused))
#endif
#define JS_TEXT_HIGH8 0x8080808080808080u  /* bytes that aren't ASCII */
#define JS_TEXT_HIGH16 0xff80ff80ff80ff80u /* units that aren't */
#define JS_TEXT_WIDE 0xff00ff00ff00ff00u   /* units above Latin-1 */

static inline uint64_t js_text_word(const void *at) { uint64_t w; memcpy(&w, at, 8); return w; }

/* The length of the run of ASCII at the start. */
JS_TEXT size_t js_text_ascii(const uint8_t *s, size_t n) {
    size_t i = 0;
    for (; i + 8 <= n; i += 8) {
        uint64_t w = js_text_word(s + i) & JS_TEXT_HIGH8;
        if (w) return i + ((size_t)__builtin_ctzll(w) >> 3);
    }
    while (i < n && s[i] < 0x80) i++;
    return i;
}
/* How many bytes from 0x80 on there are. */
JS_TEXT size_t js_text_high(const uint8_t *s, size_t n) {
    size_t i = 0, high = 0;
    for (; i + 8 <= n; i += 8) high += (size_t)__builtin_popcountll(js_text_word(s + i) & JS_TEXT_HIGH8);
    for (; i < n; i++) high += s[i] >> 7;
    return high;
}
/* Whether every unit is one of Latin-1. */
JS_TEXT bool js_text_narrow(const uint16_t *s, size_t n) {
    size_t i = 0;
    for (; i + 4 <= n; i += 4) if (js_text_word(s + i) & JS_TEXT_WIDE) return false;
    for (; i < n; i++) if (s[i] > 0xff) return false;
    return true;
}
JS_TEXT void js_text_widen(const uint8_t *s, size_t n, uint16_t *out) {
    size_t i = 0;
    for (; i + 8 <= n; i += 8) *(js_text16 *)(out + i) = __builtin_convertvector(*(const js_text8 *)(s + i), js_text16);
    for (; i < n; i++) out[i] = s[i];
}
/* The low byte of each unit. */
JS_TEXT void js_text_cut(const uint16_t *s, size_t n, uint8_t *out) {
    size_t i = 0;
    for (; i + 8 <= n; i += 8) *(js_text8 *)(out + i) = __builtin_convertvector(*(const js_text16 *)(s + i), js_text8);
    for (; i < n; i++) out[i] = (uint8_t)s[i];
}

/* UTF-8 to UTF-16; `out` has room for `n` units. How many it wrote. */
JS_TEXT size_t js_text_from_utf8(const uint8_t *s, size_t n, uint16_t *out) {
    size_t i = 0, o = 0;
    while (i < n) {
        uint32_t c = s[i], low = 0x80, high = 0xbf;
        int more;
        if (c < 0x80) {
            uint64_t w = 0;
            for (; i + 8 <= n; i += 8, o += 8) {
                *(js_text16 *)(out + o) = __builtin_convertvector(*(const js_text8 *)(s + i), js_text16);
                w = js_text_word(s + i) & JS_TEXT_HIGH8;
                if (w) break;
            }
            if (w) { size_t run = (size_t)__builtin_ctzll(w) >> 3; i += run; o += run; }
            else while (i < n && s[i] < 0x80) out[o++] = s[i++];
            continue;
        }
        i++;
        if (c >= 0xc2 && c <= 0xdf) { more = 1; c &= 0x1f; }
        else if (c >= 0xe0 && c <= 0xef) { more = 2; if (c == 0xe0) low = 0xa0; if (c == 0xed) high = 0x9f; c &= 0xf; }
        else if (c >= 0xf0 && c <= 0xf4) { more = 3; if (c == 0xf0) low = 0x90; if (c == 0xf4) high = 0x8f; c &= 7; }
        else { out[o++] = 0xfffd; continue; }
        for (; more > 0 && i < n && s[i] >= low && s[i] <= high; more--, low = 0x80, high = 0xbf) c = c << 6 | (s[i++] & 0x3f);
        if (more > 0) out[o++] = 0xfffd;
        else if (c < 0x10000) out[o++] = (uint16_t)c;
        else { c -= 0x10000; out[o++] = (uint16_t)(0xd800 + (c >> 10)); out[o++] = (uint16_t)(0xdc00 + (c & 0x3ff)); }
    }
    return o;
}

/* The bytes a string has in UTF-8. */
JS_TEXT size_t js_text_utf8_length(const void *text, size_t n, bool wide) {
    if (!wide) return n + js_text_high((const uint8_t *)text, n);
    const uint16_t *s = (const uint16_t *)text;
    size_t i = 0, bytes = 0;
    while (i < n) {
        for (; i + 4 <= n && !(js_text_word(s + i) & JS_TEXT_HIGH16); i += 4) bytes += 4;
        if (i >= n) break;
        uint32_t c = s[i++];
        if (c < 0x80) bytes++;
        else if (c < 0x800) bytes += 2;
        else if (c >= 0xd800 && c < 0xdc00 && i < n && s[i] >= 0xdc00 && s[i] < 0xe000) { bytes += 4; i++; }
        else bytes += 3;
    }
    return bytes;
}
/* A string in UTF-8, as many whole characters as `room` bytes take. How many bytes it wrote. */
JS_TEXT size_t js_text_to_utf8(const void *text, size_t n, bool wide, uint8_t *out, size_t room) {
    size_t i = 0, o = 0;
    while (i < n) {
        uint32_t c;
        if (!wide) {
            const uint8_t *s = (const uint8_t *)text;
            for (; i + 8 <= n && o + 8 <= room; i += 8, o += 8) {
                uint64_t w = js_text_word(s + i);
                if (w & JS_TEXT_HIGH8) break;
                memcpy(out + o, &w, 8);
            }
            if (i >= n) break;
            c = s[i++];
        } else {
            const uint16_t *s = (const uint16_t *)text;
            for (; i + 8 <= n && o + 8 <= room && !((js_text_word(s + i) | js_text_word(s + i + 4)) & JS_TEXT_HIGH16); i += 8, o += 8)
                *(js_text8 *)(out + o) = __builtin_convertvector(*(const js_text16 *)(s + i), js_text8);
            if (i >= n) break;
            c = s[i++];
            if (c >= 0xd800 && c < 0xe000) {
                if (c < 0xdc00 && i < n && s[i] >= 0xdc00 && s[i] < 0xe000) c = 0x10000 + ((c - 0xd800) << 10) + (s[i++] - 0xdc00u);
                else c = 0xfffd;
            }
        }
        if (c < 0x80) {
            if (o + 1 > room) break;
            out[o++] = (uint8_t)c;
        } else if (c < 0x800) {
            if (o + 2 > room) break;
            out[o++] = (uint8_t)(0xc0 | c >> 6); out[o++] = (uint8_t)(0x80 | (c & 0x3f));
        } else if (c < 0x10000) {
            if (o + 3 > room) break;
            out[o++] = (uint8_t)(0xe0 | c >> 12); out[o++] = (uint8_t)(0x80 | (c >> 6 & 0x3f)); out[o++] = (uint8_t)(0x80 | (c & 0x3f));
        } else {
            if (o + 4 > room) break;
            out[o++] = (uint8_t)(0xf0 | c >> 18); out[o++] = (uint8_t)(0x80 | (c >> 12 & 0x3f));
            out[o++] = (uint8_t)(0x80 | (c >> 6 & 0x3f)); out[o++] = (uint8_t)(0x80 | (c & 0x3f));
        }
    }
    return o;
}
#endif
