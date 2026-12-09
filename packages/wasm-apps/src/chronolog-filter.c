/* SPDX-License-Identifier: MIT
 * A normal C command compiled against wasi-libc. The byte-oriented contract is
 * locale independent: only ASCII letters and ASCII whitespace are interpreted.
 */
#include <errno.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

static int write_all(int fd, const unsigned char *data, size_t size) {
    while (size != 0) {
        ssize_t written = write(fd, data, size);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return -1;
        data += (size_t)written;
        size -= (size_t)written;
    }
    return 0;
}

static int text(int fd, const char *value) {
    return write_all(fd, (const unsigned char *)value, strlen(value));
}

static int decimal(uint64_t value) {
    unsigned char buffer[20];
    size_t cursor = sizeof(buffer);
    do {
        buffer[--cursor] = (unsigned char)('0' + value % 10);
        value /= 10;
    } while (value != 0);
    return write_all(STDOUT_FILENO, buffer + cursor, sizeof(buffer) - cursor);
}

int main(int argc, char **argv) {
    static const char usage[] =
        "Usage: chronolog-filter --upper|--lower|--count\n"
        "Read stdin and write ASCII case conversion, or JSON byte/line/word counts.\n";
    enum { UPPER, LOWER, COUNT } mode;
    if (argc == 2 && strcmp(argv[1], "--help") == 0)
        return text(STDOUT_FILENO, usage) == 0 ? 0 : 74;
    if (argc != 2) {
        text(STDERR_FILENO, usage);
        return 64;
    }
    if (strcmp(argv[1], "--upper") == 0) mode = UPPER;
    else if (strcmp(argv[1], "--lower") == 0) mode = LOWER;
    else if (strcmp(argv[1], "--count") == 0) mode = COUNT;
    else {
        text(STDERR_FILENO, usage);
        return 64;
    }

    unsigned char buffer[4096];
    uint64_t bytes = 0, lines = 0, words = 0;
    int in_word = 0;
    for (;;) {
        ssize_t received = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (received < 0 && errno == EINTR) continue;
        if (received < 0) {
            text(STDERR_FILENO, "chronolog-filter: stdin read failed\n");
            return 74;
        }
        if (received == 0) break;
        bytes += (uint64_t)received;
        for (ssize_t i = 0; i < received; ++i) {
            unsigned char ch = buffer[i];
            if (mode == UPPER && ch >= 'a' && ch <= 'z') buffer[i] = ch - ('a' - 'A');
            else if (mode == LOWER && ch >= 'A' && ch <= 'Z') buffer[i] = ch + ('a' - 'A');
            else if (mode == COUNT) {
                int whitespace = ch == ' ' || (ch >= '\t' && ch <= '\r');
                if (ch == '\n') ++lines;
                if (!whitespace && !in_word) ++words;
                in_word = !whitespace;
            }
        }
        if (mode != COUNT && write_all(STDOUT_FILENO, buffer, (size_t)received) != 0) {
            text(STDERR_FILENO, "chronolog-filter: stdout write failed\n");
            return 74;
        }
    }
    if (mode == COUNT &&
        (text(STDOUT_FILENO, "{\"bytes\":") != 0 || decimal(bytes) != 0 ||
         text(STDOUT_FILENO, ",\"lines\":") != 0 || decimal(lines) != 0 ||
         text(STDOUT_FILENO, ",\"words\":") != 0 || decimal(words) != 0 ||
         text(STDOUT_FILENO, "}\n") != 0)) return 74;
    return 0;
}
