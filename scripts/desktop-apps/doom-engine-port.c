// SPDX-License-Identifier: GPL-2.0-or-later
/* Platform adapter for Doomgeneric. Simulation and rendering stay upstream. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "doomgeneric.h"
#include "doomstat.h"
#include "d_loop.h"
#include "d_event.h"
#include "d_items.h"
#include "g_game.h"
#include "m_menu.h"
#include "i_sound.h"
#include "sounds.h"

extern ticcmd_t *netcmds;
extern byte consistancy[MAXPLAYERS][BACKUPTICS];
extern gamestate_t wipegamestate;
extern void D_Display(void);

static ticcmd_t commands[MAXPLAYERS];
static int32_t player_data[10];
/* Read by the patched D_ConnectNetGame: seats 0 .. chronolog_seats - 1 play. */
int chronolog_seats = 2;

/* The sounds the last tick started, for the page to play: [count, then per sound the sfx index,
   whether it has a place in the map, and that place's x and y]. The game never reads them and
   chronolog_digest does not hash them; the patched S_StartSound reports each start here. */
#define CHRONOLOG_SOUNDS 16
static int32_t sound_events[1 + CHRONOLOG_SOUNDS * 4];

void chronolog_sound(const void *origin_p, const sfxinfo_t *sfx)
{
    /* A sector's sound origin (degenmobj_t) starts like an mobj_t: thinker, x, y, z. */
    const mobj_t *origin = origin_p;
    const sfxinfo_t *played = sfx->link ? sfx->link : sfx;
    if (sound_events[0] >= CHRONOLOG_SOUNDS) return;
    int32_t *event = &sound_events[1 + sound_events[0]++ * 4];
    event[0] = (int32_t)(played - S_sfx);
    event[1] = origin != NULL;
    event[2] = origin ? origin->x : 0;
    event[3] = origin ? origin->y : 0;
}

const int32_t *chronolog_sounds(void) { return sound_events; }

/* The lump of a sound: "DS" and its name, as I_GetSfxLumpNum names it. */
const char *chronolog_sound_name(int index)
{
    return index > 0 && index < NUMSFX ? S_sfx[index].name : "";
}

void DG_Init(void) {}
void DG_SleepMs(uint32_t ms) { (void)ms; }
uint32_t DG_GetTicksMs(void) { return 1 + (uint32_t)(((uint64_t)gametic * 1000) / 35); }
int DG_GetKey(int *pressed, unsigned char *key) { (void)pressed; (void)key; return 0; }
void DG_SetWindowTitle(const char *title) { (void)title; }

void DG_DrawFrame(void)
{
    /* Doomgeneric writes BGRA on little-endian Wasm. Browser ImageData is RGBA. */
    for (int i = 0; i < DOOMGENERIC_RESX * DOOMGENERIC_RESY; i++) {
        uint32_t pixel = DG_ScreenBuffer[i];
        DG_ScreenBuffer[i] = 0xff000000u | (pixel & 0x0000ff00u)
            | ((pixel & 0x00ff0000u) >> 16) | ((pixel & 0xffu) << 16);
    }
}

static void draw(int seat)
{
    const int tic = gametic;
    /* D_Display skips the level view before the first tic. Its clock and seat
       here select presentation only. The simulation always uses console 0. */
    displayplayer = seat;
    if (!tic) gametic = 1;
    wipegamestate = gamestate;
    D_Display();
    gametic = tic;
    displayplayer = 0;
}

int chronolog_start(int episode, int map, int skill, int seat, int seats)
{
    static char map_arg[12], skill_arg[12];
    static char *argv[] = { "freedoom", "-iwad", "/freedoom2.wad", "-warp", map_arg,
        "-skill", skill_arg, "-nosound", "-nomusic", "-noendoom", "-config", "/chronolog.cfg" };
    (void)episode;
    if (seats < 2 || seats > MAXPLAYERS || seat < 0 || seat >= seats) return 0;
    chronolog_seats = seats;
    snprintf(map_arg, sizeof(map_arg), "%d", map);
    snprintf(skill_arg, sizeof(skill_arg), "%d", skill);
    doomgeneric_Create(sizeof(argv) / sizeof(argv[0]), argv);
    for (int i = 0; i < seats; i++) if (!players[i].mo) return 0;
    draw(seat);
    return 1;
}

/* One command per seat: forward, side, turn and buttons, four values each.
   Seats beyond chronolog_seats are not in the game and get empty commands. */
int chronolog_tick(int f0, int s0, int a0, int b0, int f1, int s1, int a1, int b1,
                   int f2, int s2, int a2, int b2, int f3, int s3, int a3, int b3, int seat)
{
    const int slot = gametic % BACKUPTICS;
    const int input[MAXPLAYERS][4] = {{f0, s0, a0, b0}, {f1, s1, a1, b1}, {f2, s2, a2, b2}, {f3, s3, a3, b3}};
    for (int i = 0; i < MAXPLAYERS; i++) {
        commands[i] = i < chronolog_seats
            ? (ticcmd_t){.forwardmove=input[i][0], .sidemove=input[i][1], .angleturn=input[i][2],
                .buttons=input[i][3], .consistancy=consistancy[i][slot]}
            : (ticcmd_t){0};
    }
    netcmds = commands;
    sound_events[0] = 0;
    M_Ticker();
    G_Ticker();
    gametic++;
    if (seat >= 0) draw(seat);
    return gametic;
}

const pixel_t *chronolog_frame(void) { return DG_ScreenBuffer; }

const int32_t *chronolog_player(int seat)
{
    const player_t *p = &players[seat];
    const mobj_t *m = p->mo;
    player_data[0] = m ? m->x : 0;
    player_data[1] = m ? m->y : 0;
    player_data[2] = m ? m->z : 0;
    player_data[3] = m ? (int32_t)m->angle : 0;
    player_data[4] = p->health;
    player_data[5] = p->armorpoints;
    player_data[6] = p->readyweapon;
    const ammotype_t ammo = weaponinfo[p->readyweapon].ammo;
    player_data[7] = ammo < NUMAMMO ? p->ammo[ammo] : 0;
    player_data[8] = p->playerstate == PST_LIVE;
    player_data[9] = p->killcount;
    return player_data;
}
