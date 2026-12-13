#include_next <time.h>
#ifndef CHRONOLOG_WRAP_TIME_H
#define CHRONOLOG_WRAP_TIME_H
#ifdef __cplusplus
extern "C" {
#endif
/* Preview 1 has only UTC. These describe exactly that zone. */
void tzset(void);
extern char *tzname[2];
extern int daylight;
extern long timezone;
#ifdef __cplusplus
}
#endif
#endif
