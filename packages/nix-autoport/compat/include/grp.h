#ifndef CHRONOLOG_COMPAT_GRP_H
#define CHRONOLOG_COMPAT_GRP_H
#include <sys/types.h>
struct group { char *gr_name, *gr_passwd; gid_t gr_gid; char **gr_mem; };
#ifdef __cplusplus
extern "C" {
#endif
struct group *getgrgid(gid_t); struct group *getgrnam(const char *); struct group *getgrent(void); void setgrent(void); void endgrent(void);
#ifdef __cplusplus
}
#endif
#endif
