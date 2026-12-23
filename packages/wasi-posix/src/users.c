/* SPDX-License-Identifier: MIT */
/* The one account a program runs as, numbered in identity.c and named by LOGNAME or USER (the OS sets USER
 * to the account running the command) with HOME as its directory. There is no user database: any
 * other name or ID has no entry, and without a name in the environment there is none at all. */
#include <errno.h>
#include <grp.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "internal.h"

#define UID ((uid_t)__chronolog_uid())
#define GID ((gid_t)CHRONOLOG_GID)
#define W __attribute__((weak))

static int fail(int error) { errno = error; return -1; }

W uid_t getuid(void) { return UID; }
W uid_t geteuid(void) { return UID; }
W gid_t getgid(void) { return GID; }
W gid_t getegid(void) { return GID; }
W int getresuid(uid_t *r, uid_t *e, uid_t *s) { *r = *e = *s = UID; return 0; }
W int getresgid(gid_t *r, gid_t *e, gid_t *s) { *r = *e = *s = GID; return 0; }
W int issetugid(void) { return 0; }

/* Taking the identity the process already has succeeds; there is no other to take. -1 keeps one. */
static int same(unsigned id, unsigned own) { return id == own || id == (unsigned)-1; }
W int setuid(uid_t u) { return u == UID ? 0 : fail(EPERM); }
W int seteuid(uid_t u) { return u == UID ? 0 : fail(EPERM); }
W int setgid(gid_t g) { return g == GID ? 0 : fail(EPERM); }
W int setegid(gid_t g) { return g == GID ? 0 : fail(EPERM); }
W int setreuid(uid_t r, uid_t e) { return same(r, UID) && same(e, UID) ? 0 : fail(EPERM); }
W int setregid(gid_t r, gid_t e) { return same(r, GID) && same(e, GID) ? 0 : fail(EPERM); }
W int setresuid(uid_t r, uid_t e, uid_t s) { return same(r, UID) && same(e, UID) && same(s, UID) ? 0 : fail(EPERM); }
W int setresgid(gid_t r, gid_t e, gid_t s) { return same(r, GID) && same(e, GID) && same(s, GID) ? 0 : fail(EPERM); }

/* No supplementary groups. */
W int getgroups(int n, gid_t list[]) { (void)list; return n < 0 ? fail(EINVAL) : 0; }
W int setgroups(size_t n, const gid_t *list) { (void)list; return n == 0 ? 0 : fail(EPERM); }
W int initgroups(const char *user, gid_t g) { (void)user; return g == GID ? 0 : fail(EPERM); }
W int getgrouplist(const char *user, gid_t g, gid_t *list, int *n) {
  (void)user;
  int room = *n;
  *n = 1;
  if (room < 1) return -1;
  list[0] = g;
  return 1;
}

static const char *account(void) {
  const char *name = getenv("LOGNAME");
  if (!name || !*name) name = getenv("USER");
  return name && *name ? name : NULL;
}

static char *put(char **at, size_t *left, const char *s) {
  size_t n = strlen(s) + 1;
  if (n > *left) return NULL;
  char *out = memcpy(*at, s, n);
  *at += n;
  *left -= n;
  return out;
}

static int fill_passwd(const char *name, struct passwd *pw, char *buf, size_t size, struct passwd **out) {
  const char *home = getenv("HOME");
  *pw = (struct passwd){.pw_uid = UID, .pw_gid = GID};
  if (!(pw->pw_name = put(&buf, &size, name)) || !(pw->pw_passwd = put(&buf, &size, "x")) ||
      !(pw->pw_gecos = put(&buf, &size, "")) || !(pw->pw_dir = put(&buf, &size, home && *home ? home : "/")) ||
      !(pw->pw_shell = put(&buf, &size, "/bin/sh"))) return ERANGE;
  *out = pw;
  return 0;
}

W int getpwuid_r(uid_t uid, struct passwd *pw, char *buf, size_t size, struct passwd **out) {
  const char *name = account();
  *out = NULL;
  return uid == UID && name ? fill_passwd(name, pw, buf, size, out) : 0;
}

W int getpwnam_r(const char *want, struct passwd *pw, char *buf, size_t size, struct passwd **out) {
  const char *name = account();
  *out = NULL;
  return name && !strcmp(want, name) ? fill_passwd(name, pw, buf, size, out) : 0;
}

/* The group has the account's name and no listed members. */
static int fill_group(const char *name, struct group *gr, char *buf, size_t size, struct group **out) {
  size_t pad = -(uintptr_t)buf % sizeof(char *);
  if (size < pad + sizeof(char *)) return ERANGE;
  char **members = (char **)(buf + pad);
  members[0] = NULL;
  buf += pad + sizeof(char *);
  size -= pad + sizeof(char *);
  *gr = (struct group){.gr_gid = GID, .gr_mem = members};
  if (!(gr->gr_name = put(&buf, &size, name)) || !(gr->gr_passwd = put(&buf, &size, "x"))) return ERANGE;
  *out = gr;
  return 0;
}

W int getgrgid_r(gid_t gid, struct group *gr, char *buf, size_t size, struct group **out) {
  const char *name = account();
  *out = NULL;
  return gid == GID && name ? fill_group(name, gr, buf, size, out) : 0;
}

W int getgrnam_r(const char *want, struct group *gr, char *buf, size_t size, struct group **out) {
  const char *name = account();
  *out = NULL;
  return name && !strcmp(want, name) ? fill_group(name, gr, buf, size, out) : 0;
}

/* The static record of the calls without _r, in a buffer that grows to fit HOME. */
#define STATIC_RECORD(type, call)                                       \
  static struct type record;                                            \
  static char *buf;                                                     \
  static size_t size;                                                   \
  struct type *out;                                                     \
  int rc;                                                               \
  for (;;) {                                                            \
    rc = size ? (call) : ERANGE;                                        \
    if (rc != ERANGE) break;                                            \
    char *next = realloc(buf, size ? size * 2 : 256);                   \
    if (!next) { rc = ENOMEM; break; }                                  \
    buf = next;                                                         \
    size = size ? size * 2 : 256;                                       \
  }                                                                     \
  if (rc) { errno = rc; return NULL; }                                  \
  return out;

W struct passwd *getpwuid(uid_t uid) { STATIC_RECORD(passwd, getpwuid_r(uid, &record, buf, size, &out)) }
W struct passwd *getpwnam(const char *name) { STATIC_RECORD(passwd, getpwnam_r(name, &record, buf, size, &out)) }
W struct group *getgrgid(gid_t gid) { STATIC_RECORD(group, getgrgid_r(gid, &record, buf, size, &out)) }
W struct group *getgrnam(const char *name) { STATIC_RECORD(group, getgrnam_r(name, &record, buf, size, &out)) }

static int pw_done, gr_done;
W void setpwent(void) { pw_done = 0; }
W void endpwent(void) { pw_done = 0; }
W struct passwd *getpwent(void) { return pw_done++ ? (pw_done = 1, NULL) : getpwuid(UID); }
W void setgrent(void) { gr_done = 0; }
W void endgrent(void) { gr_done = 0; }
W struct group *getgrent(void) { return gr_done++ ? (gr_done = 1, NULL) : getgrgid(GID); }

W int putpwent(const struct passwd *p, FILE *f) {
  return fprintf(f, "%s:%s:%u:%u:%s:%s:%s\n", p->pw_name, p->pw_passwd, (unsigned)p->pw_uid, (unsigned)p->pw_gid,
                 p->pw_gecos, p->pw_dir, p->pw_shell) < 0 ? -1 : 0;
}

W int getlogin_r(char *buf, size_t size) {
  char *name = getlogin();
  if (!name) return errno;
  if (strlen(name) >= size) return ERANGE;
  strcpy(buf, name);
  return 0;
}

/* Nothing records logins. */
W char *getusershell(void) { return NULL; }
W void setusershell(void) {}
W void endusershell(void) {}
