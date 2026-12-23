/* SPDX-License-Identifier: MIT */
/* The only time zone is UTC, and no timer interrupts a program: alarm() arms nothing, so it
 * returns 0 seconds left (CONTRACT.md#signals). */
#include <time.h>
#include <unistd.h>

#define W __attribute__((weak))
W char *tzname[2] = {"UTC", "UTC"};
W int daylight = 0;
W long timezone = 0;
W void tzset(void) {}
W unsigned alarm(unsigned seconds) { (void)seconds; return 0; }
