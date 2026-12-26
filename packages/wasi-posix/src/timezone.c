/* SPDX-License-Identifier: MIT */
/* The only time zone is UTC. */
#include <time.h>
#include <unistd.h>

#define W __attribute__((weak))
W char *tzname[2] = {"UTC", "UTC"};
W int daylight = 0;
W long timezone = 0;
W void tzset(void) {}
