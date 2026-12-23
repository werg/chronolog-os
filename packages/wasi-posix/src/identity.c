/* SPDX-License-Identifier: MIT */
/* The account's numbers, as the OS shell has them: UID from the environment (1001 without it) and
 * group 1000. Every file belongs to the account (stat.c). */
#include <stdlib.h>
#include "internal.h"

unsigned __chronolog_uid(void) {
  static int known;
  static unsigned uid = 1001;
  if (!known) {
    const char *text = getenv("UID");
    char *end;
    unsigned long value = text && *text >= '0' && *text <= '9' ? strtoul(text, &end, 10) : 0;
    if (text && *text >= '0' && *text <= '9' && !*end && value < 0x7fffffff) uid = (unsigned)value;
    known = 1;
  }
  return uid;
}
