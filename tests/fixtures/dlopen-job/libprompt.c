// A side module for tests/dlopen-jobs.test.mjs and tests/clang.test.mjs: ask() waits for a name
// inside the library, counts its calls in the library's own data and returns the name's length.
// read, write and strlen come from the main program. Built by build.sh, or by `cc -shared` in the OS.
#include <string.h>
#include <unistd.h>

static int calls;
static char name[64];

static void say(const char *s) { (void)write(1, s, strlen(s)); }

__attribute__((visibility("default"))) int ask(const char *who) {
  size_t n = 0;
  say("name? ");
  for (;;) {
    char c;
    ssize_t r = read(0, &c, 1);
    if (r == 0) break;
    if (r != 1) continue;
    if (c == '\n' || c == '\r') break;
    if (n + 1 < sizeof name) name[n++] = c;
  }
  name[n] = 0;
  calls++;
  say("hello ");
  say(name);
  say(" from ");
  say(who);
  say(calls == 1 ? " #1\n" : " #2\n");
  return (int)n;
}
