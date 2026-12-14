// A C++ terminal program that throws and catches across its waits for input, for
// tests/exception-jobs.test.mjs. Built by build.sh.
#include <stdexcept>
#include <string.h>
#include <unistd.h>

static void say(const char* s) { (void)write(1, s, strlen(s)); }

// One line of input, without its newline; "." at the end of input.
static const char* line() {
  static char buf[64];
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

struct Err { int code; };

// Its destructor waits for a line while the exception unwinds through it.
struct Guard {
  ~Guard() { say("cleanup? "); const char* s = line(); say("cleanup:"); say(s); say("\n"); }
};

static int deep(int x) {
  Guard g;
  if (x > 2) throw Err{x};
  return x;
}

int main() {
  say("start? ");
  line();
  try {
    deep(5);
    say("unreachable\n");
  } catch (const Err& e) {
    // Waits inside the handler, with the exception still caught.
    say("caught? ");
    const char* s = line();
    say(e.code == 5 ? "caught:5:" : "caught:bad:");
    say(s);
    say("\n");
    if (strcmp(s, "!") == 0) throw;  // escapes main: the process traps
  }
  try {
    throw std::runtime_error("from libc++");
  } catch (const std::exception& e) {
    say("what:");
    say(e.what());
    say("\n");
  }
  return 0;
}
