// SPDX-License-Identifier: MIT
// cc, gcc, c++, g++, clang, clang++ and ld for Chronolog OS: the gcc-style front end of the image's Clang.
//
// Clang and LLD are one multi-call WASI program, /pkg/llvm, that picks its tool from argv[0]. It
// cannot start processes itself, so this driver does what clang's own driver would: a compile,
// preprocess or syntax check runs as one `clang` process (its -cc1 runs in-process); anything that
// links first asks `clang -###` for the jobs it would run and then runs each one as an OS process
// through posix_spawn (libchronolog-posix). The job lines are clang's own, so every option, input
// kind and default library is exactly what wasi-sdk 34's clang does with this sysroot.
//
// Defaults, before the caller's own arguments (later options win):
//   --target=wasm32-wasip1-threads -pthread
//                               every program can start threads, as with glibc, so a configure script that
//                               looks for them finds them; -Wl,--import-memory -Wl,--export-memory
//                               -Wl,--max-memory=4294967296 on links: the threads' memory, whose limit is the runtime's
//   --sysroot / -resource-dir   the package's lib tree (/pkg/<argv0>/lib/{sysroot,resource})
//   -isystem posix/include      libchronolog-posix's headers ahead of wasi-libc's (processes,
//                               pipes, signals, terminals), and on links -lchronolog-posix
//   -msimd128                   128-bit SIMD, as compilers for other computers use theirs
//   -mexception-handling -mllvm -wasm-enable-sjlj, -lsetjmp
//                               setjmp/longjmp; code that never calls setjmp gets no Wasm
//                               exception instructions
//   -mllvm -wasm-use-legacy-eh=false
//                               the standard exception instructions, as the sysroot's libraries
//   c++: -fwasm-exceptions, -lunwind
//                               C++ exceptions (-fno-exceptions turns them off)
//   -ffile-prefix-map=<cwd>=.   no build directory in the output
//   -Wl,-z,stack-size=8388608   an executable's stack, as Linux's (the OS's own commands use it)
// These are the auto-porter's wasi-posix flags, so a program built here matches the image's own.
// A -r or -nostdlib link gets none of the link defaults. A -shared link makes a side module for
// dlopen (docs/WASI_DYNAMIC_LINKING.md in Chronolog): -fPIC before the caller's arguments, and
//   -nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--export=__wasm_call_ctors
// after them. It takes libc, libc++ and the POSIX layer from the program that loads it (so -lc,
// -lm, -lz, -lc++ and the like are dropped from its link), imports the exception tags from it,
// and so uses the same exception flags as that program. Symbols stay hidden unless marked, as in
// the image's own builds (wasi-sdk's default; a visible data symbol would become a GOT import of the
// module itself): a library whose functions other code finds with dlsym needs -fvisibility=default.
// A program that calls dlopen is linked a second time, as one that loads libraries: it has all of libc (and c++ all of
// libc++), which a library takes from it, exports what it has and leaves the dl calls to the system.
// A library's memory is the program's and not shared for the linker, which would else import a shared one. Its last step is
// library.c, which gives each thread its own thread_local variables.
// Checked against Chronolog's parseSideModule (C with setjmp, C++ with exceptions, -O0 and -O2).
// GNU ld options that wasm-ld lacks (-Wl,--as-needed, -Wl,-soname,..., which meson and setuptools
// add) are dropped. -dumpmachine answers wasm32-unknown-wasip1, which config.sub knows.
//
// ld runs wasm-ld (the llvm multi-call binary's `ld` is the ELF linker).
//
// Diagnostics: Clang and wasm-ld write them to a pipe, so the driver turns colour on for them
// (-fcolor-diagnostics, -Wl,--color-diagnostics) when its own standard error wants it: never with
// NO_COLOR set, always with CLICOLOR_FORCE set (not 0), else when standard error is a terminal
// whose TERM is not dumb. A -f[no-]color-diagnostics or -fdiagnostics-color of the caller's wins.
// When a build fails, the driver adds a plain hint after the diagnostics for the commonest
// mistakes: a header that is not there, a function used before its header is included, no main,
// a symbol nothing linked defines, a missing library or input file.
#include "library.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

// A native build of this file for its tests names another program (tests/cc-hints.test.mjs).
#ifndef LLVM
#define LLVM "/pkg/llvm"
#endif
#define STACK "-Wl,-z,stack-size=8388608"
#define MAX_ARGS 1024

extern char **environ;

static const char *self = "cc";

static void *xmalloc(size_t n) {
  void *p = malloc(n ? n : 1);
  if (!p) {
    fprintf(stderr, "%s: out of memory\n", self);
    exit(70);
  }
  return p;
}

static char *xstrdup(const char *s) {
  size_t n = strlen(s) + 1;
  return memcpy(xmalloc(n), s, n);
}

static char *concat(const char *a, const char *b) {
  size_t na = strlen(a), nb = strlen(b);
  char *p = xmalloc(na + nb + 1);
  memcpy(p, a, na);
  memcpy(p + na, b, nb + 1);
  return p;
}

typedef struct {
  const char **v;
  int n;
} Args;

static void push(Args *a, const char *s) {
  if (a->n + 1 >= MAX_ARGS) {
    fprintf(stderr, "%s: too many arguments\n", self);
    exit(2);
  }
  a->v[a->n++] = s;
  a->v[a->n] = NULL;
}

static Args args_new(void) {
  Args a = {xmalloc(sizeof(char *) * MAX_ARGS), 0};
  a.v[0] = NULL;
  return a;
}

// Exit status of a finished child, as a shell reports it.
static int status_of(int status) {
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}

// Run /pkg/llvm with argv. With `capture`, its standard error goes to *capture (NUL-terminated).
static int run(const char **argv, char **capture) {
  int fds[2] = {-1, -1};
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  if (capture) {
    if (pipe(fds) != 0) {
      fprintf(stderr, "%s: pipe: %s\n", self, strerror(errno));
      return 71;
    }
    posix_spawn_file_actions_adddup2(&fa, fds[1], 2);
    posix_spawn_file_actions_addclose(&fa, fds[0]);
    posix_spawn_file_actions_addclose(&fa, fds[1]);
  }
  pid_t pid;
  int rc = posix_spawn(&pid, LLVM, &fa, NULL, (char *const *)argv, environ);
  posix_spawn_file_actions_destroy(&fa);
  if (capture) close(fds[1]);
  if (rc != 0) {
    if (capture) close(fds[0]);
    fprintf(stderr, "%s: %s: %s\n", self, LLVM, rc == ENOENT ? "not installed" : strerror(rc));
    return rc == ENOENT ? 127 : 126;
  }
  if (capture) {
    size_t cap = 65536, len = 0;
    char *buf = xmalloc(cap);
    for (;;) {
      if (len + 4096 > cap) {
        cap *= 2;
        char *grown = realloc(buf, cap);
        if (!grown) {
          fprintf(stderr, "%s: out of memory\n", self);
          exit(70);
        }
        buf = grown;
      }
      ssize_t n = read(fds[0], buf + len, cap - len - 1);
      if (n > 0) {
        len += (size_t)n;
        continue;
      }
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    close(fds[0]);
    buf[len] = '\0';
    *capture = buf;
  }
  int status;
  if (waitpid(pid, &status, 0) != pid) {
    fprintf(stderr, "%s: waitpid: %s\n", self, strerror(errno));
    return 71;
  }
  return status_of(status);
}

static int eq(const char *a, const char *b) { return strcmp(a, b) == 0; }

// ---- Hints for a failed build ----

static int color = 0;

// Whether diagnostics are coloured: the caller's own flag, NO_COLOR, CLICOLOR_FORCE, a terminal.
static int want_color(int argc, char **argv) {
  for (int i = 1; i < argc; i++)
    if (strcmp(argv[i], "-fcolor-diagnostics") == 0 || strcmp(argv[i], "-fno-color-diagnostics") == 0 ||
        strncmp(argv[i], "-fdiagnostics-color", 19) == 0 || strncmp(argv[i], "-fno-diagnostics-color", 22) == 0)
      return -1;
  const char *no = getenv("NO_COLOR");
  if (no && *no) return 0;
  const char *force = getenv("CLICOLOR_FORCE");
  if (force && *force && strcmp(force, "0") != 0) return 1;
  const char *term = getenv("TERM");
  return isatty(2) && term && *term && strcmp(term, "dumb") != 0;
}

// The text without ANSI escapes, for matching.
static char *plain_text(const char *s) {
  char *out = xmalloc(strlen(s) + 1), *o = out;
  while (*s) {
    if (s[0] == '\033' && s[1] == '[') {
      s += 2;
      while (*s && !((*s >= '@' && *s <= '~'))) s++;
      if (*s) s++;
      continue;
    }
    *o++ = *s++;
  }
  *o = '\0';
  return out;
}

// The quoted name after `after` in `line` ('name' or `name'), into buf; 0 when there is none.
static int quoted_after(const char *line, const char *after, char *buf, size_t size) {
  const char *p = strstr(line, after);
  if (!p) return 0;
  p += strlen(after);
  if (*p != '\'' && *p != '`' && *p != '"') return 0;
  char close = *p == '"' ? '"' : '\'';
  p++;
  size_t n = 0;
  while (p[n] && p[n] != close && p[n] != '\n') n++;
  if (p[n] != close || n == 0 || n >= size) return 0;
  memcpy(buf, p, n);
  buf[n] = '\0';
  return 1;
}

// The header that declares a common C library name, or NULL.
static const char *header_of(const char *name) {
  static const char *table[][2] = {
    {"printf", "stdio.h"}, {"fprintf", "stdio.h"}, {"sprintf", "stdio.h"}, {"snprintf", "stdio.h"}, {"puts", "stdio.h"},
    {"putchar", "stdio.h"}, {"getchar", "stdio.h"}, {"scanf", "stdio.h"}, {"fopen", "stdio.h"}, {"fclose", "stdio.h"},
    {"fgets", "stdio.h"}, {"fputs", "stdio.h"}, {"perror", "stdio.h"}, {"FILE", "stdio.h"}, {"EOF", "stdio.h"},
    {"stdin", "stdio.h"}, {"stdout", "stdio.h"}, {"stderr", "stdio.h"},
    {"malloc", "stdlib.h"}, {"calloc", "stdlib.h"}, {"realloc", "stdlib.h"}, {"free", "stdlib.h"}, {"exit", "stdlib.h"},
    {"atoi", "stdlib.h"}, {"atof", "stdlib.h"}, {"strtol", "stdlib.h"}, {"strtod", "stdlib.h"}, {"rand", "stdlib.h"},
    {"srand", "stdlib.h"}, {"abs", "stdlib.h"}, {"qsort", "stdlib.h"}, {"getenv", "stdlib.h"},
    {"EXIT_SUCCESS", "stdlib.h"}, {"EXIT_FAILURE", "stdlib.h"},
    {"strlen", "string.h"}, {"strcpy", "string.h"}, {"strncpy", "string.h"}, {"strcmp", "string.h"},
    {"strncmp", "string.h"}, {"strcat", "string.h"}, {"strchr", "string.h"}, {"strrchr", "string.h"},
    {"strstr", "string.h"}, {"strdup", "string.h"}, {"memcpy", "string.h"}, {"memmove", "string.h"},
    {"memset", "string.h"}, {"memcmp", "string.h"},
    {"sqrt", "math.h"}, {"pow", "math.h"}, {"sin", "math.h"}, {"cos", "math.h"}, {"tan", "math.h"}, {"exp", "math.h"},
    {"log", "math.h"}, {"floor", "math.h"}, {"ceil", "math.h"}, {"fabs", "math.h"}, {"round", "math.h"},
    {"isalpha", "ctype.h"}, {"isdigit", "ctype.h"}, {"isspace", "ctype.h"}, {"isupper", "ctype.h"},
    {"islower", "ctype.h"}, {"toupper", "ctype.h"}, {"tolower", "ctype.h"},
    {"time", "time.h"}, {"clock", "time.h"}, {"sleep", "unistd.h"}, {"usleep", "unistd.h"}, {"read", "unistd.h"},
    {"write", "unistd.h"}, {"close", "unistd.h"}, {"getpid", "unistd.h"}, {"isatty", "unistd.h"},
    {"assert", "assert.h"}, {"errno", "errno.h"}, {"bool", "stdbool.h"}, {"true", "stdbool.h"},
    {"false", "stdbool.h"}, {"NULL", "stddef.h"}, {"size_t", "stddef.h"}, {"INT_MAX", "limits.h"},
    {"INT_MIN", "limits.h"}, {"int8_t", "stdint.h"}, {"int16_t", "stdint.h"}, {"int32_t", "stdint.h"},
    {"int64_t", "stdint.h"}, {"uint8_t", "stdint.h"}, {"uint16_t", "stdint.h"}, {"uint32_t", "stdint.h"},
    {"uint64_t", "stdint.h"}, {NULL, NULL}};
  for (int k = 0; table[k][0]; k++)
    if (strcmp(name, table[k][0]) == 0) return table[k][1];
  return NULL;
}

static char *given[8];
static int given_count = 0;

// One hint, at most once and at most eight.
static void hint(const char *text) {
  for (int k = 0; k < given_count; k++)
    if (strcmp(given[k], text) == 0) return;
  if (given_count == 8) return;
  given[given_count++] = xstrdup(text);
  if (color) fprintf(stderr, "\033[1m%s: \033[1;36mhint:\033[0m %s\n", self, text);
  else fprintf(stderr, "%s: hint: %s\n", self, text);
}

// Hints for the diagnostics of a build that failed.
static void hints(const char *diagnostics);

// Run argv with its diagnostics captured, pass them on to standard error, then hints if it failed.
static int run_reported(const char **argv) {
  char *diagnostics = NULL;
  int rc = run(argv, &diagnostics);
  if (diagnostics) {
    fputs(diagnostics, stderr);
    if (rc != 0) hints(diagnostics);
    free(diagnostics);
  }
  return rc;
}

static void hints(const char *diagnostics) {
  if (!diagnostics || !*diagnostics) return;
  char *text = plain_text(diagnostics);
  char name[256], msg[768];
  int no_main = 0, undefined = 0;
  for (char *line = strtok(text, "\n"); line; line = strtok(NULL, "\n")) {
    if (strstr(line, "file not found") && quoted_after(line, "error: ", name, sizeof name)) {
      if (strcmp(name, "Python.h") == 0) {
        struct stat st;
        if (stat("/pkg/python3/include/python3.13/Python.h", &st) == 0)
          hint("Python's C headers are in /pkg/python3/include/python3.13: add -I/pkg/python3/include/python3.13, or let pip build the extension (pip install .).");
        else
          hint("this OS's Python has no C headers, so C extensions cannot be built here.");
      } else {
        snprintf(msg, sizeof msg, "there is no header %s in this OS's C library or in any -I folder. Check its name; for a header of your own, add -I<folder>.", name);
        hint(msg);
      }
    } else if ((strstr(line, "undeclared function") || strstr(line, "implicit declaration of function") ||
                strstr(line, "undeclared library function") || strstr(line, "undeclared identifier") ||
                strstr(line, "unknown type name")) &&
               (quoted_after(line, "function ", name, sizeof name) || quoted_after(line, "identifier ", name, sizeof name) ||
                quoted_after(line, "type name ", name, sizeof name))) {
      const char *header = header_of(name);
      if (header) {
        snprintf(msg, sizeof msg, "add #include <%s> at the top of the file: it declares %s.", header, name);
        hint(msg);
      } else if (strstr(line, "function")) {
        snprintf(msg, sizeof msg, "%s is used before anything declares it. Include the header that declares it, or declare it above its first use.", name);
        hint(msg);
      }
    } else if (strstr(line, "undefined symbol: ")) {
      const char *sym = strstr(line, "undefined symbol: ") + 18;
      if (strcmp(sym, "main") == 0 || strcmp(sym, "__main_argc_argv") == 0 || strcmp(sym, "__main_void") == 0) {
        if (!no_main++)
          hint("there is no main function. A program starts at int main(void) or int main(int argc, char **argv). "
               "To build a library instead, use cc -c (an object file) or cc -shared (a library to load).");
      } else if (undefined++ < 2) {
        snprintf(msg, sizeof msg, "nothing you linked defines %.200s. Add the .c file that defines it to the command (cc main.c other.c), or the library that has it (-l<name>).", sym);
        hint(msg);
      }
    } else if (strstr(line, "unable to find library -l")) {
      const char *lib = strstr(line, "unable to find library -l") + 25;
      snprintf(msg, sizeof msg, "this OS has no library %.200s. libm and libdl are part of its C library; for another library, build it here first and pass -L<folder>.", lib);
      hint(msg);
    } else if (strstr(line, "no such file or directory: ") && quoted_after(line, "no such file or directory: ", name, sizeof name)) {
      snprintf(msg, sizeof msg, "there is no %s in this folder. Check the name, or run ls to see what is here.", name);
      hint(msg);
    }
  }
  free(text);
}
static int starts(const char *s, const char *prefix) { return strncmp(s, prefix, strlen(prefix)) == 0; }

static const char *base(const char *path) {
  const char *slash = strrchr(path, '/');
  return slash ? slash + 1 : path;
}

// The package's lib tree: /pkg/<argv0>/lib when it has the sysroot, else /pkg/clang/lib.
static const char *lib_root(const char *name) {
  static char path[PATH_MAX];
  struct stat st;
  snprintf(path, sizeof path, "/pkg/%s/lib/sysroot", name);
  if (strchr(name, '/') == NULL && stat(path, &st) == 0) {
    snprintf(path, sizeof path, "/pkg/%s/lib", name);
    return xstrdup(path);
  }
  return "/pkg/clang/lib";
}

// One job line of `clang -###`: ` "exe" "arg" ...`, each argument quoted with \ escapes.
static Args parse_job(const char *line) {
  Args job = args_new();
  const char *p = line;
  while (*p) {
    while (*p == ' ') p++;
    if (*p != '"') break;
    p++;
    char *tok = xmalloc(strlen(p) + 1), *t = tok;
    while (*p && *p != '"') {
      if (*p == '\\' && p[1]) p++;
      *t++ = *p++;
    }
    *t = '\0';
    if (*p == '"') p++;
    push(&job, tok);
  }
  return job;
}

// Clang's banner, which -### prints before its jobs.
static int banner(const char *line) {
  return starts(line, "clang version ") || starts(line, "Target: ") || starts(line, "Thread model: ") ||
         starts(line, "InstalledDir:") || starts(line, "Build config: ") || starts(line, "Configuration file: ") ||
         starts(line, " (in-process)");
}

static int has(int argc, char **argv, const char *flag) {
  for (int i = 1; i < argc; i++)
    if (eq(argv[i], flag)) return 1;
  return 0;
}

// GNU ld options that wasm-ld does not have, which meson and setuptools add to every link.
static int gnu_ld_only(const char *a) {
  static const char *opts[] = {"-Wl,--as-needed", "-Wl,--no-as-needed", "-Wl,--allow-shlib-undefined",
                               "-Wl,--no-undefined", "-Wl,--start-group", "-Wl,--end-group", "-Wl,-z,relro",
                               "-Wl,-z,now", "-Wl,-z,noexecstack", "-Wl,-O1", NULL};
  for (int k = 0; opts[k]; k++)
    if (eq(a, opts[k])) return 1;
  return starts(a, "-Wl,--version-script=") || starts(a, "-Wl,-soname,") || starts(a, "-Wl,-rpath,");
}

// Libraries a side module takes from the program that loads it rather than linking a copy.
static int loader_library(const char *a) {
  static const char *libs[] = {"-lc", "-lm", "-ldl", "-lpthread", "-lrt", "-lutil", "-lz", "-lc++", "-lc++abi",
                               "-lstdc++", "-lunwind", "-lsetjmp", "-lchronolog-posix", NULL};
  for (int k = 0; libs[k]; k++)
    if (eq(a, libs[k])) return 1;
  return starts(a, "-lwasi-emulated-");
}

static int compiler(int argc, char **argv, int cxx) {
  if (has(argc, argv, "-dumpmachine")) {
    puts("wasm32-unknown-wasip1");
    return 0;
  }
  const char *lib = lib_root(self);
  int verbose = has(argc, argv, "-v");
  // Only a link needs jobs run as separate processes.
  int link = !has(argc, argv, "-###");
  static const char *no_link[] = {"-c", "-S", "-E", "-fsyntax-only", "-M", "-MM", "--version", "-dumpmachine",
                                  "-dumpversion", "--help", "-help", "-print-search-dirs", "-print-libgcc-file-name",
                                  "-print-resource-dir", "-print-target-triple", "-print-effective-triple", NULL};
  int inputs = 0;
  for (int i = 1; i < argc && link; i++) {
    for (int k = 0; no_link[k]; k++)
      if (eq(argv[i], no_link[k])) link = 0;
    if (starts(argv[i], "-print-file-name=") || starts(argv[i], "-print-prog-name=")) link = 0;
    if (argv[i][0] != '-' || eq(argv[i], "-")) inputs++;
  }
  if (inputs == 0 && !has(argc, argv, "-x")) link = 0;
  // cc compiles C++ sources too, and only links without C++'s library
  int cxx_source = cxx;
  for (int i = 1; i < argc; i++) {
    if (starts(argv[i], "-xc++") || (i > 1 && eq(argv[i - 1], "-x") && starts(argv[i], "c++"))) cxx_source = 1;
    const char *dot = strrchr(argv[i], '.');
    if (argv[i][0] != '-' && dot != NULL && (eq(dot, ".cc") || eq(dot, ".cpp") || eq(dot, ".cxx") || eq(dot, ".C") || eq(dot, ".c++"))) cxx_source = 1;
  }
  int eh = cxx_source, shared = 0, relocatable = 0, nostdlib = 0, stack = 0, most = 0, program = 0;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    if (eq(a, "-fno-exceptions") || eq(a, "-fno-cxx-exceptions") || eq(a, "-fno-wasm-exceptions")) eh = 0;
    if (eq(a, "-fwasm-exceptions")) eh = 1;
    if (eq(a, "-shared")) shared = 1;
    if (eq(a, "-r") || eq(a, "-Wl,-r") || eq(a, "-Wl,--relocatable")) relocatable = 1;
    if (eq(a, "-nostdlib") || eq(a, "-nodefaultlibs") || eq(a, "-nolibc")) nostdlib = 1;
    if (strstr(a, "stack-size") != NULL) stack = 1;
    if (strstr(a, "--max-memory") != NULL) most = 1;
  }

  char cwd[PATH_MAX];
  if (getcwd(cwd, sizeof cwd) == NULL) strcpy(cwd, "/");
  int colour = want_color(argc, argv);
  color = colour > 0 || (colour < 0 && has(argc, argv, "-fcolor-diagnostics"));

  Args a = args_new();
  push(&a, cxx ? "clang++" : "clang");
  push(&a, "--target=wasm32-wasip1-threads");
  push(&a, "-pthread");
  push(&a, concat("--sysroot=", concat(lib, "/sysroot")));
  push(&a, concat("-resource-dir=", concat(lib, "/resource")));
  push(&a, "-isystem");
  push(&a, concat(lib, "/posix/include"));
  // The WASI driver cannot discover libc++'s version directory by
  // enumerating the mounted sysroot. Match wasi-sdk 34's multilib layout.
  if (cxx_source && !has(argc, argv, "-nostdinc") && !has(argc, argv, "-nostdinc++") &&
      !has(argc, argv, "-nostdlibinc")) {
    push(&a, "-isystem");
    push(&a, concat(lib, eh ? "/sysroot/include/wasm32-wasip1-threads/eh/c++/v1"
                           : "/sysroot/include/wasm32-wasip1-threads/noeh/c++/v1"));
  }
  push(&a, "-D_WASI_EMULATED_PROCESS_CLOCKS");
  // Ahead of the command's own options, so -mno-simd128 turns it off, as -mno-sse does elsewhere
  push(&a, "-msimd128");
  push(&a, "-mexception-handling");
  push(&a, "-mllvm");
  push(&a, "-wasm-enable-sjlj");
  push(&a, "-mllvm");
  push(&a, "-wasm-use-legacy-eh=false");
  if (cxx_source && eh) push(&a, "-fwasm-exceptions");
  push(&a, concat("-ffile-prefix-map=", concat(cwd, "=.")));
  push(&a, "-Qunused-arguments");
  if (colour > 0) push(&a, "-fcolor-diagnostics");
  if (shared) push(&a, "-fPIC");
  for (int i = 1; i < argc; i++) {
    if (gnu_ld_only(argv[i]) || (shared && link && loader_library(argv[i]))) continue;
    push(&a, argv[i]);
  }

  if (!link) return run_reported(a.v);
  if (colour > 0) push(&a, "-Wl,--color-diagnostics");

  if (shared) {
    if (!nostdlib) push(&a, "-nostdlib");
    push(&a, "-Wl,--no-entry");
    push(&a, "-Wl,--unresolved-symbols=import-dynamic");
    push(&a, "-Wl,--export=__wasm_call_ctors");
    // The settled ABI (dylink.0); without it wasm-ld warns on every link that it is experimental.
    push(&a, "-Wl,--experimental-pic");
  } else if (!relocatable && !nostdlib) {
    if (!stack) push(&a, STACK);
    push(&a, "-Wl,--import-memory");
    push(&a, "-Wl,--export-memory");
    if (!most) push(&a, "-Wl,--max-memory=4294967296");
    if (!has(argc, argv, "-mexec-model=reactor") && !has(argc, argv, "-nostartfiles") &&
        !has(argc, argv, "-Wl,--no-entry")) {
      push(&a, "-Wl,--undefined=__main_argc_argv");
      push(&a, "-lrequire-main");
    }
    push(&a, "-lchronolog-posix");
    push(&a, "-lsetjmp");
    if (eh) push(&a, "-lunwind");
    push(&a, "-lwasi-emulated-signal");
    push(&a, "-lwasi-emulated-process-clocks");
    // The system answers the dl calls, and not the C library's -ldl, which only says that there are none.
    push(&a, concat("-Wl,--allow-undefined-file=", concat(lib, "/program/host.txt")));
    program = 1;
  }
  push(&a, "-###");
  char *plan = NULL;
  int rc = run(a.v, &plan);
  if (rc != 0) {
    char *all = xstrdup(plan);
    for (char *line = strtok(plan, "\n"); line; line = strtok(NULL, "\n"))
      if (!banner(line) && !starts(line, " \"")) fprintf(stderr, "%s\n", line);
    hints(all);
    return rc;
  }
  // Split before running anything: job lines, then the rest (warnings, -v output).
  Args jobs[64];
  int count = 0;
  for (char *line = strtok(plan, "\n"); line; line = strtok(NULL, "\n")) {
    if (starts(line, " \"")) {
      if (count == 64) {
        fprintf(stderr, "%s: too many jobs\n", self);
        return 2;
      }
      Args job = parse_job(line);
      if (shared && job.n > 0 && !(job.n > 2 && starts(job.v[2], "-cc1"))) {
        int kept = 0;
        for (int k = 0; k < job.n; k++)
          if (!eq(job.v[k], "--shared-memory")) job.v[kept++] = job.v[k];
        job.v[job.n = kept] = NULL;
        const char *finishing[] = { concat(lib, "/sysroot/lib/wasm32-wasip1-threads/libchronolog-library.a"), LIBRARY_LINK };
        for (size_t k = 0; k < sizeof finishing / sizeof *finishing; k++) push(&job, finishing[k]);
      }
      if (program && job.n > 0 && !(job.n > 2 && starts(job.v[2], "-cc1"))) {
        int kept = 0;
        for (int k = 0; k < job.n; k++)
          if (!eq(job.v[k], "-ldl")) job.v[kept++] = job.v[k];
        job.v[job.n = kept] = NULL;
      }
      jobs[count++] = job;
      if (verbose) fprintf(stderr, "%s\n", line);
    } else if (verbose || !banner(line)) {
      fprintf(stderr, "%s\n", line);
    }
  }
  if (count == 0) {
    // A driver-only action after all (-print-*, --help): run it as it is.
    a.v[--a.n] = NULL;
    return run_reported(a.v);
  }
  // The temporary files the jobs pass between them, removed at the end as clang would.
  Args temps = args_new();
  for (int j = 0; j < count; j++) {
    Args job = jobs[j];
    if (job.n < 1) continue;
    // A clang job's executable is clang itself (a path, or empty when clang cannot find itself)
    // and its arguments start with the tool name the multi-call binary dispatches on, then -cc1.
    // Any other job is the named tool with its arguments.
    const char **argv_job = job.v;
    if (job.n >= 3 && (eq(job.v[1], "clang") || eq(job.v[1], "clang++")) && starts(job.v[2], "-cc1")) {
      argv_job = job.v + 1;
    } else if (job.v[0][0] == '\0') {
      argv_job = job.v + 1;
    } else {
      job.v[0] = base(job.v[0]);
      if (eq(job.v[0], "ld") || eq(job.v[0], "ld.lld")) job.v[0] = "wasm-ld";
    }
    for (int k = 1; k + 1 < job.n; k++)
      if (eq(job.v[k], "-o") && starts(job.v[k + 1], "/tmp/") && j + 1 < count) push(&temps, job.v[k + 1]);
    rc = run_reported(argv_job);
    if (rc == 0 && shared && eq(job.v[0], "wasm-ld")) {
      const char *output = "a.out";
      for (int k = 1; k + 1 < job.n; k++) if (eq(job.v[k], "-o")) output = job.v[k + 1];
      rc = library_finish(output);
      if (rc == LIBRARY_NEEDS_TLS) {
        const char *more[] = { LIBRARY_LINK_TLS };
        for (size_t k = 0; k < sizeof more / sizeof *more; k++) push(&job, more[k]);
        rc = run_reported(job.v);
        if (rc == 0) rc = library_finish(output);
      }
    }
    if (rc == 0 && program && eq(job.v[0], "wasm-ld")) {
      const char *output = "a.out";
      for (int k = 1; k + 1 < job.n; k++) if (eq(job.v[k], "-o")) output = job.v[k + 1];
      if (library_loads(output)) {
        const char *more[] = { "--export-all", "--export-table", "--growable-table", concat("@", concat(lib, "/program/c.txt")),
                               cxx && eh ? concat("@", concat(lib, "/program/c++.txt")) : NULL };
        for (size_t k = 0; k < sizeof more / sizeof *more; k++) if (more[k] != NULL) push(&job, more[k]);
        rc = run_reported(job.v);
      }
    }
    if (rc != 0) break;
  }
  for (int t = 0; t < temps.n; t++) unlink(temps.v[t]);
  return rc;
}

int main(int argc, char **argv) {
  const char *name = base(argc > 0 ? argv[0] : "cc");
  size_t len = strlen(name);
  if (len > 5 && eq(name + len - 5, ".wasm")) {
    char *trimmed = xstrdup(name);
    trimmed[len - 5] = '\0';
    name = trimmed;
  }
  self = name;
  if (eq(name, "ld") || eq(name, "wasm-ld")) {
    Args a = args_new();
    push(&a, "wasm-ld");
    for (int i = 1; i < argc; i++) push(&a, argv[i]);
    return run(a.v, NULL);
  }
  int cxx = eq(name, "c++") || eq(name, "g++") || eq(name, "clang++");
  for (int i = 1; i < argc; i++) {
    if (eq(argv[i], "--driver-mode=g++") || eq(argv[i], "--driver-mode=cpp")) cxx = 1;
    if (eq(argv[i], "--driver-mode=gcc")) cxx = 0;
  }
  return compiler(argc, argv, cxx);
}
