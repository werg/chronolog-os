// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * Freedoom as a live process: what it reads and writes is the live protocol of Chronolog OS
 * (packages/wasm-os/src/live-lines.ts), which any program that goes on by ticks can speak.
 *
 *   freedoom [--seats 2..4] [--map 1..32] [--skill 1..5]      (defaults 2, 1, 2)
 *   DOOM_WAD=<path of the Freedoom Phase 2 IWAD>              (default /freedoom2.wad)
 *
 * Input line:   <tic> <count> <ask> <seat 0> <seat 1> [<seat 2> [<seat 3>]]\n
 *   tic         how many tics the game has run, so that a line can't be run twice
 *   count       run so many tics with these inputs; none with 0
 *   ask         "-", or letters: a seat's number to draw its view, "e" for what happened in the
 *               line's tics, "d" for the game's digest after them
 *   each seat   forward,side,turn,weapon,fire,use; anything that is not that counts as no input,
 *               because it comes from a player and must not end the game of the others
 * One read takes all the input there is, so it may hold many lines.
 *
 * Standard output, one JSON line for each line that asks for something, those of one read together:
 *   {"tick":N,["digest":"16 hex",]["events":[...],]"players":[...]}
 * A drawn line also presents a chronolog-canvas/v1 frame (chronolog_proc.present_frame).
 * Picture, events and players are output only: not state, and not part of the digest.
 *
 * On a terminal it turns line editing and echo off, so standard output is the same bytes.
 *
 * Exit: 0 at the end of input, 2 for a refused line or argument, 1 when the game cannot start.
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>

#include "doom-proc.h"

#define WIDTH 320
#define HEIGHT 200
#define PIXELS (WIDTH * HEIGHT)
#define LINE_BYTES 510
#define MOST_TICS 1000000
/* What is told of the sounds of one line: a catch-up of many tics need not play them all. */
#define MOST_EVENTS 24

__attribute__((import_module("chronolog_proc"), import_name("present_frame")))
extern int32_t present_frame(const char *frame, int32_t length);

/* The picture and palette, where the engine keeps them (i_video.c). */
extern uint8_t *I_VideoBuffer;
extern struct { uint32_t b : 8, g : 8, r : 8, a : 8; } colors[256];

/* The engine narrates on standard output, which here carries only the lines above. The linker
   sends every write through this (--wrap=__wasi_fd_write); errors on standard error pass. */
static int speaking;
__wasi_errno_t __real___wasi_fd_write(__wasi_fd_t, const __wasi_ciovec_t *, size_t, __wasi_size_t *);
__wasi_errno_t __wrap___wasi_fd_write(__wasi_fd_t fd, const __wasi_ciovec_t *iovs, size_t count, __wasi_size_t *written)
{
    if (fd == 1 && !speaking) {
        *written = 0;
        for (size_t i = 0; i < count; i++) *written += iovs[i].buf_len;
        return 0;
    }
    return __real___wasi_fd_write(fd, iovs, count, written);
}

/* The reports of the tics run since the last read, written together before the next one. */
static char reports[64 * 1024];
static size_t reported;

static void flush(void)
{
    speaking = 1;
    for (size_t at = 0; at < reported;) {
        const ssize_t n = write(1, reports + at, reported - at);
        if (n <= 0) _Exit(1);
        at += (size_t)n;
    }
    speaking = 0;
    reported = 0;
}

/* _Exit: the engine's exit handlers would write its configuration file. */
__attribute__((noreturn, format(printf, 2, 3))) static void refuse(int code, const char *format, ...)
{
    char message[256];
    va_list args;
    va_start(args, format);
    vsnprintf(message, sizeof message, format, args);
    va_end(args);
    flush();
    dprintf(2, "freedoom: %s\n", message);
    _Exit(code);
}

/* The OS's terminal attributes (wasi_ext, chronolog-tty/v1). */
struct tty { uint32_t iflag, oflag, cflag, lflag; uint8_t cc[32]; uint16_t cols, rows; };
__attribute__((import_module("wasi_ext"), import_name("tty_get"))) extern int32_t tty_get(int32_t fd, struct tty *tty);
__attribute__((import_module("wasi_ext"), import_name("tty_set"))) extern int32_t tty_set(int32_t fd, int32_t action, const struct tty *tty);

/* A terminal would mix the input into the output (echo) and end lines with \r\n. */
static void quiet_terminal(void)
{
    struct tty tty;
    if (tty_get(0, &tty)) return; /* standard input is a pipe or a file */
    /* Not line by line either: one read takes every line delivered. */
    tty.lflag &= ~(uint32_t)(0x2 /* ICANON */ | 0x8 /* ECHO */ | 0x40 /* ECHONL */);
    tty.oflag &= ~(uint32_t)0x1 /* OPOST */;
    if (tty_set(0, 0 /* TCSANOW */, &tty)) refuse(1, "cannot set the terminal");
}

/* JSON appended to a buffer that is large enough for the worst case. */
struct text { char *data; size_t size, used; };

__attribute__((format(printf, 2, 3))) static void put(struct text *out, const char *format, ...)
{
    va_list args;
    va_start(args, format);
    const int n = vsnprintf(out->data + out->used, out->size - out->used, format, args);
    va_end(args);
    if (n < 0 || (size_t)n >= out->size - out->used) refuse(1, "output is too large");
    out->used += (size_t)n;
}

/* The picture of a drawn tic, encoded once from the engine's buffer and handed over in one call.
   rle1: pairs of (run length 1..255, palette index), row by row, in base64. The largest one,
   every pixel a run of its own, is about 175 KB. */
static void present(int seat)
{
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    static char json[220 * 1024];
    struct text frame = { json, sizeof json, 0 };
    chronolog_draw(seat);
    put(&frame, "{\"format\":\"chronolog-canvas/v1\",\"width\":%d,\"height\":%d,\"step\":%d,\"ops\":["
        "{\"op\":\"bitmap\",\"w\":%d,\"h\":%d,\"encoding\":\"rle1\",\"palette\":[", WIDTH, HEIGHT, chronolog_tic(), WIDTH, HEIGHT);
    for (int i = 0; i < 256; i++)
        put(&frame, "%s\"#%02x%02x%02x\"", i ? "," : "", (unsigned)colors[i].r, (unsigned)colors[i].g, (unsigned)colors[i].b);
    put(&frame, "],\"data\":\"");
    uint32_t bits = 0;
    int held = 0;
    for (int i = 0; i < PIXELS;) {
        const uint8_t color = I_VideoBuffer[i];
        int run = 1;
        while (run < 255 && i + run < PIXELS && I_VideoBuffer[i + run] == color) run++;
        i += run;
        const uint8_t pair[2] = { (uint8_t)run, color };
        for (int k = 0; k < 2; k++) {
            bits = bits << 8 | pair[k];
            if (++held < 3) continue;
            if (frame.used + 8 > frame.size) refuse(1, "output is too large");
            for (int shift = 18; shift >= 0; shift -= 6) json[frame.used++] = digits[bits >> shift & 63];
            bits = 0;
            held = 0;
        }
    }
    if (held) {
        bits <<= 8 * (3 - held);
        put(&frame, "%c%c%c=", digits[bits >> 18 & 63], digits[bits >> 12 & 63], held == 2 ? digits[bits >> 6 & 63] : '=');
    }
    put(&frame, "\"}]}");
    if (present_frame(json, (int32_t)frame.used) != (int32_t)frame.used) refuse(1, "the frame of tic %d was refused", chronolog_tic());
}

/* The sounds of the tics of the line that runs. The names are the engine's, which stay. */
static struct chronolog_sound events[MOST_EVENTS];
static int event_count;
static void collect(void)
{
    int count;
    const struct chronolog_sound *sounds = chronolog_sounds(&count);
    for (int i = 0; i < count && event_count < MOST_EVENTS; i++) events[event_count++] = sounds[i];
}

/* The answer to a line: what it asked for, and the players. */
static void report(int seats, int digest, int happened)
{
    if (reported + 4096 > sizeof reports) flush();
    struct text out = { reports, sizeof reports, reported };
    put(&out, "{\"tick\":%d,", chronolog_tic());
    if (digest) put(&out, "\"digest\":\"%016llx\",", (unsigned long long)chronolog_digest());
    if (happened) {
        put(&out, "\"events\":[");
        for (int i = 0; i < event_count; i++) {
            put(&out, "%s{\"name\":\"%.8s\"", i ? "," : "", events[i].name);
            if (events[i].placed) put(&out, ",\"x\":%.17g,\"y\":%.17g", events[i].x / 65536.0, events[i].y / 65536.0);
            put(&out, "}");
        }
        put(&out, "],");
    }
    put(&out, "\"players\":[");
    for (int i = 0; i < seats; i++) {
        const struct chronolog_player p = chronolog_player(i);
        put(&out, "%s{\"x\":%.17g,\"y\":%.17g,\"z\":%.17g,\"angle\":%lu,\"health\":%d,\"armor\":%d,\"weapon\":%d,\"ammo\":%d,\"alive\":%s,\"kills\":%d}",
            i ? "," : "", p.x / 65536.0, p.y / 65536.0, p.z / 65536.0, (unsigned long)p.angle,
            p.health, p.armor, p.weapon, p.ammo, p.alive ? "true" : "false", p.kills);
    }
    put(&out, "]}\n");
    reported = out.used;
}

/* A decimal integer at *at, within bounds, and `after` behind it, or 0 and nothing read. */
static int whole(const char **at, long minimum, long maximum, char after, int *value)
{
    const char *p = *at;
    const int negative = *p == '-';
    long n = 0;
    int count = 0;
    for (p += negative; *p >= '0' && *p <= '9' && count < 10; p++, count++) n = n * 10 + (*p - '0');
    if (negative) n = -n;
    if (!count || *p != after || n < minimum || n > maximum) return 0;
    *at = p + 1;
    *value = (int)n;
    return 1;
}

/* One player's input: `text` is that alone. */
static void read_input(const char *text, int command[4])
{
    int v[6];
    static const struct { int minimum, maximum; } bounds[6] = {{-50, 50}, {-40, 40}, {-32768, 32767}, {0, 8}, {0, 1}, {0, 1}};
    for (int i = 0; i < 6; i++)
        if (!whole(&text, bounds[i].minimum, bounds[i].maximum, i < 5 ? ',' : 0, &v[i])) return;
    for (int i = 0; i < 3; i++) command[i] = v[i];
    command[3] = v[4] | v[5] << 1 | (v[3] ? 4 | (v[3] - 1) << 3 : 0);
}

static int argument(const char *value, const char *name, int minimum, int maximum)
{
    char *end;
    const long n = value ? strtol(value, &end, 10) : 0;
    if (!value || !*value || *end || n < minimum || n > maximum) refuse(2, "%s must be an integer from %d through %d", name, minimum, maximum);
    return (int)n;
}

int main(int argc, char **argv)
{
    int seats = 2, map = 1, skill = 2;
    for (int i = 1; i < argc; i += 2) {
        const char *value = i + 1 < argc ? argv[i + 1] : NULL;
        if (!strcmp(argv[i], "--seats")) seats = argument(value, argv[i], 2, CHRONOLOG_MAX_SEATS);
        else if (!strcmp(argv[i], "--map")) map = argument(value, argv[i], 1, 32);
        else if (!strcmp(argv[i], "--skill")) skill = argument(value, argv[i], 1, 5);
        else refuse(2, "unknown argument %.64s (--seats, --map, --skill)", argv[i]);
    }
    const char *wad = getenv("DOOM_WAD");
    if (!wad || !*wad) wad = "/freedoom2.wad";
    quiet_terminal();
    if (access(wad, R_OK)) refuse(1, "cannot read the Freedoom WAD %.128s", wad);
    if (!chronolog_start(wad, map, skill, seats)) refuse(1, "expected a Freedoom WAD whose map has %d cooperative starts", seats);

    static char input[64 * 1024];
    size_t start = 0, end = 0;
    for (int line = 1;;) {
        char *text = input + start;
        char *newline = memchr(text, '\n', end - start);
        const size_t size = newline ? (size_t)(newline - text) : end - start;
        if (size > LINE_BYTES) refuse(2, "line %d: longer than %d bytes", line, LINE_BYTES);
        if (!newline) {
            /* All that is here has run: report it, then take all the input there is in one read. */
            flush();
            memmove(input, text, size);
            start = 0;
            end = size;
            const ssize_t n = read(0, input + end, sizeof input - end);
            if (n < 0) refuse(1, "cannot read standard input");
            if (!n) {
                if (end) refuse(2, "line %d: incomplete", line);
                _Exit(0);
            }
            end += (size_t)n;
            continue;
        }
        *newline = 0;
        if (strlen(text) != size) refuse(2, "line %d: holds a zero byte", line);
        const char *at = text;
        const int tic = chronolog_tic();
        int said, count, draw = -1, happened = 0, digest = 0;
        if (!whole(&at, tic, tic, ' ', &said)) refuse(2, "line %d: the game is at tic %d", line, tic);
        if (!whole(&at, 0, MOST_TICS, ' ', &count)) refuse(2, "line %d: expected how many tics to run", line);
        const int asked = *at != '-';
        if (!asked) at++;
        else for (; *at && *at != ' '; at++) {
            if (*at == 'e') happened = 1;
            else if (*at == 'd') digest = 1;
            else if (*at >= '0' && *at < '0' + seats) draw = *at - '0';
            else refuse(2, "line %d: cannot be asked for %c", line, *at);
        }
        /* The whole line is checked before the game changes. */
        int commands[CHRONOLOG_MAX_SEATS][4] = {{0}};
        for (int i = 0; i < seats; i++) {
            if (*at != ' ') refuse(2, "line %d: expected inputs for %d seats", line, seats);
            char *input = (char *)at + 1, *end = input + strcspn(input, " ");
            const char after = *end;
            *end = 0;
            read_input(input, commands[i]);
            *end = after;
            at = end;
        }
        if (*at) refuse(2, "line %d: expected inputs for %d seats", line, seats);
        event_count = 0;
        for (int i = 0; i < count; i++) {
            chronolog_tick((const int (*)[4])commands);
            if (happened) collect();
        }
        if (draw >= 0) present(draw);
        if (asked) report(seats, digest, happened);
        start += size + 1;
        line++;
    }
}
