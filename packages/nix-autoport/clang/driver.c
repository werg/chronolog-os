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
//   --sysroot / -resource-dir   the package's lib tree (/pkg/<argv0>/lib/{sysroot,resource})
//   -isystem posix/include      libchronolog-posix's headers ahead of wasi-libc's (processes,
//                               pipes, signals, terminals), and on links -lchronolog-posix
//   -mexception-handling -mllvm -wasm-enable-sjlj, -lsetjmp
//                               setjmp/longjmp; code that never calls setjmp gets no Wasm
//                               exception instructions, so it runs on an OS without wasm-eh-v1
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
// Checked against Chronolog's parseSideModule (C with setjmp, C++ with exceptions, -O0 and -O2).
// GNU ld options that wasm-ld lacks (-Wl,--as-needed, -Wl,-soname,..., which meson and setuptools
// add) and -pthread are dropped.
//
// ld runs wasm-ld (the llvm multi-call binary's `ld` is the ELF linker).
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

#define LLVM "/pkg/llvm"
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
                               "-Wl,-z,now", "-Wl,-z,noexecstack", "-Wl,-O1", "-pthread", NULL};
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
  int eh = cxx, shared = 0, relocatable = 0, nostdlib = 0, stack = 0;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    if (eq(a, "-fno-exceptions") || eq(a, "-fno-cxx-exceptions") || eq(a, "-fno-wasm-exceptions")) eh = 0;
    if (eq(a, "-fwasm-exceptions")) eh = 1;
    if (eq(a, "-shared")) shared = 1;
    if (eq(a, "-r") || eq(a, "-Wl,-r") || eq(a, "-Wl,--relocatable")) relocatable = 1;
    if (eq(a, "-nostdlib") || eq(a, "-nodefaultlibs") || eq(a, "-nolibc")) nostdlib = 1;
    if (strstr(a, "stack-size") != NULL) stack = 1;
  }

  char cwd[PATH_MAX];
  if (getcwd(cwd, sizeof cwd) == NULL) strcpy(cwd, "/");

  Args a = args_new();
  push(&a, cxx ? "clang++" : "clang");
  push(&a, concat("--sysroot=", concat(lib, "/sysroot")));
  push(&a, concat("-resource-dir=", concat(lib, "/resource")));
  push(&a, "-isystem");
  push(&a, concat(lib, "/posix/include"));
  push(&a, "-D_WASI_EMULATED_PROCESS_CLOCKS");
  push(&a, "-D_WASI_EMULATED_MMAN");
  push(&a, "-mexception-handling");
  push(&a, "-mllvm");
  push(&a, "-wasm-enable-sjlj");
  push(&a, "-mllvm");
  push(&a, "-wasm-use-legacy-eh=false");
  if (cxx && eh) push(&a, "-fwasm-exceptions");
  push(&a, concat("-ffile-prefix-map=", concat(cwd, "=.")));
  push(&a, "-Qunused-arguments");
  if (shared) push(&a, "-fPIC");
  for (int i = 1; i < argc; i++) {
    if (gnu_ld_only(argv[i]) || (shared && link && loader_library(argv[i]))) continue;
    push(&a, argv[i]);
  }

  if (!link) return run(a.v, NULL);

  if (shared) {
    if (!nostdlib) push(&a, "-nostdlib");
    push(&a, "-Wl,--no-entry");
    push(&a, "-Wl,--unresolved-symbols=import-dynamic");
    push(&a, "-Wl,--export=__wasm_call_ctors");
    // The settled ABI (dylink.0); without it wasm-ld warns on every link that it is experimental.
    push(&a, "-Wl,--experimental-pic");
  } else if (!relocatable && !nostdlib) {
    if (!stack) push(&a, STACK);
    push(&a, "-lchronolog-posix");
    push(&a, "-lsetjmp");
    if (eh) push(&a, "-lunwind");
    push(&a, "-lwasi-emulated-signal");
    push(&a, "-lwasi-emulated-process-clocks");
    push(&a, "-lwasi-emulated-mman");
  }
  push(&a, "-###");
  char *plan = NULL;
  int rc = run(a.v, &plan);
  if (rc != 0) {
    for (char *line = strtok(plan, "\n"); line; line = strtok(NULL, "\n"))
      if (!banner(line) && !starts(line, " \"")) fprintf(stderr, "%s\n", line);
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
      jobs[count++] = parse_job(line);
      if (verbose) fprintf(stderr, "%s\n", line);
    } else if (verbose || !banner(line)) {
      fprintf(stderr, "%s\n", line);
    }
  }
  if (count == 0) {
    // A driver-only action after all (-print-*, --help): run it as it is.
    a.v[--a.n] = NULL;
    return run(a.v, NULL);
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
    rc = run(argv_job, NULL);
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
