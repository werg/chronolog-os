/* The engine with a collection at every allocation: `run <file>` runs each program of the file (ended by a zero byte) in a process of its own, `run <file> 1` the only one here */
#define FORCE_GC_AT_MALLOC
static int want_gc;
#include ENGINE
#include <sys/wait.h>
#include <stdio.h>
static int run(const char *code, size_t len) {
    JSRuntime *rt = JS_NewRuntime(); JSContext *ctx = JS_NewContext(rt), *c1; int e;
    JS_SetMaxStackSize(rt, 1 << 20);
    want_gc = 1;
    JSValue v = JS_Eval(ctx, code, len, "p", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) { JSValue x = JS_GetException(ctx); const char *t = JS_ToCString(ctx, x); fprintf(stderr, "throws %s\n", t ? t : "?"); JS_FreeCString(ctx, t); JS_FreeValue(ctx, x); }
    JS_FreeValue(ctx, v);
    while ((e = JS_ExecutePendingJob(rt, &c1)) != 0) if (e < 0) { JSValue x = JS_GetException(c1); JS_FreeValue(c1, x); }
    JS_RunGC(rt); JS_FreeContext(ctx); JS_FreeRuntime(rt);
    return 0;
}
int main(int argc, char **argv) {
    static char buf[1 << 22]; FILE *f = fopen(argv[1], "rb"); size_t n = fread(buf, 1, sizeof buf - 1, f); int i = 0, bad = 0;
    if (argc > 2) return run(buf, n);
    for (char *p = buf; p < buf + n; i++) { size_t len = strlen(p);
        fflush(NULL); pid_t pid = fork(); int st;
        if (!pid) { char name[64]; snprintf(name, 64, "err.%s.%d", strrchr(argv[1], '/') ? strrchr(argv[1], '/') + 1 : argv[1], i); freopen(name, "w", stderr); alarm(60); run(p, len); unlink(name); _exit(0); }
        waitpid(pid, &st, 0); if (st) { bad++; printf("BAD %d %d %zu\n", i, st, len); fflush(stdout); }
        p += len + 1; }
    printf("%d programs, %d bad\n", i, bad); return 0;
}
