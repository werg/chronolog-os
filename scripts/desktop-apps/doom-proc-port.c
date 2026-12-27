// SPDX-License-Identifier: GPL-2.0-or-later
/* Platform adapter for Doomgeneric as a WASI process (doom-proc-main.c starts it).
   Simulation and rendering stay upstream. The picture is read where the engine draws it, as
   palette indexes (I_VideoBuffer) with the palette of I_SetPalette (colors). */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "doomgeneric.h"
#include "doomstat.h"
#include "d_loop.h"
#include "d_event.h"
#include "d_items.h"
#include "g_game.h"
#include "m_menu.h"
#include "p_local.h"
#include "i_sound.h"
#include "sounds.h"
#include "w_wad.h"
#include "z_zone.h"

#include "doom-proc.h"

extern ticcmd_t *netcmds;
extern byte consistancy[MAXPLAYERS][BACKUPTICS];
extern gamestate_t wipegamestate;
extern void D_Display(void);
extern int numtextures, *texturecompositesize;
extern byte **texturecomposite;
extern void R_GenerateComposite(int texture);

/* MiB of zone memory (-mb): the level and its things (about 2 MiB on the largest map) and the
   wall textures made below (3.2 MiB). 6 boots every map with little to spare; 5 does not. */
#define CHRONOLOG_ZONE "7"

static ticcmd_t commands[MAXPLAYERS];
/* Read by the patched D_ConnectNetGame: seats 0 .. chronolog_seats - 1 play. */
int chronolog_seats = 2;

/* The sounds the current tic started. The game never reads them and chronolog_digest does not
   hash them; the patched S_StartSound reports each start here. */
static struct chronolog_sound sounds[CHRONOLOG_SOUNDS];
static int sound_count;

void chronolog_sound(const void *origin_p, const sfxinfo_t *sfx)
{
    /* A sector's sound origin (degenmobj_t) starts like an mobj_t: thinker, x, y, z. */
    const mobj_t *origin = origin_p;
    const sfxinfo_t *played = sfx->link ? sfx->link : sfx;
    if (sound_count >= CHRONOLOG_SOUNDS || played - S_sfx <= 0 || played - S_sfx >= NUMSFX) return;
    sounds[sound_count++] = (struct chronolog_sound){
        .name = played->name, .placed = origin != NULL,
        .x = origin ? origin->x : 0, .y = origin ? origin->y : 0,
    };
}

const struct chronolog_sound *chronolog_sounds(int *count) { *count = sound_count; return sounds; }

/* No clock and no input device: the game's time is its own tic count. */
void DG_Init(void) {}
void DG_SleepMs(uint32_t ms) { (void)ms; }
uint32_t DG_GetTicksMs(void) { return 1 + (uint32_t)(((uint64_t)gametic * 1000) / 35); }
int DG_GetKey(int *pressed, unsigned char *key) { (void)pressed; (void)key; return 0; }
void DG_SetWindowTitle(const char *title) { (void)title; }
void DG_DrawFrame(void) {}
/* wasi-libc has no shell; upstream only asks for one to show an error dialog. */
int system(const char *command) { (void)command; return -1; }

/* The engine makes a directory for saved games at start; a process of the game saves none
   (--wrap=M_MakeDirectory). */
void __wrap_M_MakeDirectory(char *path) { (void)path; }

void chronolog_draw(int seat)
{
    /* Its clock and seat here select presentation only. The simulation always uses console 0.
       D_Display skips the level view before the first tic, in which a player's eyes first get
       their height: the picture of a game that nobody played yet has them where that tic will. */
    const int tic = gametic;
    player_t *const player = &players[seat];
    const fixed_t eyes = player->viewz;
    if (!tic) {
        gametic = 1;
        player->viewz = player->mo->z + VIEWHEIGHT;
    }
    displayplayer = seat;
    wipegamestate = gamestate;
    D_Display();
    displayplayer = 0;
    player->viewz = eyes;
    gametic = tic;
}

int chronolog_start(const char *wad, int map, int skill, int seats)
{
    static char map_arg[12], skill_arg[12];
    static char *argv[] = { "freedoom", "-iwad", NULL, "-warp", map_arg,
        "-skill", skill_arg, "-nosound", "-nomusic", "-noendoom", "-config", "/chronolog.cfg",
        "-mb", CHRONOLOG_ZONE };
    argv[2] = (char *)wad;
    chronolog_seats = seats;
    snprintf(map_arg, sizeof(map_arg), "%d", map);
    snprintf(skill_arg, sizeof(skill_arg), "%d", skill);
    doomgeneric_Create(sizeof(argv) / sizeof(argv[0]), argv);
    if (W_CheckNumForName("FREEDOOM") < 0) return 0;
    for (int i = 0; i < seats; i++) if (!players[i].mo) return 0;
    /* The engine puts a wall texture of several patches together when it first draws it, and may
       drop it again. All are made now and kept: drawing allocates nothing and these pages rest. */
    for (int i = 0; i < numtextures; i++) {
        if (!texturecompositesize[i]) continue;
        if (!texturecomposite[i]) R_GenerateComposite(i);
        Z_ChangeTag(texturecomposite[i], PU_STATIC);
    }
    return 1;
}

int chronolog_tic(void) { return gametic; }

/* One command per seat: forward, side, turn and buttons. Seats beyond chronolog_seats are not
   in the game and get empty commands. */
void chronolog_tick(const int input[CHRONOLOG_MAX_SEATS][4])
{
    const int slot = gametic % BACKUPTICS;
    for (int i = 0; i < MAXPLAYERS; i++) {
        commands[i] = i < chronolog_seats
            ? (ticcmd_t){.forwardmove=input[i][0], .sidemove=input[i][1], .angleturn=input[i][2],
                .buttons=input[i][3], .consistancy=consistancy[i][slot]}
            : (ticcmd_t){0};
    }
    netcmds = commands;
    sound_count = 0;
    M_Ticker();
    G_Ticker();
    gametic++;
}

struct chronolog_player chronolog_player(int seat)
{
    const player_t *p = &players[seat];
    const mobj_t *m = p->mo;
    const ammotype_t ammo = weaponinfo[p->readyweapon].ammo;
    return (struct chronolog_player){
        .x = m ? m->x : 0, .y = m ? m->y : 0, .z = m ? m->z : 0, .angle = m ? m->angle : 0,
        .health = p->health, .armor = p->armorpoints, .weapon = p->readyweapon,
        .ammo = ammo < NUMAMMO ? p->ammo[ammo] : 0,
        .alive = p->playerstate == PST_LIVE, .kills = p->killcount,
    };
}
