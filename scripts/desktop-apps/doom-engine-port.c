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

extern ticcmd_t *netcmds;
extern byte consistancy[MAXPLAYERS][BACKUPTICS];
extern gamestate_t wipegamestate;
extern void D_Display(void);

static ticcmd_t commands[MAXPLAYERS];
static int32_t player_data[10];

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

int chronolog_start(int episode, int map, int skill, int seat)
{
    static char map_arg[12], skill_arg[12];
    static char *argv[] = { "freedoom", "-iwad", "/freedoom2.wad", "-warp", map_arg,
        "-skill", skill_arg, "-nosound", "-nomusic", "-noendoom", "-config", "/chronolog.cfg" };
    (void)episode;
    snprintf(map_arg, sizeof(map_arg), "%d", map);
    snprintf(skill_arg, sizeof(skill_arg), "%d", skill);
    doomgeneric_Create(sizeof(argv) / sizeof(argv[0]), argv);
    if (!players[0].mo || !players[1].mo) return 0;
    draw(seat);
    return 1;
}

int chronolog_tick(int f0, int s0, int a0, int b0, int f1, int s1, int a1, int b1, int seat)
{
    const int slot = gametic % BACKUPTICS;
    commands[0] = (ticcmd_t){.forwardmove=f0, .sidemove=s0, .angleturn=a0, .buttons=b0,
        .consistancy=consistancy[0][slot]};
    commands[1] = (ticcmd_t){.forwardmove=f1, .sidemove=s1, .angleturn=a1, .buttons=b1,
        .consistancy=consistancy[1][slot]};
    netcmds = commands;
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
