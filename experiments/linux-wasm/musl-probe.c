/* SPDX-License-Identifier: MIT
 * An ordinary libc program that launches the existing chronolog-filter C
 * application using posix_spawn and real Linux files/pipes/process semantics.
 * Both programs link Tom's musl port; neither uses WASI system calls.
 */
#define _POSIX_C_SOURCE 200809L
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void fail(const char *message) {
    fprintf(stderr, "CHRONOLOG_MUSL_FAIL: %s\n", message);
    fflush(NULL);
    reboot(RB_POWER_OFF);
    _Exit(1);
}

int main(int argc, char **argv) {
    const char input[] = "Ordinary C, real Linux.\n";
    const char expected[] = "ORDINARY C, REAL LINUX.\n";
    if (getpid() != 1 || argc != 1 || strcmp(argv[0], "/init") != 0)
        fail("libc startup or process arguments");

    char *result = malloc(sizeof(expected));
    if (!result) fail("malloc");
    FILE *file = fopen("/input", "wb");
    if (!file || fwrite(input, 1, sizeof(input) - 1, file) != sizeof(input) - 1 || fclose(file))
        fail("stdio input file");

    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) ||
        posix_spawn_file_actions_addopen(&actions, 0, "/input", O_RDONLY, 0) ||
        posix_spawn_file_actions_addopen(&actions, 1, "/output", O_WRONLY | O_CREAT | O_TRUNC, 0600))
        fail("spawn file actions");

    char *filter_argv[] = {"chronolog-filter", "--upper", NULL};
    pid_t pid;
    int status;
    if (posix_spawn(&pid, "/filter", &actions, NULL, filter_argv, environ))
        fail("posix_spawn");
    posix_spawn_file_actions_destroy(&actions);
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status))
        fail("waitpid child status");

    memset(result, 0, sizeof(expected));
    file = fopen("/output", "rb");
    if (!file || fread(result, 1, sizeof(expected), file) != sizeof(expected) - 1 || fclose(file))
        fail("stdio output file");
    if (strcmp(result, expected)) fail("filter output");
    free(result);

    puts("CHRONOLOG_MUSL_STARTUP");
    puts("CHRONOLOG_MUSL_STDIO");
    puts("CHRONOLOG_MUSL_POSIX_SPAWN");
    puts("CHRONOLOG_MUSL_FILTER");
    puts("CHRONOLOG_MUSL_PASS");
    fflush(NULL);
    reboot(RB_POWER_OFF);
    return 1;
}
