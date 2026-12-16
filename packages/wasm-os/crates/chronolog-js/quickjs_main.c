/*
 * `js.wasm` (`/pkg/js`): Chronolog-native QuickJS-NG (`wasm32-wasip1`) JavaScript runtime
 * with direct `chronolog_proc` bindings + lightweight Node-compat shim (`console`, `process`,
 * `Buffer`, `TextEncoder`/`TextDecoder`, `path`, `fs`, `chronolog.*`).
 *
 * Replaces 4.0 MiB Boa with ~1.0 MiB QuickJS-NG: 3-4x smaller, 5-10x faster, full ES2023+.
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <stdint.h>
#include <dirent.h>
#include <sys/stat.h>
#include "quickjs.h"

/* Direct Chronolog `chronolog_proc` Wasm host imports */
__attribute__((import_module("chronolog_proc"), import_name("log_query")))
extern int32_t chronolog_log_query(const uint8_t *t_ptr, uint32_t t_len, const uint8_t *q_ptr, uint32_t q_len, uint8_t *o_ptr, uint32_t o_cap);

__attribute__((import_module("chronolog_proc"), import_name("sql_query")))
extern int32_t chronolog_sql_query(const uint8_t *t_ptr, uint32_t t_len, const uint8_t *r_ptr, uint32_t r_len, uint8_t *o_ptr, uint32_t o_cap);

__attribute__((import_module("chronolog_proc"), import_name("sql_exec")))
extern int32_t chronolog_sql_exec(const uint8_t *t_ptr, uint32_t t_len, const uint8_t *r_ptr, uint32_t r_len);

__attribute__((import_module("chronolog_proc"), import_name("sha256")))
extern int32_t chronolog_sha256(const uint8_t *in_ptr, uint32_t in_len, uint8_t *out_hex64);

__attribute__((import_module("chronolog_proc"), import_name("read_last_out")))
extern int32_t chronolog_read_last_out(uint8_t *o_ptr, uint32_t o_cap);

extern char **environ;

static char *resolve_path(const char *p) {
    if (!p || p[0] == '/') return strdup(p ? p : "/mnt");
    const char *cwd = getenv("PWD");
    if (!cwd || cwd[0] != '/') cwd = "/mnt";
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

static JSValue js_print_stream(JSContext *ctx, int argc, JSValueConst *argv, FILE *stream) {
    for (int i = 0; i < argc; i++) {
        if (i > 0) fputc(' ', stream);
        const char *str = JS_ToCString(ctx, argv[i]);
        if (!str) return JS_EXCEPTION;
        fputs(str, stream);
        JS_FreeCString(ctx, str);
    }
    fputc('\n', stream);
    fflush(stream);
    return JS_UNDEFINED;
}

static JSValue js_console_log(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    return js_print_stream(ctx, argc, argv, stdout);
}

static JSValue js_console_err(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    return js_print_stream(ctx, argc, argv, stderr);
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

static JSValue unwrap_rpc_envelope(JSContext *ctx, JSValue raw_str) {
    if (JS_IsException(raw_str)) return raw_str;
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, raw_str);
    if (!s) {
        JS_FreeValue(ctx, raw_str);
        return JS_EXCEPTION;
    }
    JSValue parsed = JS_ParseJSON(ctx, s, len, "<rpc>");
    JS_FreeCString(ctx, s);
    if (JS_IsException(parsed)) {
        /* Not a JSON envelope — return raw string as-is */
        JS_GetException(ctx);
        return raw_str;
    }
    JSValue ok_val = JS_GetPropertyStr(ctx, parsed, "ok");
    if (JS_IsBool(ok_val)) {
        int is_ok = JS_ToBool(ctx, ok_val);
        JS_FreeValue(ctx, ok_val);
        JS_FreeValue(ctx, raw_str);
        if (is_ok) {
            JSValue val = JS_GetPropertyStr(ctx, parsed, "value");
            JS_FreeValue(ctx, parsed);
            JSValue out = JS_JSONStringify(ctx, val, JS_UNDEFINED, JS_UNDEFINED);
            JS_FreeValue(ctx, val);
            return out;
        } else {
            JSValue code_v = JS_GetPropertyStr(ctx, parsed, "code");
            JSValue msg_v = JS_GetPropertyStr(ctx, parsed, "message");
            const char *code_s = JS_IsString(code_v) ? JS_ToCString(ctx, code_v) : "rpc_error";
            const char *msg_s = JS_IsString(msg_v) ? JS_ToCString(ctx, msg_v) : "";
            JSValue err = JS_ThrowInternalError(ctx, "%s%s%s", code_s ? code_s : "rpc_error", (msg_s && msg_s[0]) ? ": " : "", msg_s ? msg_s : "");
            if (JS_IsString(code_v)) JS_FreeCString(ctx, code_s);
            if (JS_IsString(msg_v)) JS_FreeCString(ctx, msg_s);
            JS_FreeValue(ctx, code_v);
            JS_FreeValue(ctx, msg_v);
            JS_FreeValue(ctx, parsed);
            return err;
        }
    }
    JS_FreeValue(ctx, ok_val);
    JS_FreeValue(ctx, parsed);
    return raw_str;
}

static JSValue read_host_result(JSContext *ctx, int32_t total, uint8_t *buf, uint32_t cap) {
    if (total < 0) return JS_ThrowInternalError(ctx, "chronolog_proc error %d", total);
    JSValue raw;
    if ((uint32_t)total <= cap) {
        raw = JS_NewStringLen(ctx, (const char *)buf, (size_t)total);
    } else {
        uint8_t *big = malloc((size_t)total);
        if (!big) return JS_ThrowOutOfMemory(ctx);
        chronolog_read_last_out(big, (uint32_t)total);
        raw = JS_NewStringLen(ctx, (const char *)big, (size_t)total);
        free(big);
    }
    return unwrap_rpc_envelope(ctx, raw);
}

static JSValue js_chronolog_sql(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "sql(query, paramsJson?, topic?) requires query");
    const char *sql = JS_ToCString(ctx, argv[0]);
    if (!sql) return JS_EXCEPTION;
    const char *params = (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) ? JS_ToCString(ctx, argv[1]) : "[]";
    const char *topic = (argc >= 3 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) ? JS_ToCString(ctx, argv[2]) : "db";
    /* Build JSON request: {"sql": ..., "params": ...} via JS JSON.stringify for safe escaping */
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "sql", JS_NewString(ctx, sql));
    JSValue parsed_params = JS_ParseJSON(ctx, params, strlen(params), "<params>");
    if (JS_IsException(parsed_params)) parsed_params = JS_NewArray(ctx);
    JS_SetPropertyStr(ctx, obj, "params", parsed_params);
    JSValue json_val = JS_JSONStringify(ctx, obj, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, obj);
    size_t req_len = 0;
    const char *req_str = JS_ToCStringLen(ctx, &req_len, json_val);
    uint8_t buf[16384];
    int32_t n = chronolog_sql_query((const uint8_t *)topic, (uint32_t)strlen(topic), (const uint8_t *)req_str, (uint32_t)req_len, buf, sizeof(buf));
    JSValue res = read_host_result(ctx, n, buf, sizeof(buf));
    JS_FreeCString(ctx, req_str);
    JS_FreeValue(ctx, json_val);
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
    uint8_t buf[16384];
    int32_t n = chronolog_log_query((const uint8_t *)topic, (uint32_t)strlen(topic), (const uint8_t *)q, (uint32_t)strlen(q), buf, sizeof(buf));
    JSValue res = read_host_result(ctx, n, buf, sizeof(buf));
    JS_FreeCString(ctx, topic);
    if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) JS_FreeCString(ctx, q);
    return res;
}

static JSValue js_process_exit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t code = 0;
    if (argc >= 1) JS_ToInt32(ctx, &code, argv[0]);
    exit(code);
    return JS_UNDEFINED;
}

#include "node-shim.h"

static char *resolve_module(JSContext *ctx, const char *base, const char *name, void *opaque) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue resolve = JS_GetPropertyStr(ctx, global, "__modulePath");
    JSValue args[] = {JS_NewString(ctx, base), JS_NewString(ctx, name)};
    JSValue val = JS_Call(ctx, resolve, global, 2, args);
    const char *path = JS_IsException(val) ? NULL : JS_ToCString(ctx, val);
    char *result = path ? js_strdup(ctx, path) : NULL;
    if (path) JS_FreeCString(ctx, path);
    JS_FreeValue(ctx, val);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    JS_FreeValue(ctx, resolve);
    JS_FreeValue(ctx, global);
    return result;
}

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque) {
    char *file = NULL;
    const char *src = NULL;
    size_t len = 0;
    if (!strcmp(name, "node:fs"))
        src = "export default fs; export const {readFileSync,writeFileSync,existsSync,readdirSync}=fs";
    else if (!strcmp(name, "node:path") || !strcmp(name, "node:path/posix"))
        src = "export default path; export const {normalize,join,resolve,isAbsolute,dirname,basename,extname,sep,delimiter}=path";
    else if (!strcmp(name, "node:crypto"))
        src = "export default crypto; export const {createHash,createHmac,randomBytes,randomUUID,timingSafeEqual,getRandomValues}=crypto";
    else if (!strcmp(name, "node:http") || !strcmp(name, "node:https"))
        src = "const h=globalThis.__nodeHttp; export default h; export const {createServer,request,get}=h";
    else if (!strcmp(name, "node:buffer"))
        src = "export const Buffer=globalThis.Buffer; export default {Buffer}";
    else if (!strcmp(name, "node:process"))
        src = "export default process; export const {argv,env,cwd,exit,platform,arch}=process";
    else if (!strcmp(name, "node:url"))
        src = "export function fileURLToPath(u){const s=String(u);if(!s.startsWith('file:///'))throw Error('Expected file URL');return decodeURIComponent(s.slice(7))}"
              "export function pathToFileURL(p){const href='file://'+path.resolve(p).split('/').map(encodeURIComponent).join('/');return {href,toString:()=>href}}"
              "export default {fileURLToPath,pathToFileURL}";
    else if (!strcmp(name, "node:assert") || !strcmp(name, "node:assert/strict"))
        src = "const a=globalThis.__nodeAssert; export default a; export const {ok,equal,strictEqual,notEqual,notStrictEqual,deepEqual,deepStrictEqual,throws,rejects,match,fail}=a";
    else if (!strcmp(name, "node:test"))
        src = "const t=globalThis.__nodeTest; export default t; export const {test,it,describe}=t";
    else if (!strcmp(name, "node:os"))
        src = "export const platform=()=>'wasi', arch=()=>'wasm32', tmpdir=()=>'/tmp', homedir=()=>process.env.HOME||'/mnt', EOL='\\n'; export default {platform,arch,tmpdir,homedir,EOL}";
    if (src) len = strlen(src);
    else if (name[0] == '/') src = file = read_entire_file(name, &len);
    if (!src) {
        JS_ThrowReferenceError(ctx, "module not found: %s", name);
        return NULL;
    }
    JSValue val = JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    free(file);
    if (JS_IsException(val)) return NULL;
    JSModuleDef *module = JS_VALUE_GET_PTR(val);
    JS_FreeValue(ctx, val);
    return module;
}

static void install_globals(JSContext *ctx, int script_argc, char **script_argv) {
    JSValue global = JS_GetGlobalObject(ctx);

    JSValue console_obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, console_obj, "log", JS_NewCFunction(ctx, js_console_log, "log", 1));
    JS_SetPropertyStr(ctx, console_obj, "error", JS_NewCFunction(ctx, js_console_err, "error", 1));
    JS_SetPropertyStr(ctx, console_obj, "warn", JS_NewCFunction(ctx, js_console_err, "warn", 1));
    JS_SetPropertyStr(ctx, global, "console", console_obj);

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
    JS_SetPropertyStr(ctx, proc, "exit", JS_NewCFunction(ctx, js_process_exit, "exit", 1));
    JS_SetPropertyStr(ctx, global, "process", proc);

    JS_FreeValue(ctx, global);

    JSValue shim = JS_Eval(ctx, NODE_SHIM_JS, strlen(NODE_SHIM_JS), "<node-shim>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(shim)) { fputs("js: shim initialization failed\n", stderr); exit(1); }
    JS_FreeValue(ctx, shim);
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

static ssize_t read_key(char *c) {
    ssize_t n;
    do {
        n = read(STDIN_FILENO, c, 1);
    } while (n < 0 && (errno == EAGAIN || errno == EINTR));
    return n;
}

static int repl(JSRuntime *rt, JSContext *ctx) {
    char *line = NULL;
    size_t capacity = 0;
    for (;;) {
        fputs("js> ", stdout);
        fflush(stdout);
        size_t length = 0;
        char c;
        ssize_t n;
        while ((n = read_key(&c)) == 1 && c != '\n') {
            if (length + 1 >= capacity) {
                size_t next = capacity ? capacity * 2 : 256;
                char *grown = realloc(line, next);
                if (!grown) { free(line); return 1; }
                line = grown;
                capacity = next;
            }
            line[length++] = c;
        }
        if (n < 0) { perror("js: stdin"); free(line); return 1; }
        if (!length && n == 0) break;
        if (!length) continue;
        if (line[length - 1] == '\r') --length;
        line[length] = 0;
        if (!strcmp(line, ".exit")) break;
        JSValue value = JS_Eval(ctx, line, length, "<repl>", JS_EVAL_TYPE_GLOBAL);
        if (JS_IsException(value)) {
            dump_error(ctx);
        } else if (!JS_IsUndefined(value)) {
            const char *display = JS_ToCString(ctx, value);
            if (display) {
                puts(display);
                JS_FreeCString(ctx, display);
            } else {
                dump_error(ctx);
            }
        }
        JS_FreeValue(ctx, value);
        JSContext *job_ctx = NULL;
        int job;
        while ((job = JS_ExecutePendingJob(rt, &job_ctx)) > 0) {}
        if (job < 0) dump_error(job_ctx);
        if (n == 0) break;
    }
    free(line);
    return 0;
}

/* Deterministic 16-byte-header allocator for WASI so js_malloc_usable_size never drifts
 * with dlmalloc chunk coalescing (preventing js_free_rt malloc_size underflow aborts). */
static void *wasi_calloc(void *opaque, size_t count, size_t size) {
    (void)opaque;
    if (count && size > (SIZE_MAX - 16) / count) return NULL;
    size_t total = count * size;
    size_t *p = calloc(1, total + 16);
    if (!p) return NULL;
    p[0] = total;
    return (char *)p + 16;
}
static void *wasi_malloc(void *opaque, size_t size) {
    (void)opaque;
    if (size > SIZE_MAX - 16) return NULL;
    size_t *p = malloc(size + 16);
    if (!p) return NULL;
    p[0] = size;
    return (char *)p + 16;
}
static void wasi_free(void *opaque, void *ptr) {
    (void)opaque;
    if (!ptr) return;
    free((char *)ptr - 16);
}
static void *wasi_realloc(void *opaque, void *ptr, size_t size) {
    (void)opaque;
    if (!ptr) return wasi_malloc(opaque, size);
    if (size == 0) { wasi_free(opaque, ptr); return NULL; }
    if (size > SIZE_MAX - 16) return NULL;
    size_t *p = realloc((char *)ptr - 16, size + 16);
    if (!p) return NULL;
    p[0] = size;
    return (char *)p + 16;
}
static size_t wasi_malloc_usable_size(const void *ptr) {
    return ptr ? *(const size_t *)((const char *)ptr - 16) : 0;
}
static const JSMallocFunctions WASI_MF = {
    wasi_calloc, wasi_malloc, wasi_free, wasi_realloc, wasi_malloc_usable_size,
};

int main(int argc, char **argv) {
    char *code = NULL;
    size_t code_len = 0;
    const char *filename = "<eval>";
    int script_argc = 0;
    char **script_argv = NULL;

    bool interactive = argc >= 2 && !strcmp(argv[1], "-i");
    bool test_runner = argc >= 2 && !strcmp(argv[1], "--test");
    if (interactive) {
        script_argc = argc - 2;
        script_argv = argv + 2;
    } else if (test_runner) {
        const char *runner_src =
            "const files = globalThis.__discoverTests(process.argv.slice(2));\n"
            "if (!files.length) { console.error('No test files found'); process.exit(1); }\n"
            "for (const f of files) { await import(f); }\n";
        code = strdup(runner_src);
        code_len = strlen(code);
        filename = "<node-test>.mjs";
        script_argc = argc - 2;
        script_argv = argv + 2;
    } else if (argc >= 3 && (strcmp(argv[1], "-e") == 0 || strcmp(argv[1], "--eval") == 0)) {
        code = strdup(argv[2]);
        code_len = strlen(code);
        script_argc = argc - 3;
        script_argv = argv + 3;
    } else if (argc >= 2 && argv[1][0] != '-') {
        char *abs = resolve_path(argv[1]);
        code = read_entire_file(abs, &code_len);
        if (!code) {
            fprintf(stderr, "js: %s: cannot open file\n", argv[1]);
            free(abs);
            return 1;
        }
        filename = argv[1];
        free(abs);
        script_argc = argc - 2;
        script_argv = argv + 2;
    } else {
        code = read_stdin_all(&code_len);
        filename = "<stdin>";
    }

    JSRuntime *rt = JS_NewRuntime2(&WASI_MF, NULL);
    JS_SetMemoryLimit(rt, 48 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 1024 * 1024);
    JSContext *ctx = JS_NewContext(rt);
    install_globals(ctx, script_argc, script_argv);

    JS_SetModuleLoaderFunc(rt, resolve_module, load_module, NULL);
    if (interactive) {
        int status = repl(rt, ctx);
        JS_FreeContext(ctx);
        JS_FreeRuntime(rt);
        return status;
    }
    size_t n = strlen(filename);
    bool module = (n >= 4 && !strcmp(filename + n - 4, ".mjs")) || JS_DetectModule(code, code_len);
    char *abs = module ? resolve_path(filename) : NULL;
    JSValue val = JS_Eval(ctx, code, code_len, abs ? abs : filename, module ? JS_EVAL_TYPE_MODULE : JS_EVAL_TYPE_GLOBAL);
    free(abs);
    int exit_code = 0;
    if (JS_IsException(val)) {
        dump_error(ctx);
        exit_code = 1;
    }
    /* Drain microtask/Promise jobs deterministically */
    JSContext *job_ctx = NULL;
    for (;;) {
        int r = JS_ExecutePendingJob(rt, &job_ctx);
        if (r < 0) {
            dump_error(job_ctx);
            exit_code = 1;
            break;
        }
        if (r == 0) break;
    }

    if (module && exit_code == 0) {
        JSPromiseStateEnum state = JS_PromiseState(ctx, val);
        if (state == JS_PROMISE_REJECTED) {
            JS_Throw(ctx, JS_PromiseResult(ctx, val));
            dump_error(ctx);
            exit_code = 1;
        } else if (state == JS_PROMISE_PENDING) {
            fputs("js: pending top-level await\n", stderr);
            exit_code = 1;
        }
    }
    JS_FreeValue(ctx, val);
    free(code);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return exit_code;
}
