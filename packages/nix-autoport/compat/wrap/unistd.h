#include_next <unistd.h>
#ifndef CHRONOLOG_WRAP_UNISTD_H
#define CHRONOLOG_WRAP_UNISTD_H
#ifdef __cplusplus
extern "C" {
#endif
/* Weak definitions live in libchronolog-wasi-compat.a. Preview 1 has no users, ownership or alarms. */
int chown(const char *, uid_t, gid_t); int fchown(int, uid_t, gid_t); int lchown(const char *, uid_t, gid_t);
uid_t getuid(void); uid_t geteuid(void); gid_t getgid(void); gid_t getegid(void);
int getdtablesize(void); unsigned alarm(unsigned);
int getresuid(uid_t *, uid_t *, uid_t *); int getresgid(gid_t *, gid_t *, gid_t *);
#ifdef __cplusplus
}
#endif
#endif
