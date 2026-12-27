/*
 * `js.wasm` (`/pkg/js`): Chronolog-native QuickJS-NG (`wasm32-wasip1`) JavaScript runtime
 * with the log at hand (`chronolog.*`) and Node's everyday modules, which lib/
 * writes in JavaScript over the few calls here.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <stdint.h>
#include <dirent.h>
#include <sys/stat.h>
#include "quickjs.h"
#include "zlib.h"
#include "hashes.h"

/* The heap ends a little before the package's own limit (NODE_LIMITS in starter-packages.ts): what is
 * left is for the error that says so. */
enum { HEAP_LIMIT = 232 * 1024 * 1024, HEAP_RESERVE = 8 * 1024 * 1024 };

/* Direct Chronolog `chronolog_proc` Wasm host imports */
__attribute__((import_module("chronolog_proc"), import_name("sql_exec")))
extern int32_t chronolog_sql_exec(const uint8_t *t_ptr, uint32_t t_len, const uint8_t *r_ptr, uint32_t r_len);

__attribute__((import_module("chronolog_proc"), import_name("sha256")))
extern int32_t chronolog_sha256(const uint8_t *in_ptr, uint32_t in_len, uint8_t *out_hex64);

extern char **environ;

__attribute__((import_module("wasi_ext"), import_name("proc_getcwd")))
extern int32_t ext_getcwd(char *path, size_t cap, uint32_t *len);

__attribute__((import_module("wasi_ext"), import_name("proc_chdir")))
extern int32_t ext_chdir(int32_t dir, const char *path, size_t len);
__attribute__((import_module("wasi_ext"), import_name("proc_umask")))
extern int32_t ext_umask(int32_t mask, uint32_t *before);

/* cwd() -> path | -errno */
static JSValue js_cwd(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    char at[4096];
    uint32_t len = 0;
    int32_t rc = ext_getcwd(at, sizeof at, &len);
    return rc ? JS_NewInt32(ctx, -rc) : JS_NewStringLen(ctx, at, len);
}

/* chdir(path) -> errno */
static JSValue js_chdir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const char *path = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!path) return JS_EXCEPTION;
    int32_t rc = len ? ext_chdir(-100, path, len) : ENOENT;
    JS_FreeCString(ctx, path);
    return JS_NewInt32(ctx, rc);
}

/* umask(mask | -1) -> the one before; 022 in a run that keeps none */
static JSValue js_umask(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    int32_t mask = -1;
    uint32_t before = 022;
    if (JS_ToInt32(ctx, &mask, argv[0])) return JS_EXCEPTION;
    if (ext_umask(mask, &before)) before = 022;
    return JS_NewInt32(ctx, (int32_t)before);
}

static char *resolve_path(const char *p) {
    if (p && p[0] == '/') return strdup(p);
    char cwd[4097];
    uint32_t at = 0;
    if (ext_getcwd(cwd, sizeof cwd - 1, &at)) return NULL;
    cwd[at] = 0;
    if (!p) return strdup(cwd);
    size_t clen = strlen(cwd);
    size_t plen = strlen(p);
    char *out = malloc(clen + plen + 2);
    if (!out) return NULL;
    if (clen == 1 && cwd[0] == '/') {
        out[0] = '/';
        memcpy(out + 1, p, plen + 1);
    } else {
        memcpy(out, cwd, clen);
        out[clen] = '/';
        memcpy(out + clen + 1, p, plen + 1);
    }
    return out;
}

static char *read_entire_file(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    size_t cap = 4096, len = 0;
    char *buf = malloc(cap);
    if (!buf) { fclose(f); return NULL; }
    for (;;) {
        if (len + 4096 > cap) {
            cap *= 2;
            char *nb = realloc(buf, cap);
            if (!nb) { free(buf); fclose(f); return NULL; }
            buf = nb;
        }
        size_t n = fread(buf + len, 1, 4096, f);
        len += n;
        if (n < 4096) break;
    }
    fclose(f);
    buf[len] = '\0';
    if (out_len) *out_len = len;
    return buf;
}

static char *read_stdin_all(size_t *out_len) {
    size_t cap = 4096, len = 0;
    char *buf = malloc(cap);
    if (!buf) return NULL;
    for (;;) {
        if (len + 4096 > cap) {
            cap *= 2;
            char *nb = realloc(buf, cap);
            if (!nb) { free(buf); return NULL; }
            buf = nb;
        }
        size_t n = fread(buf + len, 1, 4096, stdin);
        len += n;
        if (n < 4096) break;
    }
    buf[len] = '\0';
    if (out_len) *out_len = len;
    return buf;
}

static JSValue js_read_file(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "readFile(path) requires path");
    const char *p = JS_ToCString(ctx, argv[0]);
    if (!p) return JS_EXCEPTION;
    char *abs = resolve_path(p);
    JS_FreeCString(ctx, p);
    size_t len = 0;
    char *data = read_entire_file(abs, &len);
    if (!data) {
        JSValue err = JS_ThrowReferenceError(ctx, "readFile(%s): cannot open file", abs);
        free(abs);
        return err;
    }
    free(abs);
    JSValue res = JS_NewStringLen(ctx, data, len);
    free(data);
    return res;
}

static JSValue js_write_file(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) return JS_ThrowTypeError(ctx, "writeFile(path, text) requires 2 args");
    const char *p = JS_ToCString(ctx, argv[0]);
    if (!p) return JS_EXCEPTION;
    size_t len = 0;
    const char *data = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!data) { JS_FreeCString(ctx, p); return JS_EXCEPTION; }
    char *abs = resolve_path(p);
    JS_FreeCString(ctx, p);
    FILE *f = fopen(abs, "wb");
    if (!f) {
        JSValue err = JS_ThrowReferenceError(ctx, "writeFile(%s): cannot open for write", abs);
        free(abs);
        JS_FreeCString(ctx, data);
        return err;
    }
    fwrite(data, 1, len, f);
    fclose(f);
    free(abs);
    JS_FreeCString(ctx, data);
    return JS_UNDEFINED;
}

static JSValue js_readdir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *p = argc >= 1 ? JS_ToCString(ctx, argv[0]) : ".";
    if (!p) return JS_EXCEPTION;
    char *abs = resolve_path(p);
    if (argc >= 1) JS_FreeCString(ctx, p);
    DIR *d = opendir(abs);
    if (!d) {
        JSValue err = JS_ThrowReferenceError(ctx, "readdir(%s): cannot open dir", abs);
        free(abs);
        return err;
    }
    JSValue arr = JS_NewArray(ctx);
    uint32_t idx = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        JS_SetPropertyUint32(ctx, arr, idx++, JS_NewString(ctx, ent->d_name));
    }
    closedir(d);
    free(abs);
    return arr;
}

static JSValue js_exists(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_FALSE;
    const char *p = JS_ToCString(ctx, argv[0]);
    if (!p) return JS_EXCEPTION;
    char *abs = resolve_path(p);
    JS_FreeCString(ctx, p);
    struct stat st;
    int ok = stat(abs, &st) == 0;
    free(abs);
    return JS_NewBool(ctx, ok);
}

static JSValue js_sha256(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "sha256(text) requires input");
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!s) return JS_EXCEPTION;
    char out[65];
    int32_t n = chronolog_sha256((const uint8_t *)s, (uint32_t)len, (uint8_t *)out);
    JS_FreeCString(ctx, s);
    if (n < 0) return JS_ThrowInternalError(ctx, "sha256 failed");
    out[64] = '\0';
    return JS_NewStringLen(ctx, out, 64);
}

/* A query of the log through its device, the one way open to a command and to a job. Takes `request`;
 * the answer is the value as JSON. */
static JSValue ask_log(JSContext *ctx, const char *call, const char *topic, JSValue request) {
    JSValue message = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, message, "call", JS_NewString(ctx, call));
    JS_SetPropertyStr(ctx, message, "topic", JS_NewString(ctx, topic));
    JS_SetPropertyStr(ctx, message, "request", request);
    JSValue json = JS_JSONStringify(ctx, message, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, message);
    size_t length = 0;
    const char *text = JS_ToCStringLen(ctx, &length, json);
    JS_FreeValue(ctx, json);
    if (!text) return JS_EXCEPTION;
    int fd = open("/dev/chronolog", O_RDWR);
    size_t sent = 0;
    while (fd >= 0 && sent < length) {
        ssize_t n = write(fd, text + sent, length - sent);
        if (n <= 0) break;
        sent += (size_t)n;
    }
    JS_FreeCString(ctx, text);
    char *answer = NULL;
    size_t got = 0, room = 0;
    ssize_t n = -1;
    while (fd >= 0 && sent == length) {
        if (room - got < 4096) {
            char *more = realloc(answer, room = 2 * room + 16384);
            if (!more) break;
            answer = more;
        }
        if ((n = read(fd, answer + got, room - got - 1)) <= 0) break;
        got += (size_t)n;
        n = -1;
    }
    if (fd >= 0) close(fd);
    if (n != 0) {
        free(answer);
        return JS_ThrowInternalError(ctx, "chronolog:unavailable");
    }
    answer[got] = 0;
    JSValue parsed = JS_ParseJSON(ctx, answer, got, "<chronolog>");
    free(answer);
    if (JS_IsException(parsed)) return parsed;
    JSValue error = JS_GetPropertyStr(ctx, parsed, "error"), value = JS_GetPropertyStr(ctx, parsed, "value"), out;
    JS_FreeValue(ctx, parsed);
    if (JS_IsUndefined(error)) out = JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
    else {
        const char *code = JS_ToCString(ctx, error);
        out = JS_ThrowInternalError(ctx, "%s", code ? code : "chronolog:unavailable");
        JS_FreeCString(ctx, code);
    }
    JS_FreeValue(ctx, error);
    JS_FreeValue(ctx, value);
    return out;
}

static JSValue js_chronolog_sql(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "sql(query, paramsJson?, topic?) requires query");
    const char *sql = JS_ToCString(ctx, argv[0]);
    if (!sql) return JS_EXCEPTION;
    const char *params = (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) ? JS_ToCString(ctx, argv[1]) : "[]";
    const char *topic = (argc >= 3 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) ? JS_ToCString(ctx, argv[2]) : "db";
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "sql", JS_NewString(ctx, sql));
    JSValue parsed_params = JS_ParseJSON(ctx, params, strlen(params), "<params>");
    if (JS_IsException(parsed_params)) parsed_params = JS_NewArray(ctx);
    JS_SetPropertyStr(ctx, obj, "params", parsed_params);
    JSValue res = ask_log(ctx, "sql_query", topic, obj);
    JS_FreeCString(ctx, sql);
    if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) JS_FreeCString(ctx, params);
    if (argc >= 3 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) JS_FreeCString(ctx, topic);
    return res;
}

static JSValue js_chronolog_exec(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "exec(sql, paramsJson?, topic?) requires sql");
    const char *sql = JS_ToCString(ctx, argv[0]);
    if (!sql) return JS_EXCEPTION;
    const char *params = (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) ? JS_ToCString(ctx, argv[1]) : "[]";
    const char *topic = (argc >= 3 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) ? JS_ToCString(ctx, argv[2]) : "db";
    JSValue stmt = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, stmt, "sql", JS_NewString(ctx, sql));
    JSValue parsed_params = JS_ParseJSON(ctx, params, strlen(params), "<params>");
    if (JS_IsException(parsed_params)) parsed_params = JS_NewArray(ctx);
    JS_SetPropertyStr(ctx, stmt, "params", parsed_params);
    JSValue stmts = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, stmts, 0, stmt);
    JSValue body = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, body, "statements", stmts);
    JSValue json_val = JS_JSONStringify(ctx, body, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, body);
    size_t req_len = 0;
    const char *req_str = JS_ToCStringLen(ctx, &req_len, json_val);
    int32_t rc = chronolog_sql_exec((const uint8_t *)topic, (uint32_t)strlen(topic), (const uint8_t *)req_str, (uint32_t)req_len);
    JS_FreeCString(ctx, req_str);
    JS_FreeValue(ctx, json_val);
    JS_FreeCString(ctx, sql);
    if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) JS_FreeCString(ctx, params);
    if (argc >= 3 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) JS_FreeCString(ctx, topic);
    if (rc < 0) return JS_ThrowInternalError(ctx, "sql_exec failed (%d): declare writes: ['db']", rc);
    return JS_TRUE;
}

static JSValue js_chronolog_query(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "query(topic, queryJson?) requires topic");
    const char *topic = JS_ToCString(ctx, argv[0]);
    if (!topic) return JS_EXCEPTION;
    const char *q = (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) ? JS_ToCString(ctx, argv[1]) : "null";
    JSValue request = JS_ParseJSON(ctx, q, strlen(q), "<query>");
    JSValue res = JS_IsException(request) ? request : ask_log(ctx, "log_query", topic, request);
    JS_FreeCString(ctx, topic);
    if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) JS_FreeCString(ctx, q);
    return res;
}

static JSValue js_process_exit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t code = 0;
    if (argc >= 1) JS_ToInt32(ctx, &code, argv[0]);
    exit(code & 255);
    return JS_UNDEFINED;
}


/* The calls the modules in lib/ build Node's modules on. A failure is the negated WASI errno. */
#define EXT(name) __attribute__((import_module("wasi_ext"), import_name(#name)))
extern int32_t ext_spawn(const char *path, size_t path_len, const char *argv, size_t argv_len,
                         const void *actions, size_t count, int32_t *pid) EXT(posix_spawn);
extern int32_t ext_waitpid(int32_t pid, int32_t *status, int32_t options) EXT(waitpid);

static void *array_buffer_memory(JSRuntime *rt, void *opaque, void *ptr, size_t size) {
    (void)opaque;
    if (size) return js_realloc_rt(rt, ptr, size);
    js_free_rt(rt, ptr);
    return NULL;
}

/* The bytes of a typed array or ArrayBuffer, without copying. */
static uint8_t *bytes_of(JSContext *ctx, JSValueConst val, size_t *len) {
    size_t offset = 0, view = 0, total = 0;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, val, &offset, &view, NULL);
    if (JS_IsException(buffer)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_GetArrayBuffer(ctx, len, val);
    }
    uint8_t *data = JS_GetArrayBuffer(ctx, &total, buffer);
    JS_FreeValue(ctx, buffer);
    *len = view;
    return data ? data + offset : NULL;
}

#include "wasm.h"
#include "jit_runtime.h"

/* How much of the stack in memory JavaScript may use: a program that nests its calls deeper gets a
 * RangeError before Chronolog's call-depth / frame-memory ceiling (tests/node-depth.test.ts and
 * tests/node-prompt.test.ts). Both one-shot (`js.wasm`, dynamic main) and job (`js-job.wasm`) run
 * under Chronolog's pausing lowering, so both use the 2048 KB JS stack cap. */
#define STACK_LIMIT (2560 * 1024)

/* Signals, one bit for each number: those that came, and those the program takes itself (`watch`). */
static volatile uint32_t signals_come;
static uint32_t signals_taken;
enum { INTERRUPT = 1 << 2 };
#ifdef JOB
/* Chronolog calls this for each signal, where the program waits or its time slice ends. */
__attribute__((export_name("raise"))) int raise_signal(int number) {
    /* CHLD, CONT, the stops, URG and WINCH end no program */
    const uint32_t harmless = 1u << 17 | 1u << 18 | 1u << 19 | 1u << 20 | 1u << 21 | 1u << 22 | 1u << 23 | 1u << 28;
    uint32_t bit = 1u << (number & 31);
    if ((signals_taken | harmless) & bit) signals_come |= bit;
    else _exit(128 + number);
    return 0;
}
#endif

/* signals() -> those that came since it was last asked. watch(those the program takes, whether it is a prompt) */
static JSValue js_signals(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    uint32_t came = signals_come;
    signals_come = 0;
    return JS_NewUint32(ctx, came);
}
/* At a prompt Ctrl-C ends the JavaScript that runs. */
static int stops_script(JSContext *ctx, void *opaque) {
    (void)ctx; (void)opaque;
    if (!(signals_come & INTERRUPT)) return 0;
    signals_come &= ~(uint32_t)INTERRUPT;
    return 1;
}
static JSValue js_watch(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    JS_ToUint32(ctx, &signals_taken, argv[0]);
    if (JS_ToBool(ctx, argv[1])) { JS_SetInterruptHandler(JS_GetRuntime(ctx), stops_script, NULL); chronolog_jit_general = 1; }
    return JS_UNDEFINED;
}

static double clock_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6;
}

/* monotonic() -> milliseconds */
static JSValue js_monotonic(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewFloat64(ctx, clock_ms());
}

/* random(view): fill it from the system */
static JSValue js_random(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    size_t len = 0;
    uint8_t *data = bytes_of(ctx, argv[0], &len);
    if (!data && len) return JS_EXCEPTION;
    for (size_t at = 0; at < len; at += 256) {
        if (getentropy(data + at, len - at < 256 ? len - at : 256)) return JS_ThrowInternalError(ctx, "%s", strerror(errno));
    }
    return JS_UNDEFINED;
}

/* ready(ms): whether input is there within that time, or -errno. A job's wait goes on after each stop
 * (EAGAIN), so the time that is left is counted here. */
static JSValue js_ready(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    double ms = 0;
    JS_ToFloat64(ctx, &ms, argv[0]);
    for (double end = clock_ms() + ms;; ms = end - clock_ms()) {
        struct pollfd in = { .fd = STDIN_FILENO, .events = POLLIN };
        int n = poll(&in, 1, ms <= 0 ? 0 : ms > 2147483646 ? 2147483647 : (int)ms + (ms > (int)ms));
        if (signals_come) return JS_NewInt32(ctx, -EINTR);
        if (n >= 0 || errno != EAGAIN) return JS_NewInt32(ctx, n < 0 ? -errno : n);
        if (end <= clock_ms()) return JS_NewInt32(ctx, 0);
    }
}

/* A run that a person started in a terminal without giving it any input: what it wants of its input, only a
 * job can hear from them (src/os-topic.ts, NEEDS_TERMINAL). Not for its children, so not in the environment. */
static int terminal_waits;
static void asks_input(int32_t fd) {
    if (fd == 0 && terminal_waits) _exit(65536);
}

static JSValue js_isatty(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    int32_t fd = 0;
    JS_ToInt32(ctx, &fd, argv[0]);
    asks_input(fd);
    return JS_NewBool(ctx, isatty(fd));
}

/* The terminal's mode and size (chronolog-tty/v1, with Linux's flags). */
struct terminal { uint32_t iflag, oflag, cflag, lflag; uint8_t cc[32]; uint16_t cols, rows; };
__attribute__((import_module("wasi_ext"), import_name("tty_get"))) extern int32_t ext_tty_get(int32_t fd, struct terminal *out);
__attribute__((import_module("wasi_ext"), import_name("tty_set"))) extern int32_t ext_tty_set(int32_t fd, int32_t when, const struct terminal *mode);

/* tty(raw) -> [columns, rows] of the terminal, or undefined without one. With an argument its input comes
 * key by key (true) or line by line (false) from here on. */
static JSValue js_tty(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    static uint32_t lines_iflag, lines_lflag;
    static bool raw;
    struct terminal t;
    if (ext_tty_get(STDIN_FILENO, &t) && ext_tty_get(STDOUT_FILENO, &t)) return JS_UNDEFINED;
    if (argc > 0 && !JS_IsUndefined(argv[0]) && raw != JS_ToBool(ctx, argv[0])) {
        raw = !raw;
        if (raw) {
            lines_iflag = t.iflag;
            lines_lflag = t.lflag;
            t.iflag &= ~(uint32_t)(0x2 | 0x10 | 0x20 | 0x100 | 0x400);   /* BRKINT INPCK ISTRIP ICRNL IXON */
            t.lflag &= ~(uint32_t)(0x1 | 0x2 | 0x8 | 0x8000);            /* ISIG ICANON ECHO IEXTEN */
        } else {
            t.iflag = lines_iflag;
            t.lflag = lines_lflag;
        }
        ext_tty_set(STDIN_FILENO, 0, &t);
    }
    JSValue size = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, size, 0, JS_NewInt32(ctx, t.cols));
    JS_SetPropertyUint32(ctx, size, 1, JS_NewInt32(ctx, t.rows));
    return size;
}

/* read(fd | path) -> ArrayBuffer | -errno */
static JSValue js_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int fd = -1, own = 0;
    int32_t limit = 0;
    if (JS_IsNumber(argv[0])) JS_ToInt32(ctx, &fd, argv[0]);
    else {
        const char *p = JS_ToCString(ctx, argv[0]);
        if (!p) return JS_EXCEPTION;
        fd = open(p, O_RDONLY);
        JS_FreeCString(ctx, p);
        if (fd < 0) return JS_NewInt32(ctx, -errno);
        own = 1;
    }
    asks_input(fd);
    if (argc > 1) JS_ToInt32(ctx, &limit, argv[1]);
    size_t cap = limit > 0 ? (size_t)limit : 65536, len = 0;
    uint8_t *data = js_malloc(ctx, cap);
    int failed = 0;
    while (data) {
        if (len == cap) {
            if (limit > 0) break;
            uint8_t *more = js_realloc(ctx, data, cap * 2);
            if (!more) { js_free(ctx, data); data = NULL; break; }
            data = more;
            cap *= 2;
        }
        ssize_t n = read(fd, data + len, cap - len);
        if (n < 0 && limit > 0 && signals_come) { failed = EINTR; break; }
        if (n < 0) { if (errno == EINTR || errno == EAGAIN) continue; failed = errno; break; }
        if (n == 0) break;
        len += (size_t)n;
        if (limit > 0) break;   /* one chunk, as it arrives */
    }
    if (own) close(fd);
    if (!data) return JS_EXCEPTION;
    if (failed) { js_free(ctx, data); return JS_NewInt32(ctx, -failed); }
    return JS_NewArrayBuffer(ctx, data, len, 0, array_buffer_memory, NULL, false);
}

/* at(path, offset, length | bytes) -> what is there, or the bytes written | -errno */
static JSValue js_at(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    int64_t offset = 0, want = 0;
    JS_ToInt64(ctx, &offset, argv[1]);
    int writing = !JS_IsNumber(argv[2]);
    size_t len = 0;
    uint8_t *data = NULL;
    if (writing) data = bytes_of(ctx, argv[2], &len);
    else { JS_ToInt64(ctx, &want, argv[2]); len = want > 0 ? (size_t)want : 0; }
    const char *p = JS_ToCString(ctx, argv[0]);
    if (!p) return JS_EXCEPTION;
    int fd = open(p, writing ? O_WRONLY : O_RDONLY), failed = 0;
    JS_FreeCString(ctx, p);
    if (fd < 0) return JS_NewInt32(ctx, -errno);
    struct stat st;
    if (!writing && !fstat(fd, &st)) {
        size_t there = st.st_size > offset ? (size_t)(st.st_size - offset) : 0;
        if (len > there) len = there;
    }
    if (!writing && !(data = js_malloc(ctx, len ? len : 1))) { close(fd); return JS_EXCEPTION; }
    size_t done = 0;
    while (done < len) {
        ssize_t n = writing ? pwrite(fd, data + done, len - done, offset + (off_t)done) : pread(fd, data + done, len - done, offset + (off_t)done);
        if (n < 0) { if (errno == EINTR || errno == EAGAIN) continue; failed = errno; break; }
        if (n == 0) break;
        done += (size_t)n;
    }
    if (close(fd) && writing && !failed) failed = errno;
    if (writing) return JS_NewInt64(ctx, failed ? -failed : (int64_t)done);
    if (failed) { js_free(ctx, data); return JS_NewInt32(ctx, -failed); }
    return JS_NewArrayBuffer(ctx, data, done, 0, array_buffer_memory, NULL, false);
}

/* digest(name, bytes, key), derive(name, password, salt, rounds, length), scrypt(password, salt, n, r, p, length) */
static int hash_kind(JSContext *ctx, JSValueConst v) {
    const char *name = JS_ToCString(ctx, v);
    int kind = -1;
    for (int i = 0; name && i < H_COUNT; i++) if (!strcmp(name, HASHES[i].name)) kind = i;
    JS_FreeCString(ctx, name);
    return kind;
}
static JSValue js_digest(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int kind = hash_kind(ctx, argv[0]);
    if (kind < 0) return JS_NULL;
    size_t len = 0, key_len = 0;
    const uint8_t *data = bytes_of(ctx, argv[1], &len);
    uint8_t out[64];
    if (argc > 2 && !JS_IsUndefined(argv[2])) {
        const uint8_t *key = bytes_of(ctx, argv[2], &key_len);
        Hmac m;
        hmac_start(&m, kind, key, key ? key_len : 0);
        if (data) hash_add(&m.inner, data, len);
        hmac_end(&m, out);
    } else {
        Hash h;
        hash_start(&h, kind);
        if (data) hash_add(&h, data, len);
        hash_end(&h, out);
    }
    return JS_NewArrayBufferCopy(ctx, out, HASHES[kind].size);
}
static JSValue js_derive(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    int kind = hash_kind(ctx, argv[0]);
    size_t password_len = 0, salt_len = 0;
    const uint8_t *password = bytes_of(ctx, argv[1], &password_len), *salt = bytes_of(ctx, argv[2], &salt_len);
    uint32_t rounds = 1, len = 0;
    JS_ToUint32(ctx, &rounds, argv[3]);
    JS_ToUint32(ctx, &len, argv[4]);
    uint8_t *out = kind < 0 ? NULL : malloc(len ? len : 1);
    if (!out) return JS_NULL;
    pbkdf2(kind, password, password ? password_len : 0, salt, salt ? salt_len : 0, rounds, out, len);
    JSValue result = JS_NewArrayBufferCopy(ctx, out, len);
    free(out);
    return result;
}
static JSValue js_scrypt(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    size_t password_len = 0, salt_len = 0;
    const uint8_t *password = bytes_of(ctx, argv[0], &password_len), *salt = bytes_of(ctx, argv[1], &salt_len);
    uint32_t o[4] = {0};
    for (int i = 0; i < 4; i++) JS_ToUint32(ctx, &o[i], argv[i + 2]);
    uint8_t *out = malloc(o[3] ? o[3] : 1);
    if (!out || !scrypt(password, password ? password_len : 0, salt, salt ? salt_len : 0, o[0], o[1], o[2], out, o[3])) { free(out); return JS_ThrowOutOfMemory(ctx); }
    JSValue result = JS_NewArrayBufferCopy(ctx, out, o[3]);
    free(out);
    return result;
}

/* write(fd | path, bytes | string, open flags) -> 0 | -errno */
static JSValue js_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    size_t len = 0;
    const char *text = NULL;
    const uint8_t *data;
    if (JS_IsString(argv[1])) data = (const uint8_t *)(text = JS_ToCStringLen(ctx, &len, argv[1]));
    else data = bytes_of(ctx, argv[1], &len);
    if (!data) return JS_EXCEPTION;
    int fd = -1, own = 0, failed = 0;
    if (JS_IsNumber(argv[0])) {
        JS_ToInt32(ctx, &fd, argv[0]);
        if (fd == 1) fflush(stdout);
        if (fd == 2) fflush(stderr);
    } else {
        int32_t how = 0;
        if (argc > 2) JS_ToInt32(ctx, &how, argv[2]);
        const char *p = JS_ToCString(ctx, argv[0]);
        if (p) {
            fd = open(p, O_WRONLY | O_CREAT | (how & 1 ? O_APPEND : O_TRUNC) | (how & 2 ? O_EXCL : 0), 0666);
            failed = fd < 0 ? errno : 0;
            JS_FreeCString(ctx, p);
            own = 1;
        }
    }
    for (size_t done = 0; !failed && done < len;) {
        ssize_t n = write(fd, data + done, len - done);
        if (n < 0) { if (errno == EINTR || errno == EAGAIN) continue; failed = errno; break; }
        done += (size_t)n;
    }
    if (own && fd >= 0) close(fd);
    if (text) JS_FreeCString(ctx, text);
    return JS_NewInt32(ctx, -failed);
}

/* stat(path, follow) -> [mode, size, mtimeMs, atimeMs, ctimeMs, ino, nlink] | -errno */
static JSValue js_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *p = JS_ToCString(ctx, argv[0]);
    if (!p) return JS_EXCEPTION;
    struct stat st;
    int rc = argc > 1 && JS_ToBool(ctx, argv[1]) ? stat(p, &st) : lstat(p, &st);
    int failed = errno;
    JS_FreeCString(ctx, p);
    if (rc) return JS_NewInt32(ctx, -failed);
    double values[] = { (double)st.st_mode, (double)st.st_size,
        st.st_mtim.tv_sec * 1e3 + st.st_mtim.tv_nsec / 1e6, st.st_atim.tv_sec * 1e3 + st.st_atim.tv_nsec / 1e6,
        st.st_ctim.tv_sec * 1e3 + st.st_ctim.tv_nsec / 1e6, (double)st.st_ino, (double)st.st_nlink };
    JSValue out = JS_NewArray(ctx);
    for (uint32_t i = 0; i < 7; i++) JS_SetPropertyUint32(ctx, out, i, JS_NewFloat64(ctx, values[i]));
    return out;
}

/* op(kind, path, other) -> 0 | -errno, or the link's target for readlink */
static JSValue js_op(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t kind = 0;
    JS_ToInt32(ctx, &kind, argv[0]);
    const char *a = JS_ToCString(ctx, argv[1]);
    if (!a) return JS_EXCEPTION;
    const char *b = argc > 2 && !JS_IsUndefined(argv[2]) ? JS_ToCString(ctx, argv[2]) : NULL;
    int rc = -1;
    char target[4096];
    JSValue out = JS_UNDEFINED;
    errno = EINVAL;
    switch (kind) {
    case 0: rc = mkdir(a, 0777); break;
    case 1: rc = rmdir(a); break;
    case 2: rc = unlink(a); break;
    case 3: if (b) rc = rename(a, b); break;
    case 4: if (b) rc = symlink(a, b); break;
    case 7: if (b) rc = link(a, b); break;
    case 8: {
        double at = 0, mt = 0;
        if (!b || sscanf(b, "%lf %lf", &at, &mt) != 2) break;
        struct timespec times[2];
        for (int i = 0; i < 2; i++) { double s = i ? mt : at; times[i].tv_sec = (time_t)s; times[i].tv_nsec = (long)((s - (double)times[i].tv_sec) * 1e9); }
        rc = utimensat(AT_FDCWD, a, times, 0);
        break;
    }
    case 5: {
        ssize_t n = readlink(a, target, sizeof target);
        if (n >= 0) { rc = 0; out = JS_NewStringLen(ctx, target, (size_t)n); }
        break;
    }
    case 6: rc = truncate(a, b ? strtol(b, NULL, 10) : 0); break;
    }
    int failed = errno;
    JS_FreeCString(ctx, a);
    if (b) JS_FreeCString(ctx, b);
    if (rc) return JS_NewInt32(ctx, -failed);
    return JS_IsUndefined(out) ? JS_NewInt32(ctx, 0) : out;
}

struct action { int32_t op, a, b; };

/* spawn(path, argv block, env block, cwd, [stdin path, stdout path, stderr path]) -> [status] | -errno.
 * argv and env are NUL-terminated strings, one after another; a missing path leaves the stream as it is. */
static JSValue js_spawn(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t plen = 0, alen = 0, elen = 0, clen = 0;
    const char *path = JS_ToCStringLen(ctx, &plen, argv[0]);
    const char *args = JS_ToCStringLen(ctx, &alen, argv[1]);
    const char *env = JS_ToCStringLen(ctx, &elen, argv[2]);
    const char *cwd = JS_ToCStringLen(ctx, &clen, argv[3]);
    struct action actions[16];
    int opened[3], count = 0, open_count = 0, failed = 0;
    int32_t pid = 0, status = 0;
    if (!path || !args || !env || !cwd) return JS_EXCEPTION;
    fflush(stdout);
    fflush(stderr);
    for (int stream = 0; stream < 3 && !failed; stream++) {
        JSValue item = JS_GetPropertyUint32(ctx, argv[4], (uint32_t)stream);
        if (JS_IsString(item)) {
            const char *file = JS_ToCString(ctx, item);
            int fd = file ? open(file, stream == 0 ? O_RDONLY : O_WRONLY | O_CREAT | O_APPEND, 0600) : -1;
            if (fd < 0) failed = errno;
            else {
                opened[open_count++] = fd;
                actions[count++] = (struct action){1 /* dup2 */, fd, stream};
                actions[count++] = (struct action){2 /* close */, fd, 0};
            }
            if (file) JS_FreeCString(ctx, file);
        }
        JS_FreeValue(ctx, item);
    }
    if (!failed) {
        actions[count++] = (struct action){3 /* env */, (int32_t)env, (int32_t)elen};
        actions[count++] = (struct action){4 /* chdir */, (int32_t)cwd, (int32_t)clen};
        failed = ext_spawn(path, plen, args, alen, actions, (size_t)count, &pid);
    }
    for (int i = 0; i < open_count; i++) close(opened[i]);
    if (!failed) failed = ext_waitpid(pid, &status, 0);
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, args);
    JS_FreeCString(ctx, env);
    JS_FreeCString(ctx, cwd);
    if (failed) return JS_NewInt32(ctx, -failed);
    JSValue out = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, out, 0, JS_NewInt32(ctx, status));
    JS_SetPropertyUint32(ctx, out, 1, JS_NewInt32(ctx, pid));
    return out;
}

/* sleep(ms) -> whether a signal ended it */
static JSValue js_sleep(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    double ms = 0;
    JS_ToFloat64(ctx, &ms, argv[0]);
    if (ms > 0) fflush(stdout);
    /* In a one-shot run the time passes at once. A job's wait may stop before it is over: it goes on. */
    for (double end = clock_ms() + ms; ms > 0 && !signals_come; ms = end - clock_ms()) {
        struct timespec t = { (time_t)(ms / 1000), (long)((ms - (double)(time_t)(ms / 1000) * 1000) * 1e6) };
        if (!nanosleep(&t, NULL)) break;
    }
    return JS_NewBool(ctx, signals_come != 0);
}

static JSValue js_utf8_encode(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!s) return JS_EXCEPTION;
    JSValue out = JS_NewArrayBufferCopy(ctx, (const uint8_t *)s, len);
    JS_FreeCString(ctx, s);
    return out;
}

static JSValue js_utf8_decode(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const uint8_t *data = bytes_of(ctx, argv[0], &len);
    if (!data) return JS_NewString(ctx, "");
    return JS_NewStringLen(ctx, (const char *)data, len);
}

static JSValue js_sha256_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const uint8_t *data = bytes_of(ctx, argv[0], &len);
    char out[65];
    if (chronolog_sha256(data ? data : (const uint8_t *)"", (uint32_t)len, (uint8_t *)out) < 0)
        return JS_ThrowInternalError(ctx, "sha256 failed");
    return JS_NewStringLen(ctx, out, 64);
}

static JSValue js_promise_state(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    int state = (int)JS_PromiseState(ctx, argv[0]);
    if (state < 0) return JS_NULL;
    JSValue out = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, out, 0, JS_NewInt32(ctx, state));
    if (state != JS_PROMISE_PENDING) JS_SetPropertyUint32(ctx, out, 1, JS_PromiseResult(ctx, argv[0]));
    return out;
}

/* compile(source, filename): the value of a script, under its own name in stack traces. */
static JSValue js_compile(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, argv[0]);
    const char *name = JS_ToCString(ctx, argv[1]);
    JSValue out = src && name ? JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_GLOBAL) : JS_EXCEPTION;
    if (src) JS_FreeCString(ctx, src);
    if (name) JS_FreeCString(ctx, name);
    return out;
}

/* evaluate(source, filename, waits, checks) -> { value } or { error }, whatever the error is. With `waits`
 * the source may use await, and the value is a promise of { value }; with `checks` it is only compiled. */
static JSValue js_evaluate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, argv[0]), *name = JS_ToCString(ctx, argv[1]);
    int flags = JS_EVAL_TYPE_GLOBAL | (JS_ToBool(ctx, argv[2]) ? JS_EVAL_FLAG_ASYNC : 0) | (JS_ToBool(ctx, argv[3]) ? JS_EVAL_FLAG_COMPILE_ONLY : 0);
    JSValue value = src && name ? JS_Eval(ctx, src, len, name, flags) : JS_EXCEPTION;
    if (src) JS_FreeCString(ctx, src);
    if (name) JS_FreeCString(ctx, name);
    JSValue out = JS_NewObject(ctx);
    if (JS_IsException(value)) {
        JSValue error = JS_GetException(ctx);
        // One that Ctrl-C ended is an error like others from here on
        JS_Throw(ctx, error);
        JS_ResetUncatchableError(ctx);
        JS_SetPropertyStr(ctx, out, "error", JS_GetException(ctx));
    } else if (flags & JS_EVAL_FLAG_COMPILE_ONLY) JS_FreeValue(ctx, value);
    else JS_SetPropertyStr(ctx, out, "value", value);
    return out;
}

/* context(...) -> the async context; with a value, that becomes it. */
JSValue JS_SwapAsyncContext(JSValue next);
static JSValue js_async_context(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc) return JS_SwapAsyncContext(JS_DupValue(ctx, argv[0]));
    JSValue now = JS_SwapAsyncContext(JS_UNDEFINED);
    JS_SwapAsyncContext(now);
    return JS_DupValue(ctx, now);
}

/* realm() -> the global object of a new set of built-ins, and evalIn(realm, source, filename) in it. */
static JSContext **realms;
static uint32_t realm_count;
static JSValue js_realm(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    JSContext **grown = realloc(realms, (realm_count + 1) * sizeof *realms);
    JSContext *made = grown ? JS_NewContext(JS_GetRuntime(ctx)) : NULL;
    if (grown) realms = grown;
    if (!made) return JS_ThrowOutOfMemory(ctx);
    realms[realm_count] = made;
    JSValue out = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, out, 0, JS_NewInt32(ctx, (int)realm_count++));
    JS_SetPropertyUint32(ctx, out, 1, JS_GetGlobalObject(made));
    return out;
}
static JSValue js_eval_in(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    uint32_t at = 0;
    JS_ToUint32(ctx, &at, argv[0]);
    if (at >= realm_count) return JS_ThrowRangeError(ctx, "no such context");
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, argv[1]);
    const char *name = JS_ToCString(ctx, argv[2]);
    JSValue out = src && name ? JS_Eval(realms[at], src, len, name, JS_EVAL_TYPE_GLOBAL) : JS_EXCEPTION;
    if (src) JS_FreeCString(ctx, src);
    if (name) JS_FreeCString(ctx, name);
    return out;
}

/* zlib: open(kind, level, windowBits, memLevel, strategy, dictionary) -> a stream's number, run(stream,
 * bytes, flush) -> [output, status, bytes taken], reset(stream), close(stream). kind 0 packs, 1 unpacks. */
typedef struct { z_stream z; int kind; uint8_t *dictionary; size_t dictionary_len; } Flate;
static Flate **flates;
static uint32_t flate_count;
static Flate *flate_of(JSContext *ctx, JSValueConst v) {
    uint32_t at = 0;
    JS_ToUint32(ctx, &at, v);
    return at < flate_count ? flates[at] : NULL;
}
static JSValue js_flate_open(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    int o[5] = {0};
    for (int i = 0; i < 5; i++) JS_ToInt32(ctx, &o[i], argv[i]);
    size_t len = 0;
    const uint8_t *dictionary = JS_IsUndefined(argv[5]) ? NULL : bytes_of(ctx, argv[5], &len);
    Flate *f = calloc(1, sizeof *f);
    uint32_t at = 0;
    while (at < flate_count && flates[at]) at++;
    if (f && at == flate_count) {
        Flate **grown = realloc(flates, (flate_count + 1) * sizeof *flates);
        if (grown) { flates = grown; flate_count++; } else { free(f); f = NULL; }
    }
    if (!f) return JS_ThrowOutOfMemory(ctx);
    flates[at] = f;
    f->kind = o[0];
    int rc = f->kind ? inflateInit2(&f->z, o[2]) : deflateInit2(&f->z, o[1], Z_DEFLATED, o[2], o[3], o[4]);
    if (rc == Z_OK && dictionary && len) {
        if (!f->kind) rc = deflateSetDictionary(&f->z, dictionary, len);
        else if (o[2] < 0) rc = inflateSetDictionary(&f->z, dictionary, len);
        else if ((f->dictionary = malloc(len))) { memcpy(f->dictionary, dictionary, len); f->dictionary_len = len; }
    }
    if (rc != Z_OK) { free(f); flates[at] = NULL; return JS_NewInt32(ctx, rc); }
    return JS_NewInt32(ctx, (int)at);
}
static JSValue js_flate_run(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    Flate *f = flate_of(ctx, argv[0]);
    if (!f) return JS_ThrowTypeError(ctx, "zlib binding closed");
    size_t len = 0, size = 0, used = 0;
    const uint8_t *in = bytes_of(ctx, argv[1], &len);
    int flush = 0, rc = Z_OK;
    JS_ToInt32(ctx, &flush, argv[2]);
    f->z.next_in = (Bytef *)in;
    f->z.avail_in = in ? len : 0;
    uint8_t *out = NULL;
    do {
        if (size - used < 1024) {
            size_t next = size ? size * 2 : len * (f->kind ? 3 : 1) / 2 + 4096;
            uint8_t *grown = next > HEAP_LIMIT ? NULL : realloc(out, next);
            if (!grown) { free(out); return JS_ThrowOutOfMemory(ctx); }
            out = grown; size = next;
        }
        f->z.next_out = out + used;
        f->z.avail_out = size - used;
        rc = f->kind ? inflate(&f->z, flush) : deflate(&f->z, flush);
        used = size - f->z.avail_out;
        if (rc == Z_NEED_DICT && f->dictionary) {
            rc = inflateSetDictionary(&f->z, f->dictionary, f->dictionary_len);
            if (rc == Z_OK) continue;
        }
        // Z_BUF_ERROR: nothing more to do with what there is
    } while (rc == Z_OK && (f->z.avail_in || !f->z.avail_out));
    JSValue result = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, result, 0, JS_NewArrayBufferCopy(ctx, out, used));
    free(out);
    JS_SetPropertyUint32(ctx, result, 1, JS_NewInt32(ctx, rc));
    JS_SetPropertyUint32(ctx, result, 2, JS_NewInt32(ctx, (int)(len - f->z.avail_in)));
    JS_SetPropertyUint32(ctx, result, 3, f->z.msg ? JS_NewString(ctx, f->z.msg) : JS_NULL);
    return result;
}
static JSValue js_flate_reset(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    Flate *f = flate_of(ctx, argv[0]);
    if (f) { if (f->kind) inflateReset(&f->z); else deflateReset(&f->z); }
    return JS_UNDEFINED;
}
static JSValue js_flate_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    uint32_t at = 0;
    JS_ToUint32(ctx, &at, argv[0]);
    Flate *f = flate_of(ctx, argv[0]);
    if (!f) return JS_UNDEFINED;
    if (f->kind) inflateEnd(&f->z); else deflateEnd(&f->z);
    free(f->dictionary);
    free(f);
    flates[at] = NULL;
    return JS_UNDEFINED;
}
static JSValue js_crc32(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    size_t len = 0;
    uint32_t seed = 0;
    const uint8_t *data = bytes_of(ctx, argv[0], &len);
    JS_ToUint32(ctx, &seed, argv[1]);
    return JS_NewUint32(ctx, data ? (uint32_t)crc32(seed, data, len) : seed);
}

static int compiles(JSContext *ctx, const char *src, size_t len, int type) {
    JSValue val = JS_Eval(ctx, src, len, "<detect>", type | JS_EVAL_FLAG_COMPILE_ONLY);
    int ok = !JS_IsException(val);
    if (!ok) JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, val);
    return ok;
}

/* checkScript(source, filename): throws what is wrong with a script, without running it. */
static JSValue js_check_script(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc;
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, argv[0]), *name = JS_ToCString(ctx, argv[1]);
    JSValue out = src && name ? JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY) : JS_EXCEPTION;
    if (src) JS_FreeCString(ctx, src);
    if (name) JS_FreeCString(ctx, name);
    if (JS_IsException(out)) return out;
    JS_FreeValue(ctx, out);
    return JS_UNDEFINED;
}

/* isModule(source): as Node detects it, what does not parse as a script and does as a module. */
static JSValue js_is_module(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!src) return JS_EXCEPTION;
    int yes = (strstr(src, "import") || strstr(src, "export") || strstr(src, "await"))
        && !compiles(ctx, src, len, JS_EVAL_TYPE_GLOBAL) && compiles(ctx, src, len, JS_EVAL_TYPE_MODULE);
    JS_FreeCString(ctx, src);
    return JS_NewBool(ctx, yes);
}

static void set_import_meta(JSContext *ctx, JSModuleDef *module, const char *path) {
    if (path[0] != '/') return;
    JSValue meta = JS_GetImportMeta(ctx, module);
    if (JS_IsException(meta)) return;
    const char *slash = strrchr(path, '/');
    char *url = malloc(strlen(path) + 8);
    if (url) {
        sprintf(url, "file://%s", path);
        JS_DefinePropertyValueStr(ctx, meta, "url", JS_NewString(ctx, url), JS_PROP_C_W_E);
        free(url);
    }
    JS_DefinePropertyValueStr(ctx, meta, "filename", JS_NewString(ctx, path), JS_PROP_C_W_E);
    JS_DefinePropertyValueStr(ctx, meta, "dirname", JS_NewStringLen(ctx, path, slash == path ? 1 : (size_t)(slash - path)), JS_PROP_C_W_E);
    JS_FreeValue(ctx, meta);
}

/* requireEsm(path): an ES module's namespace, for require(). One with top-level await has not finished. */
static JSValue js_require_esm(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    size_t len = 0;
    char *src = read_entire_file(path, &len);
    if (!src) { JS_FreeCString(ctx, path); return JS_ThrowReferenceError(ctx, "cannot open module"); }
    JSValue val = JS_Eval(ctx, src, len, path, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    free(src);
    if (JS_IsException(val)) { JS_FreeCString(ctx, path); return val; }
    JSModuleDef *module = JS_VALUE_GET_PTR(val);
    set_import_meta(ctx, module, path);
    JS_FreeCString(ctx, path);
    if (JS_ResolveModule(ctx, val) < 0) { JS_FreeValue(ctx, val); return JS_EXCEPTION; }
    JSValue done = JS_EvalFunction(ctx, val);
    if (JS_IsException(done)) return done;
    if (JS_PromiseState(ctx, done) == JS_PROMISE_REJECTED) {
        JSValue reason = JS_PromiseResult(ctx, done);
        JS_FreeValue(ctx, done);
        return JS_Throw(ctx, reason);
    }
    JS_FreeValue(ctx, done);
    return JS_GetModuleNamespace(ctx, module);
}

/* NODE_LIB: each module of lib/ as a script whose value is its function. The build first compiles
 * this file with their sources (-DEMIT_BYTECODE), runs it to compile them, and embeds the bytecode. */
#include "node-lib.h"

#ifndef EMIT_BYTECODE
static JSValue lib_function(JSContext *ctx, const char *name) {
    for (size_t i = 0; i < sizeof NODE_LIB / sizeof *NODE_LIB; i++) {
        if (strcmp(NODE_LIB[i].name, name)) continue;
        JSValue compiled = JS_ReadObject(ctx, NODE_LIB[i].code, NODE_LIB[i].length, JS_READ_OBJ_BYTECODE);
        return JS_IsException(compiled) ? compiled : JS_EvalFunction(ctx, compiled);
    }
    return JS_UNDEFINED;
}
#endif


#ifndef EMIT_BYTECODE
static JSValue js_lib(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    JSValue out = lib_function(ctx, name);
    JS_FreeCString(ctx, name);
    return out;
}
#endif

/* The object lib/core.js returns: how modules are found, and the event loop's steps. */
static JSValue runtime;

static JSValue call_runtime(JSContext *ctx, const char *method, int argc, JSValueConst *argv) {
    JSValue fn = JS_GetPropertyStr(ctx, runtime, method);
    JSValue out = JS_Call(ctx, fn, runtime, argc, argv);
    JS_FreeValue(ctx, fn);
    return out;
}

static char *resolve_module(JSContext *ctx, const char *base, const char *name, void *opaque) {
    (void)opaque;
    JSValue args[] = {JS_NewString(ctx, base), JS_NewString(ctx, name)};
    JSValue val = call_runtime(ctx, "resolve", 2, args);
    const char *path = JS_IsException(val) ? NULL : JS_ToCString(ctx, val);
    char *result = path ? js_strdup(ctx, path) : NULL;
    if (path) JS_FreeCString(ctx, path);
    JS_FreeValue(ctx, val);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    return result;
}

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque) {
    (void)opaque;
    JSValue arg = JS_NewString(ctx, name);
    JSValue source = call_runtime(ctx, "load", 1, &arg);
    JS_FreeValue(ctx, arg);
    if (JS_IsException(source)) return NULL;
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, source);
    JS_FreeValue(ctx, source);
    if (!src) return NULL;
    JSValue val = JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    JS_FreeCString(ctx, src);
    if (JS_IsException(val)) return NULL;
    JSModuleDef *module = JS_VALUE_GET_PTR(val);
    set_import_meta(ctx, module, name);
    JS_FreeValue(ctx, val);
    return module;
}

static void dump_error(JSContext *ctx) {
    JSValue exc = JS_GetException(ctx);
    const char *str = JS_ToCString(ctx, exc);
    if (str) {
        fprintf(stderr, "js: %s\n", str);
        JS_FreeCString(ctx, str);
    }
    JS_FreeValue(ctx, exc);
}

/* runModule(source, name) -> the promise of an ES module main program's evaluation. */
static JSValue js_run_module(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    size_t len = 0;
    const char *src = JS_ToCStringLen(ctx, &len, argv[0]);
    const char *name = JS_ToCString(ctx, argv[1]);
    JSValue out = JS_EXCEPTION;
    if (src && name) {
        JSValue val = JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
        if (!JS_IsException(val)) {
            set_import_meta(ctx, JS_VALUE_GET_PTR(val), name);
            if (JS_ResolveModule(ctx, val) < 0) JS_FreeValue(ctx, val);
            else out = JS_EvalFunction(ctx, val);
        }
    }
    if (src) JS_FreeCString(ctx, src);
    if (name) JS_FreeCString(ctx, name);
    return out;
}

#ifndef EMIT_BYTECODE
static void install_globals(JSContext *ctx, int script_argc, char **script_argv) {
    JSValue global = JS_GetGlobalObject(ctx);

    JSValue chrono = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, chrono, "readFile", JS_NewCFunction(ctx, js_read_file, "readFile", 1));
    JS_SetPropertyStr(ctx, chrono, "writeFile", JS_NewCFunction(ctx, js_write_file, "writeFile", 2));
    JS_SetPropertyStr(ctx, chrono, "readdir", JS_NewCFunction(ctx, js_readdir, "readdir", 1));
    JS_SetPropertyStr(ctx, chrono, "exists", JS_NewCFunction(ctx, js_exists, "exists", 1));
    JS_SetPropertyStr(ctx, chrono, "sha256", JS_NewCFunction(ctx, js_sha256, "sha256", 1));
    JS_SetPropertyStr(ctx, chrono, "sql", JS_NewCFunction(ctx, js_chronolog_sql, "sql", 1));
    JS_SetPropertyStr(ctx, chrono, "exec", JS_NewCFunction(ctx, js_chronolog_exec, "exec", 1));
    JS_SetPropertyStr(ctx, chrono, "query", JS_NewCFunction(ctx, js_chronolog_query, "query", 1));
    JS_SetPropertyStr(ctx, global, "chronolog", chrono);

    JSValue proc = JS_NewObject(ctx);
    JSValue argv_arr = JS_NewArray(ctx);
    for (int i = 0; i < script_argc; i++) {
        JS_SetPropertyUint32(ctx, argv_arr, (uint32_t)i, JS_NewString(ctx, script_argv[i]));
    }
    JS_SetPropertyStr(ctx, proc, "argv", argv_arr);
    JSValue env_obj = JS_NewObject(ctx);
    if (environ) {
        for (char **e = environ; *e; e++) {
            const char *eq = strchr(*e, '=');
            if (!eq) continue;
            size_t klen = (size_t)(eq - *e);
            char *k = malloc(klen + 1);
            if (!k) continue;
            memcpy(k, *e, klen);
            k[klen] = '\0';
            JS_SetPropertyStr(ctx, env_obj, k, JS_NewString(ctx, eq + 1));
            free(k);
        }
    }
    JS_SetPropertyStr(ctx, proc, "env", env_obj);
    JS_SetPropertyStr(ctx, global, "process", proc);

    JSValue host = JS_NewObject(ctx);
    static const struct { const char *name; JSCFunction *fn; int length; } natives[] = {
        {"read", js_read, 2}, {"write", js_write, 3}, {"stat", js_stat, 2}, {"op", js_op, 3}, {"readdir", js_readdir, 1},
        {"spawn", js_spawn, 5}, {"cwd", js_cwd, 0}, {"chdir", js_chdir, 1}, {"umask", js_umask, 1}, {"sleep", js_sleep, 1}, {"monotonic", js_monotonic, 0}, {"random", js_random, 1}, {"encode", js_utf8_encode, 1}, {"decode", js_utf8_decode, 1},
        {"sha256", js_sha256_bytes, 1}, {"promise", js_promise_state, 1}, {"lib", js_lib, 1},
        {"compile", js_compile, 2}, {"evaluate", js_evaluate, 4}, {"signals", js_signals, 0}, {"watch", js_watch, 2}, {"ready", js_ready, 1}, {"isatty", js_isatty, 1}, {"tty", js_tty, 1}, {"isModule", js_is_module, 1}, {"requireEsm", js_require_esm, 1}, {"runModule", js_run_module, 2}, {"exit", js_process_exit, 1},
        {"checkScript", js_check_script, 2}, {"wasm", js_wasm, 2}, {"at", js_at, 3}, {"digest", js_digest, 3}, {"derive", js_derive, 5}, {"scrypt", js_scrypt, 6},
        {"context", js_async_context, 0}, {"realm", js_realm, 0}, {"evalIn", js_eval_in, 3},
        {"flateOpen", js_flate_open, 6}, {"flateRun", js_flate_run, 3}, {"flateReset", js_flate_reset, 1}, {"flateClose", js_flate_close, 1}, {"crc32", js_crc32, 2},
        {"jitBind", js_jit_bind, 4}, {"jitAttach", js_jit_attach, 3}, {"jitAttachOsr", js_jit_attach_osr, 5}, {"jitInspect", js_jit_inspect, 1},
        {"jitOpcodes", js_jit_opcodes, 0}, {"jitSetEnabled", js_jit_set_enabled, 1}, {"jitGetEnabled", js_jit_get_enabled, 0},
    };
    for (size_t i = 0; i < sizeof natives / sizeof *natives; i++)
        JS_SetPropertyStr(ctx, host, natives[i].name, JS_NewCFunction(ctx, natives[i].fn, natives[i].name, natives[i].length));

    JSValue core = lib_function(ctx, "core");
    runtime = JS_IsFunction(ctx, core) ? JS_Call(ctx, core, global, 1, (JSValueConst *)&host) : JS_EXCEPTION;
    if (JS_IsException(runtime)) { dump_error(ctx); fputs("js: shim initialization failed\n", stderr); exit(1); }
    JS_FreeValue(ctx, core);
    JS_FreeValue(ctx, host);
    JS_FreeValue(ctx, global);
}

static void rejected(JSContext *ctx, JSValueConst promise, JSValueConst reason, bool handled, void *opaque) {
    (void)opaque;
    JSValueConst args[] = {promise, reason, JS_NewBool(ctx, handled)};
    JSValue out = call_runtime(ctx, "rejection", 3, args);
    JS_FreeValue(ctx, out);
}

/* What the pending exception is goes to the program's uncaughtException handlers, or ends it. */
static bool out_of_memory;

static void uncaught(JSContext *ctx) {
    JSValue exc = JS_GetException(ctx);
    // With no room even for the error, the engine throws null
    if (out_of_memory && JS_IsNull(exc)) { fprintf(stderr, "node: out of memory: a program may use %d MiB\n", HEAP_LIMIT >> 20); exit(134); }
    JSValue out = call_runtime(ctx, "uncaught", 1, &exc);
    if (JS_IsException(out)) { JS_Throw(ctx, exc); dump_error(ctx); exit(1); }
    JS_FreeValue(ctx, out);
    JS_FreeValue(ctx, exc);
}

static void run_jobs(JSRuntime *rt, JSContext *ctx) {
    JSContext *job_ctx = NULL;
    int r;
    while ((r = JS_ExecutePendingJob(rt, &job_ctx)) != 0)
        if (r < 0) uncaught(job_ctx ? job_ctx : ctx);
}

/* Node's order: process.nextTick's queue, then the promise jobs, until both are empty; then one timer,
 * input or immediate callback, and the two queues again. An ES module's main program runs inside a
 * promise job, so there the jobs come first. */
static void event_loop(JSRuntime *rt, JSContext *ctx, bool module) {
    if (module) run_jobs(rt, ctx);
    for (;;) {
        int more;
        do {
            JSValue ran = call_runtime(ctx, "ticks", 0, NULL);
            if (JS_IsException(ran)) uncaught(ctx);
            run_jobs(rt, ctx);
            JSValue pending = call_runtime(ctx, "pending", 0, NULL);
            more = JS_ToBool(ctx, pending) > 0;
            JS_FreeValue(ctx, pending);
        } while (more);
        JSValue stepped = call_runtime(ctx, "step", 0, NULL);
        if (JS_IsException(stepped)) { uncaught(ctx); continue; }
        int ran = JS_ToBool(ctx, stepped);
        JS_FreeValue(ctx, stepped);
        if (!ran) break;
    }
}

/* Deterministic 16-byte-header allocator for WASI so js_malloc_usable_size never drifts
 * with dlmalloc chunk coalescing (preventing js_free_rt malloc_size underflow aborts). */
static size_t heap_used;
static bool heap_takes(size_t size, size_t instead_of) {
    size_t others = heap_used - instead_of, limit = HEAP_LIMIT + (out_of_memory ? HEAP_RESERVE : 0);
    if (size <= limit && others <= limit - size) return true;
    out_of_memory = true;
    return false;
}
static void *heap_block(size_t *p, size_t size, size_t instead_of) {
    if (!p) { out_of_memory = true; return NULL; }
    heap_used += size - instead_of;
    p[0] = size;
    return (char *)p + 16;
}
static void *wasi_malloc(void *opaque, size_t size) {
    (void)opaque;
    return heap_takes(size, 0) ? heap_block(malloc(size + 16), size, 0) : NULL;
}
static void *wasi_calloc(void *opaque, size_t count, size_t size) {
    (void)opaque;
    if (count && size > (SIZE_MAX - 16) / count) return NULL;
    size *= count;
    return heap_takes(size, 0) ? heap_block(calloc(1, size + 16), size, 0) : NULL;
}
static void wasi_free(void *opaque, void *ptr) {
    (void)opaque;
    if (!ptr) return;
    size_t *p = (size_t *)((char *)ptr - 16);
    heap_used -= p[0];
    free(p);
}
static void *wasi_realloc(void *opaque, void *ptr, size_t size) {
    if (!ptr) return wasi_malloc(opaque, size);
    if (size == 0) { wasi_free(opaque, ptr); return NULL; }
    size_t *p = (size_t *)((char *)ptr - 16), old = p[0];
    return heap_takes(size, old) ? heap_block(realloc(p, size + 16), size, old) : NULL;
}
static size_t wasi_malloc_usable_size(const void *ptr) {
    return ptr ? *(const size_t *)((const char *)ptr - 16) : 0;
}
static const JSMallocFunctions WASI_MF = {
    wasi_calloc, wasi_malloc, wasi_free, wasi_realloc, wasi_malloc_usable_size,
};

int main(int argc, char **argv) {
    init_chronolog_jit_env();
    terminal_waits = getenv("CHRONOLOG_TERMINAL") != NULL;
    unsetenv("CHRONOLOG_TERMINAL");
    JSRuntime *rt = JS_NewRuntime2(&WASI_MF, NULL);
    JS_SetMaxStackSize(rt, STACK_LIMIT);
    JSContext *ctx = JS_NewContext(rt);
    install_globals(ctx, 0, NULL);
    js_jit_builtins_raw(ctx);
    JS_SetModuleLoaderFunc(rt, resolve_module, load_module, NULL);
    JS_SetHostPromiseRejectionTracker(rt, rejected, NULL);
    int exit_code = 0;
    JSValue args = JS_NewArray(ctx);
    for (int i = 1; i < argc; i++) JS_SetPropertyUint32(ctx, args, (uint32_t)i - 1, JS_NewString(ctx, argv[i]));
    JSValue module = call_runtime(ctx, "main", 1, &args);
    JS_FreeValue(ctx, args);
    if (JS_IsException(module)) uncaught(ctx);
    event_loop(rt, ctx, JS_ToBool(ctx, module) > 0);
    JS_FreeValue(ctx, module);
    JSValue code = call_runtime(ctx, "finish", 0, NULL);
    if (JS_IsException(code)) uncaught(ctx);
    else JS_ToInt32(ctx, &exit_code, code);
    JS_FreeValue(ctx, code);
    fflush(stdout);
    /* The process ends here: what the program still holds is not worth walking to free. */
    return exit_code;
}
#else
/* Each module's bytecode to stdout: its length (four bytes, little-endian), then the bytes. */
int main(void) {
    JSRuntime *rt = JS_NewRuntime();
    JSContext *ctx = JS_NewContext(rt);
    for (size_t i = 0; i < sizeof NODE_LIB / sizeof *NODE_LIB; i++) {
        char name[64];
        snprintf(name, sizeof name, "node:%s", NODE_LIB[i].name);
        JSValue fn = JS_Eval(ctx, NODE_LIB[i].source, strlen(NODE_LIB[i].source), name, JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
        size_t length = 0;
        uint8_t *code = JS_IsException(fn) ? NULL : JS_WriteObject(ctx, &length, fn, JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_STRIP_SOURCE);   /* line numbers stay */
        if (!code) {
            JSValue error = JS_GetException(ctx);
            fprintf(stderr, "%s: %s\n", name, JS_ToCString(ctx, error));
            return 1;
        }
        uint32_t n = (uint32_t)length;
        fwrite(&n, 4, 1, stdout);
        fwrite(code, 1, length, stdout);
        js_free(ctx, code);
        JS_FreeValue(ctx, fn);
    }
    return fflush(stdout) ? 1 : 0;
}
#endif
