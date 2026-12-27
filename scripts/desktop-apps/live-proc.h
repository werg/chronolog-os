// SPDX-License-Identifier: MIT
/* The live protocol of Chronolog OS (packages/wasm-os/src/live-lines.ts) for a C program that goes
   on by ticks: live-proc.c reads the lines, checks them and answers. The program brings the game. */
#include <stddef.h>
#include <stdint.h>

#define LIVE_MAX_SEATS 16

/* JSON appended to a buffer that is large enough for the worst case. */
struct live_text { char *data; size_t size, used; };
__attribute__((format(printf, 2, 3))) void live_put(struct live_text *out, const char *format, ...);

struct live_game {
    const char *name;
    int seats;
    int (*at)(void);                              /* the ticks run so far */
    void (*input)(int seat, const char *text);    /* what a seat holds in the ticks that follow; anything it can't read is none */
    void (*tick)(void);
    void (*draw)(int seat);                       /* present the picture that a seat sees (live_present) */
    uint64_t (*digest)(void);
    void (*happened)(void);                       /* after a tick whose events are asked for; may be NULL */
    void (*events)(struct live_text *out);        /* those of the line, as the items of a JSON list; may be NULL */
    void (*shown)(struct live_text *out);         /* what a page shows beside the picture: the fields of a JSON object */
};

/* Runs the lines of standard input until its end. */
__attribute__((noreturn)) void live_run(const struct live_game *game);

/* Presents one picture of palette indexes, each row from the left. */
void live_present(int step, int width, int height, const uint8_t *pixels, const uint32_t *rgb, int colors);

/* A whole number at *at within bounds, with `after` behind it, or 0 and nothing read. */
int live_whole(const char **at, long minimum, long maximum, char after, int *value);

/* Ends the process with a message, after what is still to be reported. */
__attribute__((noreturn, format(printf, 2, 3))) void live_refuse(int code, const char *format, ...);

/* Whether what is written to standard output now is an answer (a program that also prints must keep that out). */
extern int live_speaking;
