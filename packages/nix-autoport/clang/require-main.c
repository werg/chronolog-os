// wasi-sdk 34's startup shim calls a weak __main_argc_argv if no __main_void
// was linked. Force a link error instead of leaving a trap in the executable.
// A real argc/argv definition satisfies the reference before this archive.
// For main(void), the compiler supplies __main_void and this code is dead.
extern int command_main(int, char **) __asm__("main");
int __main_argc_argv(int argc, char **argv) {
  return command_main(argc, argv);
}
