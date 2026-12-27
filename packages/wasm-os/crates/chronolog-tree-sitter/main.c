// SPDX-License-Identifier: MIT
// A WASI frontend for Tree-sitter, using the same parser for outlines,
// syntax checks, structural queries and byte-accurate source edits.
#include <tree_sitter/api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SOURCE_MAX (256 * 1024)
#define CAPTURE_MAX 2048
#define OUTPUT_MAX (1024 * 1024)
#define QUERY_MAX 16384

extern const TSLanguage *tree_sitter_python(void);
extern const TSLanguage *tree_sitter_rust(void);
extern const TSLanguage *tree_sitter_go(void);
extern const TSLanguage *tree_sitter_c(void);
extern const TSLanguage *tree_sitter_json(void);
extern const TSLanguage *tree_sitter_javascript(void);
extern const TSLanguage *tree_sitter_typescript(void);

typedef struct {
    const char *name;
    const char *extensions;
    const TSLanguage *(*grammar)(void);
    const char *outline;
} Language;

#define JS_QUERY "(function_declaration name: (_) @function) " \
    "(class_declaration name: (_) @class) (method_definition name: (_) @method) " \
    "(variable_declarator name: (identifier) @function value: (arrow_function)) "
/* The kernel keeps the directory; wasi-libc's getcwd has one of its own. */
__attribute__((import_module("wasi_ext"), import_name("proc_getcwd"))) extern int32_t ext_getcwd(char *path, size_t cap, uint32_t *len);

static const Language languages[] = {
    {"python", "|py|pyi|", tree_sitter_python,
        "(function_definition name: (_) @function) (class_definition name: (_) @class)"},
    {"rust", "|rs|", tree_sitter_rust,
        "(function_item name: (_) @function) (struct_item name: (_) @struct) "
        "(enum_item name: (_) @enum) (trait_item name: (_) @trait) "
        "(type_item name: (_) @type) (const_item name: (_) @const) "
        "(macro_definition name: (_) @macro) (mod_item name: (_) @module)"},
    {"go", "|go|", tree_sitter_go,
        "(function_declaration name: (_) @function) (type_spec name: (_) @type) "
        "(method_declaration name: (_) @method)"},
    {"c", "|c|h|", tree_sitter_c,
        "(function_declarator declarator: (identifier) @function) "
        "(struct_specifier name: (_) @struct body: (_)) (enum_specifier name: (_) @enum body: (_))"},
    {"json", "|json|", tree_sitter_json, "(pair key: (string (string_content) @key))"},
    {"javascript", "|js|mjs|cjs|jsx|", tree_sitter_javascript, JS_QUERY},
    {"typescript", "|ts|mts|cts|", tree_sitter_typescript,
        JS_QUERY "(interface_declaration name: (_) @interface) (type_alias_declaration name: (_) @type)"},
};

static int fail(const char *s) {
    fprintf(stderr, "tree-sitter: %s\n", s);
    return 2;
}

static const Language *language(const char *name, const char *file) {
    const char *ext = strrchr(file, '.');
    if (!name && !ext) return NULL;
    const char *key = name ? name : ext + 1;
    char suffix[24];
    if (strlen(key) > sizeof suffix - 3 || strchr(key, '|')) return NULL;
    snprintf(suffix, sizeof suffix, "|%s|", key);
    for (size_t i = 0; i < sizeof languages / sizeof *languages; ++i) {
        const Language *lang = languages + i;
        if (!strcmp(lang->name, key) || strstr(lang->extensions, suffix)) return lang;
    }
    return NULL;
}

static void quote(const char *s, uint32_t length) {
    putchar('"');
    for (uint32_t i = 0; i < length; ++i) {
        unsigned char ch = s[i];
        if (ch == '"' || ch == '\\') putchar('\\');
        if (ch < 32) printf("\\u%04x", ch);
        else putchar(ch);
    }
    putchar('"');
}

static void location(TSNode node) {
    TSPoint a = ts_node_start_point(node), b = ts_node_end_point(node);
    printf("\"startByte\":%u,\"endByte\":%u,\"start\":[%u,%u],\"end\":[%u,%u]",
        ts_node_start_byte(node), ts_node_end_byte(node), a.row, a.column, b.row, b.column);
}

static int diagnostics(TSNode root) {
    TSTreeCursor cursor = ts_tree_cursor_new(root);
    unsigned count = 0;
    putchar('[');
    for (;;) {
        TSNode node = ts_tree_cursor_current_node(&cursor);
        if (ts_node_is_error(node) || ts_node_is_missing(node)) {
            if (count++) putchar(',');
            printf("{\"missing\":%s,\"type\":", ts_node_is_missing(node) ? "true" : "false");
            const char *type = ts_node_type(node);
            quote(type, strlen(type));
            putchar(',');
            location(node);
            putchar('}');
            if (count == CAPTURE_MAX) break;
        }
        if (ts_node_has_error(node) && ts_tree_cursor_goto_first_child(&cursor)) continue;
        while (!ts_tree_cursor_goto_next_sibling(&cursor)) {
            if (!ts_tree_cursor_goto_parent(&cursor)) goto done;
        }
    }
done:
    ts_tree_cursor_delete(&cursor);
    puts("]");
    return ts_node_has_error(root) ? 1 : 0;
}

static int captures(const TSLanguage *lang, TSNode root, const char *source, uint32_t size,
                    const char *pattern, const char *filter, const char *replace) {
    uint32_t offset = 0;
    TSQueryError error;
    if (strlen(pattern) > QUERY_MAX) return fail("query exceeds 16 KiB");
    TSQuery *q = ts_query_new(lang, pattern, strlen(pattern), &offset, &error);
    if (!q) {
        fprintf(stderr, "tree-sitter: invalid query at byte %u (error %d)\n", offset, error);
        return 2;
    }
    int rc = 0;
    TSQueryCursor *cursor = NULL;
    if (!ts_query_capture_count(q) || (replace && ts_query_capture_count(q) != 1)) {
        rc = fail("use a named capture, or exactly one capture name for --replace");
        goto done;
    }
    for (uint32_t i = 0; i < ts_query_pattern_count(q); i++) {
        uint32_t count;
        ts_query_predicates_for_pattern(q, i, &count);
        if (count) {
            rc = fail("query predicates unsupported, use --where for exact text");
            goto done;
        }
    }
    cursor = ts_query_cursor_new();
    ts_query_cursor_set_match_limit(cursor, 256);
    ts_query_cursor_exec(cursor, q, root);
    TSQueryMatch match;
    uint32_t index, count = 0, previous = 0;
    TSQueryCapture found[CAPTURE_MAX];
    size_t total = replace ? size : 0, replacement_len = replace ? strlen(replace) : 0;
    size_t filter_len = filter ? strlen(filter) : 0;
    while (ts_query_cursor_next_capture(cursor, &match, &index)) {
        TSQueryCapture capture = match.captures[index];
        uint32_t start = ts_node_start_byte(capture.node), end = ts_node_end_byte(capture.node);
        if (filter && (filter_len != end - start || memcmp(source + start, filter, filter_len))) continue;
        if (replace && start < previous) {
            rc = fail("overlapping edits");
            goto done;
        }
        previous = end;
        total = replace ? total - (end - start) + replacement_len : total + (end - start);
        if (total > OUTPUT_MAX || count == CAPTURE_MAX) {
            rc = fail("capture or output limit exceeded");
            goto done;
        }
        found[count++] = capture;
    }
    if (ts_query_cursor_did_exceed_match_limit(cursor)) {
        rc = fail("query match limit exceeded");
        goto done;
    }
    // Validate the entire edit plan before emitting any replacement text.
    if (!replace) putchar('[');
    previous = 0;
    for (uint32_t i = 0; i < count; i++) {
        TSNode node = found[i].node;
        uint32_t start = ts_node_start_byte(node), end = ts_node_end_byte(node);
        if (replace) {
            fwrite(source + previous, 1, start - previous, stdout);
            fputs(replace, stdout);
            previous = end;
        } else {
            if (i) putchar(',');
            uint32_t n;
            const char *name = ts_query_capture_name_for_id(q, found[i].index, &n);
            fputs("{\"capture\":", stdout);
            quote(name, n);
            fputs(",\"type\":", stdout);
            const char *type = ts_node_type(node);
            quote(type, strlen(type));
            fputs(",\"text\":", stdout);
            quote(source + start, end - start);
            putchar(',');
            location(node);
            putchar('}');
        }
    }
    if (replace) fwrite(source + previous, 1, size - previous, stdout);
    else puts("]");
done:
    if (cursor) ts_query_cursor_delete(cursor);
    ts_query_delete(q);
    return rc;
}

int main(int argc, char **argv) {
    const char *usage = "tree-sitter outline|parse|check|query [PATTERN] [--lang LANG] [--where TEXT] [--replace TEXT] [FILE|-]";
    if (argc < 2) return fail(usage);
    const char *cmd = argv[1], *file = NULL, *name = NULL, *pattern = NULL, *filter = NULL, *replace = NULL;
    if (!strcmp(cmd, "--help") || !strcmp(cmd, "-h")) { puts(usage); return 0; }
    if (!strcmp(cmd, "--version") || !strcmp(cmd, "-V")) { puts("chronolog-tree-sitter 0.1.0"); return 0; }
    int query = !strcmp(cmd, "query");
    if (!query && strcmp(cmd, "outline") && strcmp(cmd, "parse") && strcmp(cmd, "check")) return fail(usage);
    for (int i = 2; i < argc; i++) {
        const char *arg = argv[i];
        if (!strcmp(arg, "--lang") && i + 1 < argc) name = argv[++i];
        else if (!strcmp(arg, "--where") && query && i + 1 < argc) filter = argv[++i];
        else if (!strcmp(arg, "--replace") && query && i + 1 < argc) replace = argv[++i];
        else if (arg[0] == '-' && arg[1]) return fail(usage);
        else if (query && !pattern) pattern = arg;
        else if (!file) file = arg;
        else return fail(usage);
    }
    if (query && !pattern) return fail(usage);
    if (!file) file = "-";
    const Language *spec = language(name, file);
    if (!spec) return fail("expected --lang python|rust|go|c|json|javascript|typescript or a recognized extension");
    FILE *input = stdin;
    if (strcmp(file, "-")) {
        char path[4096];
        if (*file != '/') {
            uint32_t n = 0;
            if (ext_getcwd(path, sizeof path, &n) || snprintf(path + n, sizeof path - n, "/%s", file) >= (int)(sizeof path - n))
                return fail("path too long");
            file = path;
        }
        input = fopen(file, "rb");
        if (!input) return fail("cannot open input");
    }
    char *source = malloc(SOURCE_MAX + 1);
    if (!source) return fail("cannot allocate source buffer");
    size_t size = fread(source, 1, SOURCE_MAX + 1, input);
    if (ferror(input) || size > SOURCE_MAX) return fail("unreadable source or size exceeds 256 KiB");
    if (input != stdin) fclose(input);
    const TSLanguage *lang = spec->grammar();
    TSParser *parser = ts_parser_new();
    if (!ts_parser_set_language(parser, lang)) return fail("incompatible grammar ABI");
    TSTree *tree = ts_parser_parse_string(parser, NULL, source, size);
    if (!tree) return fail("parse failed");
    TSNode root = ts_tree_root_node(tree);
    int rc;
    if (!strcmp(cmd, "check")) rc = diagnostics(root);
    else if (!strcmp(cmd, "parse")) {
        char *sexp = ts_node_string(root);
        if (!sexp) return fail("cannot print tree");
        puts(sexp);
        free(sexp);
        rc = ts_node_has_error(root) ? 1 : 0;
    } else if (replace && ts_node_has_error(root)) rc = fail("cannot rewrite invalid syntax");
    else rc = captures(lang, root, source, size, query ? pattern : spec->outline, filter, replace);
    ts_tree_delete(tree);
    ts_parser_delete(parser);
    free(source);
    return fflush(stdout) || ferror(stdout) ? 2 : rc;
}
