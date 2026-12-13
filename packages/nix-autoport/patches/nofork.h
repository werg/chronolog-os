/* Port shim for programs that fork: wasi-proc-v3 has no fork, so these calls fail with ENOSYS. */
#include <errno.h>
#include <sys/types.h>
static inline pid_t chronolog_fork_unavailable(void) { errno = ENOSYS; return -1; }
