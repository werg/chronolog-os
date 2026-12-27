// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * Freedoom as a live process of Chronolog OS (live-proc.c has the protocol).
 *
 *   freedoom [--seats 2..4] [--map 1..32] [--skill 1..5]      (defaults 4, 1, 2)
 *   DOOM_WAD=<path of the Freedoom Phase 2 IWAD>              (default /pkg/freedoom/freedoom2.wad)
 *
 * A seat's input is forward,side,turn,weapon,fire,use. It is told of the sounds that its ticks
 * started, {"name":…,"x":…,"y":…}, and beside each picture of the players:
 *   "players":[{"x","y","z","angle","health","armor","weapon","ammo","alive","kills"}, …]
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>

#include "doom-proc.h"
#include "live-proc.h"

/* What is told of the sounds of one line: a catch-up of many tics need not play them all. */
#define MOST_EVENTS 32

/* The picture and palette, where the engine keeps them (i_video.c). */
extern uint8_t *I_VideoBuffer;
extern struct { uint32_t b : 8, g : 8, r : 8, a : 8; } colors[256];

/* The engine narrates on standard output, which here carries only the answers. The linker sends
   every write through this (--wrap=__wasi_fd_write); errors on standard error pass. */
__wasi_errno_t __real___wasi_fd_write(__wasi_fd_t, const __wasi_ciovec_t *, size_t, __wasi_size_t *);
__wasi_errno_t __wrap___wasi_fd_write(__wasi_fd_t fd, const __wasi_ciovec_t *iovs, size_t count, __wasi_size_t *written)
{
    if (fd == 1 && !live_speaking) {
        *written = 0;
        for (size_t i = 0; i < count; i++) *written += iovs[i].buf_len;
        return 0;
    }
    return __real___wasi_fd_write(fd, iovs, count, written);
}

static int seats = CHRONOLOG_MAX_SEATS;
static int commands[CHRONOLOG_MAX_SEATS][4];

static void input(int seat, const char *text)
{
    int v[6];
    static const struct { int minimum, maximum; } bounds[6] = {{-50, 50}, {-40, 40}, {-32768, 32767}, {0, 8}, {0, 1}, {0, 1}};
    int *command = commands[seat];
    memset(command, 0, sizeof commands[seat]);
    for (int i = 0; i < 6; i++)
        if (!live_whole(&text, bounds[i].minimum, bounds[i].maximum, i < 5 ? ',' : 0, &v[i])) return;
    for (int i = 0; i < 3; i++) command[i] = v[i];
    command[3] = v[4] | v[5] << 1 | (v[3] ? 4 | (v[3] - 1) << 3 : 0);
}

static void tick(void) { chronolog_tick((const int (*)[4])commands); }

static void draw(int seat)
{
    uint32_t rgb[256];
    chronolog_draw(seat);
    for (int i = 0; i < 256; i++) rgb[i] = (uint32_t)(colors[i].r << 16 | colors[i].g << 8 | colors[i].b);
    live_present(chronolog_tic(), 320, 200, I_VideoBuffer, rgb, 256);
}

/* The sounds of the tics of the line that runs. The names are the engine's, which stay. */
static struct chronolog_sound heard[MOST_EVENTS];
static int heard_count;

static void happened(void)
{
    int count;
    const struct chronolog_sound *sounds = chronolog_sounds(&count);
    for (int i = 0; i < count && heard_count < MOST_EVENTS; i++) heard[heard_count++] = sounds[i];
}

static void events(struct live_text *out)
{
    for (int i = 0; i < heard_count; i++) {
        live_put(out, "%s{\"name\":\"%.8s\"", i ? "," : "", heard[i].name);
        if (heard[i].placed) live_put(out, ",\"x\":%.17g,\"y\":%.17g", heard[i].x / 65536.0, heard[i].y / 65536.0);
        live_put(out, "}");
    }
    heard_count = 0;
}

static void shown(struct live_text *out)
{
    live_put(out, "\"players\":[");
    for (int i = 0; i < seats; i++) {
        const struct chronolog_player p = chronolog_player(i);
        live_put(out, "%s{\"x\":%.17g,\"y\":%.17g,\"z\":%.17g,\"angle\":%lu,\"health\":%d,\"armor\":%d,\"weapon\":%d,\"ammo\":%d,\"alive\":%s,\"kills\":%d}",
            i ? "," : "", p.x / 65536.0, p.y / 65536.0, p.z / 65536.0, (unsigned long)p.angle,
            p.health, p.armor, p.weapon, p.ammo, p.alive ? "true" : "false", p.kills);
    }
    live_put(out, "]");
}

static int argument(const char *value, const char *name, int minimum, int maximum)
{
    char *end;
    const long n = value ? strtol(value, &end, 10) : 0;
    if (!value || !*value || *end || n < minimum || n > maximum) live_refuse(2, "%s must be an integer from %d through %d", name, minimum, maximum);
    return (int)n;
}

int main(int argc, char **argv)
{
    int map = 1, skill = 2;
    for (int i = 1; i < argc; i += 2) {
        const char *value = i + 1 < argc ? argv[i + 1] : NULL;
        if (!strcmp(argv[i], "--seats")) seats = argument(value, argv[i], 2, CHRONOLOG_MAX_SEATS);
        else if (!strcmp(argv[i], "--map")) map = argument(value, argv[i], 1, 32);
        else if (!strcmp(argv[i], "--skill")) skill = argument(value, argv[i], 1, 5);
        else live_refuse(2, "unknown argument %.64s (--seats, --map, --skill)", argv[i]);
    }
    const char *wad = getenv("DOOM_WAD");
    if (!wad || !*wad) wad = "/pkg/freedoom/freedoom2.wad";
    if (access(wad, R_OK)) live_refuse(1, "cannot read the Freedoom WAD %.128s", wad);
    if (!chronolog_start(wad, map, skill, seats)) live_refuse(1, "expected a Freedoom WAD whose map has %d cooperative starts", seats);
    static struct live_game game = { "freedoom", 0, chronolog_tic, input, tick, draw, chronolog_digest, happened, events, shown };
    game.seats = seats;
    live_run(&game);
}
