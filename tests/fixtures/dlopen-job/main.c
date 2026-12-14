// A dynamic main for tests/dlopen-jobs.test.mjs and tests/clang.test.mjs: it asks for a library,
// loads it with dlopen and calls its ask() twice, and exits with the sum of what ask() returns.
// ask() waits for a line inside the library. A library that does not load is reported with
// dlerror's message and asked for again. Built by build.sh, or by cc in the OS.
#include <dlfcn.h>
#include <string.h>
#include <unistd.h>

static void say(const char *s) { (void)write(1, s, strlen(s)); }

// One line of input, without its newline; "." at the end of input.
static const char *line(void) {
  static char buf[128];
  size_t n = 0;
  for (;;) {
    char c;
    ssize_t r = read(0, &c, 1);
    if (r == 0) return ".";
    if (r != 1) continue;
    if (c == '\n' || c == '\r') break;
    if (n + 1 < sizeof buf) buf[n++] = c;
  }
  buf[n] = 0;
  return buf;
}

int main(void) {
  for (;;) {
    say("library? ");
    const char *path = line();
    if (strcmp(path, ".") == 0) return 2;
    void *lib = dlopen(path, RTLD_NOW);
    if (!lib) {
      const char *e = dlerror();
      say("dlopen failed: ");
      say(e ? e : "(no message)");
      say("\n");
      continue;
    }
    int (*ask)(const char *) = (int (*)(const char *))dlsym(lib, "ask");
    if (!ask) {
      const char *e = dlerror();
      say("dlsym failed: ");
      say(e ? e : "(no message)");
      say("\n");
      return 3;
    }
    int total = ask("main");
    total += ask("main");
    return total;
  }
}
