// SPDX-License-Identifier: MIT
// One in-memory database per invocation. File IO goes through WASI preopens.
#include <duckdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(__wasi__)
#define WORKSPACE "/mnt/"
#elif defined(CHRONOLOG_DUCKDB_NATIVE_TEST)
// The native fixture runner only executes its own SQL in a fresh directory.
#define WORKSPACE CHRONOLOG_DUCKDB_NATIVE_TEST
#else
#error Build the guest with a WASI toolchain
#endif

#define SQL_LIMIT (1024 * 1024)
#define CSV_LIMIT (4 * 1024 * 1024)

static char sql[SQL_LIMIT + 1];
static char csv[CSV_LIMIT];
static size_t used;

static int append(char ch) {
    if (used == sizeof csv) return 0;
    csv[used++] = ch;
    return 1;
}

// Preserve SQL NULL (unquoted empty) versus an empty string ("").
static int field(const char *s, size_t len) {
    if (!s || len > CSV_LIMIT || memchr(s, 0, len)) return 0;
    int quote = !len || memchr(s, ',', len) || memchr(s, '"', len) ||
        memchr(s, '\r', len) || memchr(s, '\n', len);
    if (quote && !append('"')) return 0;
    for (size_t i = 0; i < len; i++) {
        if (s[i] == '"' && !append('"')) return 0;
        if (!append(s[i])) return 0;
    }
    return !quote || append('"');
}

static int render_chunk(duckdb_data_chunk chunk, idx_t cols) {
    idx_t rows = duckdb_data_chunk_get_size(chunk);
    for (idx_t row = 0; row < rows; row++) {
        for (idx_t col = 0; col < cols; col++) {
            if (col && !append(',')) return 0;
            duckdb_vector vector = duckdb_data_chunk_get_vector(chunk, col);
            uint64_t *valid = duckdb_vector_get_validity(vector);
            if (valid && !duckdb_validity_row_is_valid(valid, row)) continue;
            duckdb_string_t *strings = duckdb_vector_get_data(vector);
            if (!field(duckdb_string_t_data(&strings[row]), duckdb_string_t_length(strings[row]))) return 0;
        }
        if (!append('\n')) return 0;
    }
    return 1;
}

static int render(duckdb_result *result, int header) {
    idx_t cols = duckdb_column_count(result);
    for (idx_t col = 0; col < cols; col++) {
        if (duckdb_column_type(result, col) != DUCKDB_TYPE_VARCHAR) return 0;
        if (!header) continue;
        const char *name = duckdb_column_name(result, col);
        if ((col && !append(',')) || !name || !field(name, strlen(name))) return 0;
    }
    if (header && !append('\n')) return 0;
    duckdb_data_chunk chunk;
    while ((chunk = duckdb_fetch_chunk(*result))) {
        int ok = render_chunk(chunk, cols);
        duckdb_destroy_data_chunk(&chunk);
        if (!ok) return 0;
    }
    // Reject oversized or malformed output before writing any rows.
    if (duckdb_result_error(result)) return 0;
    return fwrite(csv, 1, used, stdout) == used && fflush(stdout) == 0;
}

static int query(duckdb_connection conn, const char *text, int header) {
    duckdb_prepared_statement stmt = NULL;
    duckdb_result result = {0};
    // DuckDB's query() binds exactly one SELECT. Let DuckDB format nested and
    // numeric types. Fetch VARCHAR vectors with explicit lengths to detect NULs.
    int ok = duckdb_prepare(conn, "SELECT COLUMNS(*)::VARCHAR FROM query($1)", &stmt) == DuckDBSuccess &&
        duckdb_bind_varchar(stmt, 1, text) == DuckDBSuccess &&
        duckdb_execute_prepared(stmt, &result) == DuckDBSuccess;
    if (!ok) {
        const char *error = duckdb_result_error(&result);
        if (!error && stmt) error = duckdb_prepare_error(stmt);
        fprintf(stderr, "duckdb: %.4096s\n", error ? error : "query failed");
    } else if (!render(&result, header)) {
        fputs("duckdb: failed to encode or write CSV (4 MiB limit, no NULs)\n", stderr);
        ok = 0;
    }
    duckdb_destroy_result(&result);
    duckdb_destroy_prepare(&stmt);
    return ok;
}

static int usage(void) {
    fputs("usage: duckdb [-csv] [-noheader] [-c SQL]  (defaults to stdin)\n", stderr);
    return 2;
}

int main(int argc, char **argv) {
    const char *text = NULL;
    int header = 1;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "-csv")) continue;
        if (!strcmp(argv[i], "-noheader")) header = 0;
        else if (!strcmp(argv[i], "-c") && !text && i + 1 < argc) text = argv[++i];
        else if (!strcmp(argv[i], "--version") && argc == 2) {
            puts(duckdb_library_version());
            return 0;
        } else return usage();
    }
    if (!text) {
        size_t n = fread(sql, 1, sizeof sql, stdin);
        if (ferror(stdin) || n > SQL_LIMIT || memchr(sql, 0, n)) {
            fputs("duckdb: expected SQL text on stdin (1 MiB limit, no NULs)\n", stderr);
            return 2;
        }
        sql[n] = 0;
        text = sql;
    }
    if (!*text || strlen(text) > SQL_LIMIT) return usage();

    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    duckdb_config config = NULL;
    int status = 1;
    if (duckdb_create_config(&config) != DuckDBSuccess ||
        duckdb_set_config(config, "threads", "1") != DuckDBSuccess ||
        duckdb_set_config(config, "memory_limit", "128MiB") != DuckDBSuccess ||
        duckdb_set_config(config, "temp_directory", "") != DuckDBSuccess ||
        duckdb_set_config(config, "autoinstall_known_extensions", "false") != DuckDBSuccess ||
        duckdb_set_config(config, "autoload_known_extensions", "false") != DuckDBSuccess ||
        duckdb_open_ext(NULL, &db, config, NULL) != DuckDBSuccess ||
        duckdb_connect(db, &conn) != DuckDBSuccess ||
        duckdb_query(conn, "SET allowed_directories=['" WORKSPACE "'];"
            "SET enable_external_access=false;"
            "SET lock_configuration=true;", NULL) != DuckDBSuccess) {
        fputs("duckdb: cannot initialize the in-memory engine\n", stderr);
    } else if (query(conn, text, header)) {
        status = 0;
    }
    if (conn) duckdb_disconnect(&conn);
    if (db) duckdb_close(&db);
    if (config) duckdb_destroy_config(&config);
    return status;
}
