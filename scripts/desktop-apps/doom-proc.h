// SPDX-License-Identifier: GPL-2.0-or-later
/* What doom-proc-main.c asks of the engine (doom-proc-port.c). */
#include <stdint.h>

#define CHRONOLOG_MAX_SEATS 4
#define CHRONOLOG_SOUNDS 16

struct chronolog_sound { const char *name; int placed; int32_t x, y; };
struct chronolog_player {
    int32_t x, y, z;
    uint32_t angle;
    int health, armor, weapon, ammo, alive, kills;
};

int chronolog_start(const char *wad, int map, int skill, int seats);
int chronolog_tic(void);
void chronolog_tick(const int input[CHRONOLOG_MAX_SEATS][4]);
void chronolog_draw(int seat);
uint64_t chronolog_digest(void);
const struct chronolog_sound *chronolog_sounds(int *count);
struct chronolog_player chronolog_player(int seat);
