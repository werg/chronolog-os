/* SPDX-License-Identifier: MIT */
/* File modes and times, which need a runtime with wasi_ext.path_chmod and fd_chmod. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
    char name[] = "/tmp/partXXXXXX";
    if (mkstemp(name) < 0) return 1;
    struct stat st;
    printf("created %o", stat(name, &st) ? 0 : st.st_mode & 07777);
    printf(", chmod %d", chmod(name, S_IFREG | 0755));
    printf(" -> %o", stat(name, &st) ? 0 : st.st_mode & 07777);
    printf(", setuid bit %d %s\n", chmod(name, 04755), errno == ENOSYS ? "ENOSYS" : strerror(errno));
    umask(027);
    int made = open("/tmp/tool", O_CREAT | O_WRONLY | O_CLOEXEC, 0777);
    printf("open 0777 under umask 027: %o, close-on-exec %d\n", fstat(made, &st) ? 0 : st.st_mode & 07777, fcntl(made, F_GETFD));
    int ro = open("/tmp/object", O_CREAT | O_WRONLY | O_EXCL, 0444);
    printf("read-only file: %o, wrote %zd\n", fstat(ro, &st) ? 0 : st.st_mode & 07777, write(ro, "abc", 3));
    struct timespec times[2] = {{.tv_sec = 5}, {.tv_sec = 1000}};
    printf("mtime: %d", utimensat(AT_FDCWD, name, times, 0));
    printf(" -> %lld\n", stat(name, &st) ? -1LL : (long long)st.st_mtime);
    return 0;
}
