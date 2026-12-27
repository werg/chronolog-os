// SPDX-License-Identifier: MIT
/*
 * The live protocol (live-proc.h; packages/wasm-os/src/live-lines.ts says what each side means by it).
 *
 * Input line:   <tick> <count> <ask> <seat 0> <seat 1> …\n
 *   tick        how many ticks the game has run, so that a line can't be run twice
 *   count       run so many ticks with these inputs; none with 0
 *   ask         "-", or letters: a seat's number to draw its view, "p" for that view as a preview of
 *               at most PREVIEW_BYTES, "e" for what happened in the line's ticks, "d" for the
 *               game's digest after them
 *   each seat   the program's own word; one that it can't read counts as no input, because it comes
 *               from a player and must not end the game of the others
 * One read takes all the input there is, so it may hold many lines.
 *
 * Standard output, one JSON line for each line that asks for something, those of one read together:
 *   {"tick":N,["digest":"16 hex",]["events":[...],]...}
 * A drawn line also presents a chronolog-canvas/v1 frame (chronolog_proc.present_frame).
 * Picture, events and the rest are output only: not state, and not part of the digest.
 *
 * On a terminal it turns line editing and echo off, so standard output is the same bytes.
 *
 * Exit: 0 at the end of input, 2 for a refused line, 1 when it cannot go on.
 */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "live-proc.h"

#define LINE_BYTES 1100 /* 16 seats of 64 characters, and the numbers before them */
#define MOST_TICKS 1000000
#define PREVIEW_BYTES (32 * 1024)

__attribute__((import_module("chronolog_proc"), import_name("present_frame")))
extern int32_t present_frame(const char *frame, int32_t length);

/* The OS's terminal attributes (wasi_ext, chronolog-tty/v1). */
struct tty { uint32_t iflag, oflag, cflag, lflag; uint8_t cc[32]; uint16_t cols, rows; };
__attribute__((import_module("wasi_ext"), import_name("tty_get"))) extern int32_t tty_get(int32_t fd, struct tty *tty);
__attribute__((import_module("wasi_ext"), import_name("tty_set"))) extern int32_t tty_set(int32_t fd, int32_t action, const struct tty *tty);

int live_speaking;
static const char *program = "live";
static int preview;

/* The answers to the lines run since the last read, written together before the next one. */
static char reports[64 * 1024];
static size_t reported;

static void flush(void)
{
    live_speaking = 1;
    for (size_t at = 0; at < reported;) {
        const ssize_t n = write(1, reports + at, reported - at);
        if (n <= 0) _Exit(1);
        at += (size_t)n;
    }
    live_speaking = 0;
    reported = 0;
}

/* _Exit: a program's own exit handlers may write files. */
void live_refuse(int code, const char *format, ...)
{
    char message[256];
    va_list args;
    va_start(args, format);
    vsnprintf(message, sizeof message, format, args);
    va_end(args);
    flush();
    dprintf(2, "%s: %s\n", program, message);
    _Exit(code);
}

/* A terminal would mix the input into the output (echo) and end lines with \r\n. */
static void quiet_terminal(void)
{
    struct tty tty;
    if (tty_get(0, &tty)) return; /* standard input is a pipe or a file */
    /* Not line by line either: one read takes every line delivered. */
    tty.lflag &= ~(uint32_t)(0x2 /* ICANON */ | 0x8 /* ECHO */ | 0x40 /* ECHONL */);
    tty.oflag &= ~(uint32_t)0x1 /* OPOST */;
    if (tty_set(0, 0 /* TCSANOW */, &tty)) live_refuse(1, "cannot set the terminal");
}

void live_put(struct live_text *out, const char *format, ...)
{
    va_list args;
    va_start(args, format);
    const int n = vsnprintf(out->data + out->used, out->size - out->used, format, args);
    va_end(args);
    if (n < 0 || (size_t)n >= out->size - out->used) live_refuse(1, "output is too large");
    out->used += (size_t)n;
}

/* rle1: pairs of (run length 1..255, palette index), row by row, in base64. The largest one, every
   pixel of 320x200 a run of its own, is about 175 KB. Of `every` pixels and rows one is taken. */
static char json[220 * 1024];
static size_t write_frame(int step, int full_width, int full_height, int every, const uint8_t *pixels, const uint32_t *rgb, int colors)
{
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const int width = full_width / every, height = full_height / every;
#define PIXEL(i) pixels[(i) / width * every * full_width + (i) % width * every]
    struct live_text frame = { json, sizeof json, 0 };
    live_put(&frame, "{\"format\":\"chronolog-canvas/v1\",\"width\":%d,\"height\":%d,\"step\":%d,\"ops\":["
        "{\"op\":\"bitmap\",\"w\":%d,\"h\":%d,\"encoding\":\"rle1\",\"palette\":[", width, height, step, width, height);
    for (int i = 0; i < colors; i++) live_put(&frame, "%s\"#%06x\"", i ? "," : "", (unsigned)rgb[i]);
    live_put(&frame, "],\"data\":\"");
    uint32_t bits = 0;
    int held = 0;
    for (int i = 0; i < width * height;) {
        const uint8_t color = PIXEL(i);
        int run = 1;
        while (run < 255 && i + run < width * height && PIXEL(i + run) == color) run++;
        i += run;
        const uint8_t pair[2] = { (uint8_t)run, color };
        for (int k = 0; k < 2; k++) {
            bits = bits << 8 | pair[k];
            if (++held < 3) continue;
            if (frame.used + 8 > frame.size) live_refuse(1, "output is too large");
            for (int shift = 18; shift >= 0; shift -= 6) json[frame.used++] = digits[bits >> shift & 63];
            bits = 0;
            held = 0;
        }
    }
    if (held) {
        bits <<= 8 * (3 - held);
        live_put(&frame, "%c%c%c=", digits[bits >> 18 & 63], digits[bits >> 12 & 63], held == 2 ? digits[bits >> 6 & 63] : '=');
    }
#undef PIXEL
    live_put(&frame, "\"}]}");
    return frame.used;
}

void live_present(int step, int width, int height, const uint8_t *pixels, const uint32_t *rgb, int colors)
{
    int every = 1;
    size_t size = write_frame(step, width, height, every, pixels, rgb, colors);
    while (preview && size > PREVIEW_BYTES) {
        every *= 2;
        if (every > width || every > height) live_refuse(1, "output is too large");
        size = write_frame(step, width, height, every, pixels, rgb, colors);
    }
    if (present_frame(json, (int32_t)size) != (int32_t)size) live_refuse(1, "the frame of tick %d was refused", step);
}

int live_whole(const char **at, long minimum, long maximum, char after, int *value)
{
    const char *p = *at;
    const int negative = *p == '-';
    long n = 0;
    int count = 0;
    for (p += negative; *p >= '0' && *p <= '9' && count < 9; p++, count++) n = n * 10 + (*p - '0');
    if (negative) n = -n;
    if (!count || *p != after || n < minimum || n > maximum) return 0;
    *at = p + 1;
    *value = (int)n;
    return 1;
}

static void answer(const struct live_game *game, int digest, int happened)
{
    if (reported + 8192 > sizeof reports) flush();
    struct live_text out = { reports, sizeof reports, reported };
    live_put(&out, "{\"tick\":%d,", game->at());
    if (digest) live_put(&out, "\"digest\":\"%016llx\",", (unsigned long long)game->digest());
    if (happened) {
        live_put(&out, "\"events\":[");
        if (game->events) game->events(&out);
        live_put(&out, "],");
    }
    game->shown(&out);
    live_put(&out, "}\n");
    reported = out.used;
}

/* Runs one line, which holds no newline. The whole of it is checked before the game changes. */
static void run_line(const struct live_game *game, char *text, int line)
{
    const char *at = text, *words[LIVE_MAX_SEATS];
    const int tick = game->at();
    int said, count, seat = -1, happened = 0, digest = 0;
    preview = 0;
    if (!live_whole(&at, tick, tick, ' ', &said)) live_refuse(2, "line %d: the game is at tick %d", line, tick);
    if (!live_whole(&at, 0, MOST_TICKS, ' ', &count)) live_refuse(2, "line %d: expected how many ticks to run", line);
    const int asked = *at != '-';
    if (!asked) at++;
    else for (; *at && *at != ' ';) {
        if (*at == 'e') { happened = 1; at++; }
        else if (*at == 'd') { digest = 1; at++; }
        else if (*at == 'p') { preview = 1; at++; }
        else {
            int number = 0, figures = 0;
            for (; *at >= '0' && *at <= '9' && figures < 2; at++, figures++) number = number * 10 + (*at - '0');
            if (!figures || number >= game->seats) live_refuse(2, "line %d: cannot be asked for that", line);
            seat = number;
        }
    }
    for (int i = 0; i < game->seats; i++) {
        if (*at != ' ') live_refuse(2, "line %d: expected inputs for %d seats", line, game->seats);
        char *word = (char *)at + 1, *end = word + strcspn(word, " ");
        words[i] = word;
        at = end;
    }
    if (*at) live_refuse(2, "line %d: expected inputs for %d seats", line, game->seats);
    for (int i = 0; i < game->seats; i++) {
        if (i) *((char *)words[i] - 1) = 0;
    }
    for (int i = 0; i < game->seats; i++) game->input(i, words[i]);
    for (int i = 0; i < count; i++) {
        game->tick();
        if (happened && game->happened) game->happened();
    }
    if (seat >= 0) game->draw(seat);
    if (asked) answer(game, digest, happened);
}

void live_run(const struct live_game *game)
{
    static char input[64 * 1024];
    size_t start = 0, end = 0;
    program = game->name;
    quiet_terminal();
    for (int line = 1;;) {
        char *text = input + start, *newline = memchr(text, '\n', end - start);
        const size_t size = newline ? (size_t)(newline - text) : end - start;
        if (size > LINE_BYTES) live_refuse(2, "line %d: longer than %d bytes", line, LINE_BYTES);
        if (newline) {
            *newline = 0;
            if (strlen(text) != size) live_refuse(2, "line %d: holds a zero byte", line);
            run_line(game, text, line++);
            start += size + 1;
            continue;
        }
        /* All that is here has run: report it, then take all the input there is in one read. */
        flush();
        memmove(input, text, size);
        start = 0;
        end = size;
        const ssize_t n = read(0, input + end, sizeof input - end);
        if (n < 0) live_refuse(1, "cannot read standard input");
        if (!n) {
            if (end) live_refuse(2, "line %d: incomplete", line);
            _Exit(0);
        }
        end += (size_t)n;
    }
}
