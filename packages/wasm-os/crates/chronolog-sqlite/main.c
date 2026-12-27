// SPDX-License-Identifier: MIT
// Single-command SQLite shell for wasi-proc-v3. Open one image in SQLite's
// memdb VFS, then replace its VFS file only after the entire script succeeds.
#include "sqlite3.h"
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>

#define IMAGE_LIMIT (8 * 1024 * 1024)
#define SQL_LIMIT (1024 * 1024)

// SQLite's built-in memdb delegates clock and randomness to the default
// VFS. Both come from the deterministic WASI host. File I/O stays in main.
static int no_open(sqlite3_vfs *v, const char *name, sqlite3_file *file, int flags, int *out) {
    file->pMethods = NULL;
    return SQLITE_CANTOPEN;
}
static int no_delete(sqlite3_vfs *v, const char *name, int sync) { return SQLITE_IOERR_DELETE; }
static int no_access(sqlite3_vfs *v, const char *name, int mode, int *exists) {
    *exists = 0;
    return SQLITE_OK;
}
static int copy_name(sqlite3_vfs *v, const char *name, int cap, char *dest) {
    if (strlen(name) >= (size_t)cap) return SQLITE_CANTOPEN;
    strcpy(dest, name);
    return SQLITE_OK;
}
static int random_bytes(sqlite3_vfs *v, int n, char *dest) {
    return __wasi_random_get((unsigned char *)dest, n) ? 0 : n;
}
static int no_sleep(sqlite3_vfs *v, int us) { return 0; }
static int current_ms(sqlite3_vfs *v, sqlite3_int64 *out) {
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now)) return SQLITE_ERROR;
    *out = 210866760000000LL + (sqlite3_int64)now.tv_sec * 1000 + now.tv_nsec / 1000000;
    return SQLITE_OK;
}
static int last_error(sqlite3_vfs *v, int n, char *msg) {
    if (n > 0) *msg = 0;
    return 0;
}
int sqlite3_os_init(void) {
    static sqlite3_vfs wasi = {
        .iVersion = 2, .szOsFile = sizeof(sqlite3_file), .mxPathname = 4096, .zName = "chronolog",
        .xOpen = no_open, .xDelete = no_delete, .xAccess = no_access, .xFullPathname = copy_name,
        .xRandomness = random_bytes, .xSleep = no_sleep, .xGetLastError = last_error,
        .xCurrentTimeInt64 = current_ms,
    };
    return sqlite3_vfs_register(&wasi, 1);
}
int sqlite3_os_end(void) { return SQLITE_OK; }

static int error(const char *message) {
    fprintf(stderr, "sqlite3: %s\n", message);
    return 1;
}

// The continuation host exposes descriptor stat, but not path stat.
static int image_stat(const char *path, struct stat *st, int interactive) {
    if (!interactive) return stat(path, st);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    int rc = fstat(fd, st);
    int saved_errno = errno;
    close(fd);
    errno = saved_errno;
    return rc;
}

static int load_image(sqlite3 *db, const char *path, int readonly, int interactive) {
    struct stat st;
    const char *suffixes[] = { "-journal", "-wal", "-shm" };
    for (size_t i = 0; i < 3; ++i) {
        char *sidecar = sqlite3_mprintf("%s%s", path, suffixes[i]);
        if (!sidecar) return error("cannot allocate journal name");
        int present = image_stat(sidecar, &st, interactive) == 0 || errno != ENOENT;
        sqlite3_free(sidecar);
        if (present) return error("database must be checkpointed without journal sidecars");
    }
    if (image_stat(path, &st, interactive)) {
        if (errno == ENOENT && !readonly) return 0;
        return error("cannot open database");
    }
    if (!S_ISREG(st.st_mode) || st.st_size < 0 || st.st_size > IMAGE_LIMIT)
        return error("expected a regular SQLite file of at most 8 MiB");
    if (st.st_size == 0) return 0;
    size_t size = (size_t)st.st_size;
    unsigned char *bytes = sqlite3_malloc64(size);
    if (!bytes) return error("cannot allocate database image");
    FILE *f = fopen(path, "rb");
    if (!f || fread(bytes, 1, size, f) != size) {
        if (f) fclose(f);
        sqlite3_free(bytes);
        return error("cannot read database");
    }
    fclose(f);
    if (size < 100 || memcmp(bytes, "SQLite format 3\0", 16) || bytes[18] != 1 || bytes[19] != 1) {
        sqlite3_free(bytes);
        return error("expected a standalone SQLite image in rollback journal mode");
    }
    unsigned flags = SQLITE_DESERIALIZE_FREEONCLOSE |
        (readonly ? SQLITE_DESERIALIZE_READONLY : SQLITE_DESERIALIZE_RESIZEABLE);
    int rc = sqlite3_deserialize(db, "main", bytes, size, size, flags);
    return rc == SQLITE_OK ? 0 : error(sqlite3_errstr(rc));
}

static int save_image(sqlite3 *db, const char *path, int interactive) {
    sqlite3_int64 length = -1;
    unsigned char *data = sqlite3_serialize(db, "main", &length, SQLITE_SERIALIZE_NOCOPY);
    int owned = data == NULL;
    if (owned) data = sqlite3_serialize(db, "main", &length, 0);
    if (length <= 0 || length > IMAGE_LIMIT || !data) {
        if (owned) sqlite3_free(data);
        return length == 0 ? 0 : error("database serialization failed or exceeds 8 MiB");
    }
    int failed;
    if (interactive) {
        // Resident WASI writes stay in the process overlay until clean exit.
        int fd = open(path, O_CREAT | O_TRUNC | O_WRONLY, 0600);
        failed = fd < 0;
        if (!failed) {
            ssize_t n = write(fd, data, (size_t)length);
            failed = close(fd) || n != length;
        }
    } else {
        char *tmp = sqlite3_mprintf("%s.chronolog-tmp", path);
        int fd = tmp ? open(tmp, O_CREAT | O_EXCL | O_WRONLY, 0600) : -1;
        failed = fd < 0;
        if (fd >= 0) {
            ssize_t n = write(fd, data, (size_t)length);
            failed = close(fd) || n != length || rename(tmp, path);
            if (failed) unlink(tmp);
        }
        sqlite3_free(tmp);
    }
    if (owned) sqlite3_free(data);
    return failed ? error("could not replace database image") : 0;
}

enum { LIST, CSV, JSON, BOX };
static int mode = LIST, headers = 0;
static const char *separator = "|";

static void quoted(const unsigned char *s, int len) {
    int csv = mode == CSV;
    int quotes = mode == JSON || (csv && (memchr(s, ',', len) || memchr(s, '"', len) ||
                                        memchr(s, '\r', len) || memchr(s, '\n', len)));
    if (!quotes) { fwrite(s, 1, len, stdout); return; }
    putchar('"');
    for (int i = 0; i < len; ++i) {
        unsigned char c = s[i];
        if (c == '"') fputs(csv ? "\"\"" : "\\\"", stdout);
        else if (!csv && c == '\\') fputs("\\\\", stdout);
        else if (!csv && c < 32) printf("\\u%04x", c);
        else putchar(c);
    }
    putchar('"');
}

static void row(sqlite3_stmt *stmt, int heading) {
    int count = sqlite3_column_count(stmt);
    if (mode == JSON) putchar('{');
    if (mode == BOX) fputs("│ ", stdout);
    for (int i = 0; i < count; ++i) {
        if (i) fputs(mode == LIST ? separator : mode == BOX ? " │ " : ",", stdout);
        if (heading || mode == JSON) {
            const unsigned char *name = (const unsigned char *)sqlite3_column_name(stmt, i);
            quoted(name, strlen((const char *)name));
            if (heading) continue;
            putchar(':');
        }
        int type = sqlite3_column_type(stmt, i);
        if (type == SQLITE_NULL) {
            if (mode == JSON) fputs("null", stdout);
        } else if (mode == JSON && type == SQLITE_BLOB) {
            const unsigned char *s = sqlite3_column_blob(stmt, i);
            int size = sqlite3_column_bytes(stmt, i);
            putchar('"');
            for (int n = 0; n < size; ++n) printf("%02x", s[n]);
            putchar('"');
        } else if (mode == JSON && (type == SQLITE_INTEGER || type == SQLITE_FLOAT)) {
            if (type == SQLITE_FLOAT && !isfinite(sqlite3_column_double(stmt, i))) fputs("null", stdout);
            else fputs((const char *)sqlite3_column_text(stmt, i), stdout);
        } else {
            const unsigned char *s = sqlite3_column_text(stmt, i);
            if (s) quoted(s, sqlite3_column_bytes(stmt, i));
        }
    }
    if (mode == JSON) putchar('}');
    else if (mode == BOX) puts(" │");
    else fputs(mode == CSV ? "\r\n" : "\n", stdout);
}

/* The forwarded writes mirror SQLite's transaction: `txn_start` is where the open transaction's
 * writes begin, and each open savepoint remembers where its writes begin, so ROLLBACK TO drops
 * exactly what SQLite drops, RELEASE keeps it, and a transaction SQLite rolls back (a ROLLBACK
 * statement, or an error such as INSERT OR ROLLBACK or RAISE(ROLLBACK)) forwards nothing. */
#define SAVEPOINT_MAX 64
#define SAVEPOINT_NAME 128

typedef struct {
    char name[SAVEPOINT_NAME];
    size_t offset;
} Savepoint;

typedef struct {
    char *buf;
    size_t len;
    size_t cap;
    size_t txn_start;
    Savepoint savepoints[SAVEPOINT_MAX];
    int depth;
} SqlBuf;

enum { TX_OTHER, TX_SAVEPOINT, TX_RELEASE, TX_ROLLBACK, TX_ROLLBACK_TO, TX_BAD_NAME };

static size_t sql_skip(const char *s, size_t i, size_t n) {
    while (i < n) {
        if (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n' || s[i] == '\f' || s[i] == '\v') { ++i; continue; }
        if (i + 1 < n && s[i] == '-' && s[i + 1] == '-') {
            i += 2;
            while (i < n && s[i] != '\n') ++i;
            continue;
        }
        if (i + 1 < n && s[i] == '/' && s[i + 1] == '*') {
            i += 2;
            while (i + 1 < n && !(s[i] == '*' && s[i + 1] == '/')) ++i;
            i = i + 1 < n ? i + 2 : n;
            continue;
        }
        break;
    }
    return i;
}

static int sql_ident_char(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$' ||
        (unsigned char)c >= 0x80;
}

static char sql_lower(char c) { return c >= 'A' && c <= 'Z' ? (char)(c - 'A' + 'a') : c; }

/* Match keyword `kw` (lowercase) at the next token; on a match move `*i` past it. */
static int sql_keyword(const char *s, size_t *i, size_t n, const char *kw) {
    size_t at = sql_skip(s, *i, n), k = 0;
    while (kw[k]) {
        if (at + k >= n || sql_lower(s[at + k]) != kw[k]) return 0;
        ++k;
    }
    if (at + k < n && sql_ident_char(s[at + k])) return 0;
    *i = at + k;
    return 1;
}

/* Read a savepoint name (bare or quoted with "", [], `` or ''), ASCII-lowercased as SQLite compares
 * them. Returns 0 for no name and -1 for a name too long to track. */
static int sql_name(const char *s, size_t *i, size_t n, char *out) {
    size_t at = sql_skip(s, *i, n), len = 0;
    if (at >= n) return 0;
    char open = s[at], close = open == '[' ? ']' : open;
    if (open == '"' || open == '[' || open == '`' || open == '\'') {
        ++at;
        for (;;) {
            if (at >= n) return 0;
            if (s[at] == close) {
                if (close != ']' && at + 1 < n && s[at + 1] == close) ++at;
                else break;
            }
            if (len + 1 >= SAVEPOINT_NAME) return -1;
            out[len++] = sql_lower(s[at++]);
        }
        ++at;
    } else {
        while (at < n && sql_ident_char(s[at])) {
            if (len + 1 >= SAVEPOINT_NAME) return -1;
            out[len++] = sql_lower(s[at++]);
        }
        if (len == 0) return 0;
    }
    out[len] = 0;
    *i = at;
    return 1;
}

/* What a statement does to the transaction: SAVEPOINT, RELEASE, ROLLBACK or ROLLBACK TO (`name`). */
static int sql_tx_kind(const char *s, size_t n, char *name) {
    size_t i = 0;
    int got;
    if (sql_keyword(s, &i, n, "savepoint")) {
        got = sql_name(s, &i, n, name);
        return got < 0 ? TX_BAD_NAME : got ? TX_SAVEPOINT : TX_OTHER;
    }
    if (sql_keyword(s, &i, n, "release")) {
        sql_keyword(s, &i, n, "savepoint");
        got = sql_name(s, &i, n, name);
        return got < 0 ? TX_BAD_NAME : got ? TX_RELEASE : TX_OTHER;
    }
    if (sql_keyword(s, &i, n, "rollback")) {
        sql_keyword(s, &i, n, "transaction");
        if (!sql_keyword(s, &i, n, "to")) return TX_ROLLBACK;
        sql_keyword(s, &i, n, "savepoint");
        got = sql_name(s, &i, n, name);
        return got < 0 ? TX_BAD_NAME : got ? TX_ROLLBACK_TO : TX_OTHER;
    }
    return TX_OTHER;
}

/* The innermost open savepoint called `name`, or -1. */
static int savepoint_find(const SqlBuf *b, const char *name) {
    for (int k = b->depth - 1; k >= 0; --k) if (!strcmp(b->savepoints[k].name, name)) return k;
    return -1;
}

static void sqlbuf_truncate(SqlBuf *b, size_t len, int *changed) {
    b->len = len;
    if (b->buf) b->buf[len] = 0;
    if (len == 0) *changed = 0;
}

/* SQLite rolled the open transaction back: none of its writes are forwarded. */
static void sqlbuf_discard_txn(SqlBuf *b, int *changed) {
    sqlbuf_truncate(b, b->txn_start, changed);
    b->depth = 0;
}

/* Bring the forwarded writes in line with the transaction after a statement ran (`ok`) or failed. */
static void sqlbuf_track(SqlBuf *b, int was_auto, int now_auto, int ok, int kind, const char *name, size_t before, int *changed) {
    if (!was_auto && now_auto && (!ok || kind == TX_ROLLBACK)) { sqlbuf_discard_txn(b, changed); return; }
    if (now_auto) { b->depth = 0; return; }
    if (!ok) return;
    if (kind == TX_SAVEPOINT) {
        strcpy(b->savepoints[b->depth].name, name);
        b->savepoints[b->depth++].offset = before;
        return;
    }
    int k = kind == TX_RELEASE || kind == TX_ROLLBACK_TO ? savepoint_find(b, name) : -1;
    if (k < 0) return;
    if (kind == TX_RELEASE) { b->depth = k; return; }
    /* ROLLBACK TO keeps the savepoint itself open */
    sqlbuf_truncate(b, b->savepoints[k].offset, changed);
    b->depth = k + 1;
}

static int sqlbuf_append(SqlBuf *b, const char *s, size_t n) {
    while (n > 0 && (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n')) { ++s; --n; }
    while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' || s[n - 1] == '\r' || s[n - 1] == '\n')) --n;
    if (n == 0) return 0;
    int need_semi = s[n - 1] != ';';
    size_t add = n + (need_semi ? 2 : 1);
    if (b->len + add > SQL_LIMIT) return error("oversized SQL batch for Chronolog DB");
    if (b->len + add + 1 > b->cap) {
        size_t next = b->cap ? b->cap * 2 : 4096;
        while (next < b->len + add + 1) next *= 2;
        char *p = realloc(b->buf, next);
        if (!p) return error("cannot allocate SQL buffer");
        b->buf = p;
        b->cap = next;
    }
    memcpy(b->buf + b->len, s, n);
    b->len += n;
    if (need_semi) b->buf[b->len++] = ';';
    b->buf[b->len++] = '\n';
    b->buf[b->len] = 0;
    return 0;
}

static char *chronolog_db_exec_path(const char *path) {
    if (!path || strncmp(path, "/db/", 4) != 0) return NULL;
    const char *name = path + 4;
    if (!strcmp(name, "main.sqlite")) return sqlite3_mprintf("/db/exec");
    size_t n = strlen(name);
    if (n > 7 && !strcmp(name + n - 7, ".sqlite") && !strchr(name, '/')) {
        return sqlite3_mprintf("/db/%.*s/exec", (int)(n - 7), name);
    }
    return NULL;
}

static int flush_chronolog_sql(const char *exec_path, SqlBuf *forward) {
    if (!exec_path || !forward || forward->len == 0) return 0;
    int fd = open(exec_path, O_WRONLY | O_TRUNC);
    if (fd < 0) return error("cannot open Chronolog DB control file (write permission required)");
    size_t off = 0;
    while (off < forward->len) {
        ssize_t n = write(fd, forward->buf + off, forward->len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return error("cannot write SQL to Chronolog DB control file");
        }
        off += (size_t)n;
    }
    if (close(fd) != 0) return error("cannot commit SQL to Chronolog DB (write permission required)");
    forward->len = 0;
    return 0;
}

static int run(sqlite3 *db, const char *sql, int readonly, int *changed, int interactive, SqlBuf *forward) {
    if (!strcmp(sql, ".tables"))
        sql = "SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name";
    else if (!strcmp(sql, ".schema"))
        sql = "SELECT sql||';' FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid";
    while (*sql) {
        sqlite3_stmt *stmt = NULL;
        const char *stmt_start = sql;
        const char *tail;
        int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, &tail);
        if (rc != SQLITE_OK) return error(sqlite3_errmsg(db));
        sql = tail;
        if (!stmt) continue;
        int was_auto = sqlite3_get_autocommit(db);
        int is_write = !sqlite3_stmt_readonly(stmt);
        char name[SAVEPOINT_NAME];
        size_t stmt_len = (size_t)(tail - stmt_start);
        int kind = forward ? sql_tx_kind(stmt_start, stmt_len, name) : TX_OTHER;
        if (kind == TX_BAD_NAME) { sqlite3_finalize(stmt); return error("savepoint name too long for Chronolog DB"); }
        if (kind == TX_SAVEPOINT && forward->depth == SAVEPOINT_MAX) {
            sqlite3_finalize(stmt);
            return error("savepoints nested too deep for Chronolog DB");
        }
        if (is_write) {
            if (readonly) { sqlite3_finalize(stmt); return error("read-only database"); }
            *changed = 1;
        }
        int first = 1;
        int result = sqlite3_column_count(stmt) != 0;
        if (result && mode == JSON) putchar('[');
        if (result && mode != JSON && headers) row(stmt, 1);
        while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
            if (!first && mode == JSON) putchar(',');
            row(stmt, 0);
            first = 0;
            if (ferror(stdout)) { sqlite3_finalize(stmt); return error("cannot write output"); }
        }
        if (result && mode == JSON) puts("]");
        sqlite3_finalize(stmt);
        int now_auto = sqlite3_get_autocommit(db);
        if (rc != SQLITE_DONE) {
            /* An error may have rolled the whole transaction back (INSERT OR ROLLBACK, RAISE(ROLLBACK)) */
            if (forward) sqlbuf_track(forward, was_auto, now_auto, 0, kind, name, forward->len, changed);
            return error(sqlite3_errmsg(db));
        }
        if (forward) {
            size_t before = forward->len;
            if (was_auto && !now_auto) { forward->txn_start = before; forward->depth = 0; }
            if (is_write && sqlbuf_append(forward, stmt_start, stmt_len)) return 1;
            sqlbuf_track(forward, was_auto, now_auto, 1, kind, name, before, changed);
        }
    }
    if (!interactive && !sqlite3_get_autocommit(db)) return error("uncommitted transaction at end of input");
    return fflush(stdout) ? error("cannot flush output") : 0;
}

/* The kernel keeps the directory; wasi-libc's getcwd has one of its own. */
__attribute__((import_module("wasi_ext"), import_name("proc_getcwd"))) extern int32_t ext_getcwd(char *path, size_t cap, uint32_t *len);
static char *database_path(const char *name) {
    char cwd[4097];
    uint32_t n = 0;
    if (name[0] == '/') return sqlite3_mprintf("%s", name);
    return ext_getcwd(cwd, sizeof cwd, &n) ? NULL : sqlite3_mprintf("%.*s/%s", (int)n, cwd, name);
}

static ssize_t read_key(char *c) {
    ssize_t n;
    do {
        n = read(STDIN_FILENO, c, 1);
    } while (n < 0 && (errno == EAGAIN || errno == EINTR));
    return n;
}

static int repl(sqlite3 *db, const char *path, const char *exec_path, int readonly, int *changed, SqlBuf *forward) {
    char *sql = malloc(SQL_LIMIT + 1);
    if (!sql) return error("cannot allocate SQL input");
    size_t length = 0;
    int failed = 0;
    for (;;) {
        fputs(length ? "   ...> " : "sqlite> ", stdout);
        fflush(stdout);
        char c;
        ssize_t n;
        size_t start = length;
        int invalid = 0;
        while ((n = read_key(&c)) == 1) {
            if (length == SQL_LIMIT || c == 0) invalid = 1;
            if (!invalid) sql[length++] = c;
            if (c == '\n') break;
        }
        if (n < 0) { failed = error("cannot read stdin"); break; }
        if (invalid) {
            error("invalid or oversized SQL");
            length = 0;
        } else {
            sql[length] = 0;
            if (start == 0 && sql[0] == '.') {
                while (length && strchr(" \t\n\r", sql[length-1])) sql[--length] = 0;
                if (!strcmp(sql, ".quit")) break;
                if (!strcmp(sql, ".tables") || !strcmp(sql, ".schema")) {
                    run(db, sql, readonly, changed, 1, forward);
                } else if (!strncmp(sql, ".mode ", 6)) {
                    const char *value = sql + 6;
                    if (!strcmp(value, "list")) mode = LIST;
                    else if (!strcmp(value, "csv")) mode = CSV;
                    else if (!strcmp(value, "json")) mode = JSON;
                    else if (!strcmp(value, "box")) mode = BOX;
                    else error("expected .mode list|csv|json|box");
                } else if (!strcmp(sql, ".headers on")) headers = 1;
                else if (!strcmp(sql, ".headers off")) headers = 0;
                else if (!strcmp(sql, ".save") || !strncmp(sql, ".save ", 6)) {
                    char *dest = sql[5] ? database_path(sql + 6) : NULL;
                    const char *target = sql[5] ? dest : path;
                    if (!target) error("expected a database path");
                    else if (readonly) error("read-only database");
                    else if (!sqlite3_get_autocommit(db)) error("uncommitted transaction");
                    else if (!sql[5] && exec_path) {
                        if (flush_chronolog_sql(exec_path, forward) == 0) *changed = 0;
                    }
                    else save_image(db, target, 1);
                    sqlite3_free(dest);
                } else error("unknown command");
                length = 0;
            } else if (sql[strspn(sql, " \t\r\n")] == 0) {
                length = 0;
            } else if (sqlite3_complete(sql)) {
                run(db, sql, readonly, changed, 1, forward);
                length = 0;
            }
        }
        if (n == 0) {
            if (length) failed = error("incomplete SQL statement");
            break;
        }
    }
    if (!failed && !sqlite3_get_autocommit(db)) failed = error("uncommitted transaction at end of input");
    free(sql);
    return failed;
}

int main(int argc, char **argv) {
    int readonly = 0, interactive = 0, i = 1;
    for (; i < argc && argv[i][0] == '-'; ++i) {
        const char *flag = argv[i];
        if (!strcmp(flag, "--")) { ++i; break; }
        if (!strcmp(flag, "-version") || !strcmp(flag, "--version")) { puts(sqlite3_libversion()); return 0; }
        if (!strcmp(flag, "-json")) mode = JSON;
        else if (!strcmp(flag, "-csv")) mode = CSV;
        else if (!strcmp(flag, "-list")) mode = LIST;
        else if (!strcmp(flag, "-header") || !strcmp(flag, "-headers")) headers = 1;
        else if (!strcmp(flag, "-i")) interactive = 1;
        else if (!strcmp(flag, "-readonly")) readonly = 1;
        else if (!strcmp(flag, "-separator") && i + 1 < argc) separator = argv[++i];
        else if (strcmp(flag, "-batch") && strcmp(flag, "-bail")) return error("unsupported option");
    }
    if (argc - i > 2) return error("usage: sqlite3 [-readonly] [-json|-csv|-list] [-header] [file [sql]]");
    const char *name = i < argc ? argv[i++] : ":memory:";
    const char *sql = i < argc ? argv[i] : NULL;
    char *input = NULL;
    if (!sql && !interactive) {
        input = malloc(SQL_LIMIT + 1);
        if (!input) return error("cannot allocate SQL input");
        size_t n = fread(input, 1, SQL_LIMIT + 1, stdin);
        if (n > SQL_LIMIT || ferror(stdin) || memchr(input, 0, n)) return error("invalid or oversized SQL");
        while (n && (input[n-1] == '\n' || input[n-1] == '\r')) --n;
        input[n] = 0;
        sql = input;
    }
    sqlite3_config(SQLITE_CONFIG_MEMDB_MAXSIZE, (sqlite3_int64)IMAGE_LIMIT);
    sqlite3 *db = NULL;
    if (sqlite3_open(":memory:", &db) != SQLITE_OK) return error("SQLite initialization failed");
    char *path = NULL;
    if (strcmp(name, ":memory:")) {
        path = database_path(name);
        if (!path) return error("invalid path");
    }
    int changed = 0;
    char *exec_path = chronolog_db_exec_path(path);
    SqlBuf forward = { 0 };
    SqlBuf *fwd = exec_path ? &forward : NULL;
    int failed = path && load_image(db, path, readonly, interactive);
    sqlite3_limit(db, SQLITE_LIMIT_ATTACHED, 0);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
    if (!failed && sql) failed = run(db, sql, readonly, &changed, interactive, fwd);
    if (!failed && interactive) failed = repl(db, path, exec_path, readonly, &changed, fwd);
    if (!failed && path && changed) {
        if (exec_path) failed = flush_chronolog_sql(exec_path, fwd);
        else failed = save_image(db, path, interactive);
    }
    sqlite3_close(db);
    sqlite3_free(exec_path);
    sqlite3_free(path);
    free(forward.buf);
    free(input);
    return failed;
}
