/* SPDX-License-Identifier: MIT
 *
 * np.sort of numbers on Wasm. numpy sorts by vectors on other processors; for Wasm it had only its quicksort, whose comparisons a
 * processor guesses wrong half the time.
 *
 * Numbers of 16 and 32 bits: Highway's vectorized quicksort, four or eight at a time. Of 64 bits only two fit into a vector, which gains
 * little: these are sorted by their digits, from the last to the first. Either way NaNs come last, as numpy has it.
 */
#define VQSORT_ONLY_STATIC 1
#include "hwy/highway.h"
#include "hwy/contrib/sort/vqsort-inl.h"

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <type_traits>

namespace {

constexpr uint64_t SIGN = uint64_t(1) << 63;

/* An integer that is ordered as the number is; the largest for a NaN */
template <typename T>
inline uint64_t to_key(uint64_t bits, bool reverse)
{
    if constexpr (std::is_same_v<T, double>) {
        if ((bits & ~SIGN) > 0x7ff0000000000000) return ~uint64_t(0);
        bits ^= uint64_t(int64_t(bits) >> 63) | SIGN;
    }
    else if constexpr (std::is_signed_v<T>) bits ^= SIGN;
    return reverse ? ~bits : bits;
}
template <typename T>
inline uint64_t from_key(uint64_t key, bool reverse)
{
    if constexpr (std::is_same_v<T, double>) {
        if (key == ~uint64_t(0)) return 0x7ff8000000000000;
        if (reverse) key = ~key;
        return key ^ (uint64_t(int64_t(~key) >> 63) | SIGN);
    }
    if (reverse) key = ~key;
    if constexpr (std::is_signed_v<T>) key ^= SIGN;
    return key;
}

template <typename T, int BITS>
bool by_digits(T *start, size_t n, bool reverse)
{
    constexpr int DIGITS = (64 + BITS - 1) / BITS, SIZE = 1 << BITS;
    uint64_t *a = reinterpret_cast<uint64_t *>(start);
    uint64_t *other = static_cast<uint64_t *>(malloc(n * 8 + DIGITS * SIZE * sizeof(uint32_t)));
    if (other == nullptr) return false;
    uint32_t *counts = reinterpret_cast<uint32_t *>(other + n);
    memset(counts, 0, DIGITS * SIZE * sizeof(uint32_t));
    uint64_t *from = a, *to = other;
    for (size_t i = 0; i < n; i++) {
        const uint64_t key = to_key<T>(a[i], reverse);
        a[i] = key;
        for (int d = 0; d < DIGITS; d++) counts[d * SIZE + ((key >> (d * BITS)) & (SIZE - 1))]++;
    }
    for (int d = 0; d < DIGITS; d++) {
        uint32_t *count = counts + d * SIZE;
        const int shift = d * BITS;
        /* A digit that all have alike moves nothing */
        if (count[(from[0] >> shift) & (SIZE - 1)] == n) continue;
        uint32_t at = 0;
        for (int v = 0; v < SIZE; v++) { const uint32_t c = count[v]; count[v] = at; at += c; }
        for (size_t i = 0; i < n; i++) { const uint64_t key = from[i]; to[count[(key >> shift) & (SIZE - 1)]++] = key; }
        uint64_t *was = from;
        from = to;
        to = was;
    }
    for (size_t i = 0; i < n; i++) a[i] = from_key<T>(from[i], reverse);
    free(other);
    return true;
}

/* The same for np.argsort: puts the indices in the order of the numbers they name. Those of equal numbers stay as they are */
template <typename T, int BITS>
bool order_by_digits(const T *numbers, intptr_t *index, size_t n)
{
    constexpr int DIGITS = (int(sizeof(T)) * 8 + BITS - 1) / BITS, SIZE = 1 << BITS;
    uint64_t *keys = static_cast<uint64_t *>(malloc(2 * n * (8 + sizeof(intptr_t)) + DIGITS * SIZE * sizeof(uint32_t)));
    if (keys == nullptr) return false;
    uint64_t *other_keys = keys + n;
    intptr_t *other = reinterpret_cast<intptr_t *>(other_keys + n);
    uint32_t *counts = reinterpret_cast<uint32_t *>(other + n);
    memset(counts, 0, DIGITS * SIZE * sizeof(uint32_t));
    uint64_t *from_keys = keys, *to_keys = other_keys;
    intptr_t *from = index, *to = other;
    for (size_t i = 0; i < n; i++) {
        uint64_t key;
        if constexpr (sizeof(T) == 8) {
            memcpy(&key, &numbers[index[i]], 8);
            key = to_key<T>(key, false);
        }
        else {
            uint32_t bits;
            memcpy(&bits, &numbers[index[i]], 4);
            if constexpr (std::is_same_v<T, float>) bits = (bits & 0x7fffffff) > 0x7f800000 ? ~uint32_t(0) : bits ^ (uint32_t(int32_t(bits) >> 31) | 0x80000000);
            else if constexpr (std::is_signed_v<T>) bits ^= 0x80000000;
            key = bits;
        }
        keys[i] = key;
        for (int d = 0; d < DIGITS; d++) counts[d * SIZE + ((key >> (d * BITS)) & (SIZE - 1))]++;
    }
    for (int d = 0; d < DIGITS; d++) {
        uint32_t *count = counts + d * SIZE;
        const int shift = d * BITS;
        if (count[(from_keys[0] >> shift) & (SIZE - 1)] == n) continue;
        uint32_t at = 0;
        for (int v = 0; v < SIZE; v++) { const uint32_t c = count[v]; count[v] = at; at += c; }
        for (size_t i = 0; i < n; i++) {
            const uint64_t key = from_keys[i];
            const uint32_t place = count[(key >> shift) & (SIZE - 1)]++;
            to_keys[place] = key;
            to[place] = from[i];
        }
        uint64_t *was_keys = from_keys;
        from_keys = to_keys;
        to_keys = was_keys;
        intptr_t *was = from;
        from = to;
        to = was;
    }
    if (from != index) memcpy(index, from, n * sizeof(intptr_t));
    free(keys);
    return true;
}

} // namespace

/* Whether it has sorted them: for few numbers numpy's own way is quicker */
template <typename T>
__attribute__((visibility("hidden"))) bool chronolog_sort(T *start, intptr_t n, bool reverse)
{
    if constexpr (sizeof(T) == 8) return n < 192 ? false : n < 6000 ? by_digits<T, 8>(start, n, reverse) : by_digits<T, 11>(start, n, reverse);
    else {
        if (reverse) hwy::HWY_NAMESPACE::VQSortStatic(start, size_t(n), hwy::SortDescending());
        else hwy::HWY_NAMESPACE::VQSortStatic(start, size_t(n), hwy::SortAscending());
        return true;
    }
}
template bool chronolog_sort<int16_t>(int16_t *, intptr_t, bool);
template bool chronolog_sort<uint16_t>(uint16_t *, intptr_t, bool);
template bool chronolog_sort<int32_t>(int32_t *, intptr_t, bool);
template bool chronolog_sort<uint32_t>(uint32_t *, intptr_t, bool);
template bool chronolog_sort<float>(float *, intptr_t, bool);
template bool chronolog_sort<int64_t>(int64_t *, intptr_t, bool);
template bool chronolog_sort<uint64_t>(uint64_t *, intptr_t, bool);
template bool chronolog_sort<double>(double *, intptr_t, bool);

template <typename T>
__attribute__((visibility("hidden"))) bool chronolog_argsort(const T *numbers, intptr_t *index, intptr_t n)
{
    return n < 192 ? false : n < 6000 ? order_by_digits<T, 8>(numbers, index, n) : order_by_digits<T, 11>(numbers, index, n);
}
template bool chronolog_argsort<int32_t>(const int32_t *, intptr_t *, intptr_t);
template bool chronolog_argsort<uint32_t>(const uint32_t *, intptr_t *, intptr_t);
template bool chronolog_argsort<float>(const float *, intptr_t *, intptr_t);
template bool chronolog_argsort<int64_t>(const int64_t *, intptr_t *, intptr_t);
template bool chronolog_argsort<uint64_t>(const uint64_t *, intptr_t *, intptr_t);
template bool chronolog_argsort<double>(const double *, intptr_t *, intptr_t);
