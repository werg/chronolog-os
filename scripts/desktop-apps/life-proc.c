// SPDX-License-Identifier: MIT
/*
 * The shared Game of Life as a live process of Chronolog OS (live-proc.c has the protocol): a board
 * of 96x64 cells that wraps around, on which every seat may draw.
 *
 *   life [--seats 1..16]      (default 4)
 *
 * A seat's input is op,x,y,a,b,n. An op is done once however many ticks hold it: again only with
 * another n. The ops:
 *   1 draw the line (x,y)-(a,b), 2 erase it, 3 glider at (x,y) facing a, 4 pulsar, 5 pause,
 *   6 resume, 7 one generation while paused, 8 clear, 9 a random 16x16 soup, 10 speed (a generation
 *   each x ticks, 1..12), 11 Gosper glider gun, mirrored left-right when a&1, upside down when a&2
 * Beside the picture it tells "generation", "alive", "paused" and "speed", and as events who did what but
 * draw and erase: {"seat","op","x"}.
 */
#include <stdlib.h>
#include <string.h>

#include "live-proc.h"

#define WIDTH 96
#define HEIGHT 64
#define CELLS (WIDTH * HEIGHT)
#define SOUP 16
#define SLOWEST 12
#define AGES 32 /* a cell's color settles by then */

/* The whole game. A cell is 0 when dead, otherwise its age up to 255. */
static struct {
    uint32_t tick, generation, paused, speed, phase;
    uint32_t done[LIVE_MAX_SEATS]; /* the n of each seat's last op */
    uint8_t cells[CELLS];
} life = { .speed = 2 };

struct op { int op, x, y, a, b, n; };
static struct op held[LIVE_MAX_SEATS];
/* What the seats did in this tick, and what of that is still to be told. None of it is part of the game. */
#define DEEDS 32
struct deeds { int count; struct { int seat, op, x; } of[DEEDS]; };
static struct deeds did, told;
static struct live_game game;

static const uint8_t glider[][2] = {{1,0},{2,1},{0,2},{1,2},{2,2}};
static const uint8_t pulsar[][2] = {
    {2,0},{3,0},{4,0},{8,0},{9,0},{10,0}, {0,2},{5,2},{7,2},{12,2}, {0,3},{5,3},{7,3},{12,3}, {0,4},{5,4},{7,4},{12,4},
    {2,5},{3,5},{4,5},{8,5},{9,5},{10,5}, {2,7},{3,7},{4,7},{8,7},{9,7},{10,7}, {0,8},{5,8},{7,8},{12,8},
    {0,9},{5,9},{7,9},{12,9}, {0,10},{5,10},{7,10},{12,10}, {2,12},{3,12},{4,12},{8,12},{9,12},{10,12}};
static const uint8_t gun[][2] = {
    {24,0},{22,1},{24,1},{12,2},{13,2},{20,2},{21,2},{34,2},{35,2},{11,3},{15,3},{20,3},{21,3},{34,3},{35,3},{0,4},{1,4},{10,4},
    {16,4},{20,4},{21,4},{0,5},{1,5},{10,5},{14,5},{16,5},{17,5},{22,5},{24,5},{10,6},{16,6},{24,6},{11,7},{15,7},{12,8},{13,8}};

static void plot(int x, int y, int alive)
{
    uint8_t *cell = &life.cells[y % HEIGHT * WIDTH + x % WIDTH];
    if (!alive) *cell = 0;
    else if (!*cell) *cell = 1;
}

/* A pattern of `count` cells in a box, turned over by the bits of `facing`. */
static void stamp(const uint8_t (*cells)[2], int count, int width, int height, int x, int y, int facing)
{
    for (int i = 0; i < count; i++)
        plot(x + (facing & 1 ? width - 1 - cells[i][0] : cells[i][0]), y + (facing & 2 ? height - 1 - cells[i][1] : cells[i][1]), 1);
}
#define STAMP(cells, width, height, x, y, facing) stamp(cells, sizeof cells / sizeof *cells, width, height, x, y, facing)

static void line(int x, int y, int to_x, int to_y, int alive)
{
    const int dx = abs(to_x - x), dy = -abs(to_y - y), sx = x < to_x ? 1 : -1, sy = y < to_y ? 1 : -1;
    for (int error = dx + dy;;) {
        plot(x, y, alive);
        if (x == to_x && y == to_y) return;
        const int twice = 2 * error;
        if (twice >= dy) { error += dy; x += sx; }
        if (twice <= dx) { error += dx; y += sy; }
    }
}

/* What comes out goes by the tick and the place alone. */
static void soup(int x, int y)
{
    uint32_t s = ((life.tick + 1) * UINT32_C(0x9e3779b1) ^ ((uint32_t)x << 16 | (uint32_t)y)) | 1;
    for (int dy = 0; dy < SOUP; dy++) for (int dx = 0; dx < SOUP; dx++) {
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        plot(x + dx, y + dy, (s & 7) < 3);
    }
}

static void generation(void)
{
    static uint8_t next[CELLS];
    const uint8_t *cells = life.cells;
    for (int y = 0; y < HEIGHT; y++) {
        const uint8_t *up = cells + (y ? y - 1 : HEIGHT - 1) * WIDTH, *row = cells + y * WIDTH, *down = cells + (y + 1) % HEIGHT * WIDTH;
        for (int x = 0; x < WIDTH; x++) {
            const int l = x ? x - 1 : WIDTH - 1, r = (x + 1) % WIDTH, age = row[x];
            const int n = !!up[l] + !!up[x] + !!up[r] + !!row[l] + !!row[r] + !!down[l] + !!down[x] + !!down[r];
            next[y * WIDTH + x] = age ? (n == 2 || n == 3 ? (age < 255 ? age + 1 : 255) : 0) : n == 3;
        }
    }
    memcpy(life.cells, next, CELLS);
    life.generation++;
}

static void input(int seat, const char *text)
{
    struct op o = {0};
    if (!live_whole(&text, 1, 11, ',', &o.op) || !live_whole(&text, 0, WIDTH - 1, ',', &o.x) || !live_whole(&text, 0, HEIGHT - 1, ',', &o.y) ||
        !live_whole(&text, 0, WIDTH - 1, ',', &o.a) || !live_whole(&text, 0, HEIGHT - 1, ',', &o.b) || !live_whole(&text, 1, 999999999, 0, &o.n)) o.op = 0;
    held[seat] = o;
}

static void tick(void)
{
    int step = 0;
    did.count = 0;
    for (int seat = 0; seat < game.seats; seat++) {
        const struct op o = held[seat];
        if (!o.op || life.done[seat] == (uint32_t)o.n) continue;
        life.done[seat] = (uint32_t)o.n;
        if (o.op > 2) did.of[did.count].seat = seat, did.of[did.count].op = o.op, did.of[did.count++].x = o.x;
        switch (o.op) {
        case 1: case 2: line(o.x, o.y, o.a, o.b, o.op == 1); break;
        case 3: STAMP(glider, 3, 3, o.x, o.y, o.a); break;
        case 4: STAMP(pulsar, 13, 13, o.x, o.y, 0); break;
        case 5: life.paused = 1; break;
        case 6: life.paused = 0; break;
        case 7: step = 1; break;
        case 8: memset(life.cells, 0, CELLS); break;
        case 9: soup(o.x, o.y); break;
        case 10: life.speed = o.x < 1 ? 1 : o.x > SLOWEST ? SLOWEST : (uint32_t)o.x; life.phase = 0; break;
        case 11: STAMP(gun, 36, 9, o.x, o.y, o.a); break;
        }
    }
    life.tick++;
    if (life.paused) {
        if (step) generation();
    } else if (++life.phase >= life.speed) {
        life.phase = 0;
        generation();
    }
}

/* Young cells are bright, older ones settle into blue. */
static void draw(int seat)
{
    (void)seat; /* everybody sees the same board */
    static uint8_t pixels[CELLS];
    uint32_t rgb[AGES + 1] = { 0x070a10 };
    for (uint32_t age = 1; age <= AGES; age++) rgb[age] = (220 - 6 * age) << 16 | (250 - 3 * age) << 8 | (160 + 2 * age);
    for (int i = 0; i < CELLS; i++) pixels[i] = life.cells[i] < AGES ? life.cells[i] : AGES;
    live_present((int)life.tick, WIDTH, HEIGHT, pixels, rgb, AGES + 1);
}

/* FNV-1a over the whole game. */
static uint64_t digest(void)
{
    const uint8_t *bytes = (const uint8_t *)&life;
    uint64_t hash = UINT64_C(14695981039346656037);
    for (size_t i = 0; i < sizeof life; i++) hash = (hash ^ bytes[i]) * UINT64_C(1099511628211);
    return hash;
}

static void happened(void)
{
    for (int i = 0; i < did.count && told.count < DEEDS; i++) told.of[told.count++] = did.of[i];
}

static void events(struct live_text *out)
{
    for (int i = 0; i < told.count; i++)
        live_put(out, "%s{\"seat\":%d,\"op\":%d,\"x\":%d}", i ? "," : "", told.of[i].seat, told.of[i].op, told.of[i].x);
    told.count = 0;
}

static int at(void) { return (int)life.tick; }

static void shown(struct live_text *out)
{
    int alive = 0;
    for (int i = 0; i < CELLS; i++) alive += life.cells[i] != 0;
    live_put(out, "\"generation\":%u,\"alive\":%d,\"paused\":%s,\"speed\":%u", (unsigned)life.generation, alive, life.paused ? "true" : "false", (unsigned)life.speed);
}

int main(int argc, char **argv)
{
    char *end = NULL;
    const long seats = argc == 3 && !strcmp(argv[1], "--seats") ? strtol(argv[2], &end, 10) : 4;
    if ((argc != 1 && !end) || (end && *end) || seats < 1 || seats > LIVE_MAX_SEATS) live_refuse(2, "usage: life [--seats 1..%d]", LIVE_MAX_SEATS);
    game = (struct live_game){ .name = "life", .seats = (int)seats, .at = at, .input = input, .tick = tick, .draw = draw, .digest = digest, .happened = happened, .events = events, .shown = shown };
    /* The board everybody starts from */
    STAMP(glider, 3, 3, 6, 6, 0);
    STAMP(glider, 3, 3, 30, 10, 1);
    STAMP(pulsar, 13, 13, 58, 24, 0);
    soup(14, 36);
    live_run(&game);
}
