# --- QuickJS: a script's text is kept once, and a function of a compiled form is read when it is first used.
# Every function had a copy of its own text (nested ones were copied again for each function around them), in memory and in the compiled form;
# and reading a compiled form made all of its functions and names, of which a program uses a few in a hundred.
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,('typedef struct JSFunctionBytecode {\n','''/* What the functions of one script share: its text, and the compiled form that they are read from, if they were */
typedef struct JSCode JSCode;
static void js_free_code(JSRuntime *rt, JSCode *code);
static const char *js_code_text(JSCode *code, uint32_t pos, uint32_t len);

typedef struct JSFunctionBytecode {
'''),('''    /* XXX: 4 bits available */
    uint8_t *byte_code_buf; /* (self pointer) */
''','''    uint8_t is_read : 1; /* from a compiled form. Without byte_code_buf: not yet, see js_read_function() */
    /* XXX: 3 bits available */
    uint8_t *byte_code_buf; /* (self pointer) */
'''),('''    int source_len;
    int pc2line_len;
    uint8_t *pc2line_buf;
    char *source;
} JSFunctionBytecode;
''','''    uint32_t source_pos; /* the function's text, in that of `code` */
    int source_len;
    int pc2line_len;
    uint8_t *pc2line_buf; /* in the compiled form if is_read */
    JSCode *code;
    uint32_t code_pos; /* where the compiled form has the function */
    void *body; /* what the self pointers point into if the function was read later than it was made */
} JSFunctionBytecode;

static int js_read_function(JSContext *ctx, JSFunctionBytecode *b);
'''),('    js_func_size += b->source_len + 1;\n',''),
('''    char *source;  /* raw source, utf-8 encoded */
    int source_len;
''','''    JSCode *code;
    uint32_t source_pos;
    int source_len;
'''),
('''    const uint8_t *mark; // first token character, invariant: eol < mark
''','''    const uint8_t *mark; // first token character, invariant: eol < mark
    JSCode *code; /* has the text; NULL before the first function */
'''),
('''static int js_parse_expect(JSParseState *s, int tok)
''','''static __exception int js_set_source(JSParseState *s, JSFunctionDef *fd, const uint8_t *start, const uint8_t *end);

static int js_parse_expect(JSParseState *s, int tok)
'''),
('''    js_free(ctx, ctor_fd->source);
    ctor_fd->source_len = s->buf_ptr - class_start_ptr;
    ctor_fd->source = js_strndup(ctx, (const char *)class_start_ptr, ctor_fd->source_len);
    if (!ctor_fd->source)
        goto fail;
''','''    if (js_set_source(s, ctor_fd, class_start_ptr, s->buf_ptr))
        goto fail;
'''),
('''            fd->source_len = s->last_ptr - ptr;
            fd->source = js_strndup(ctx, (const char *)ptr, fd->source_len);
            if (!fd->source)
                goto fail;
''','''            if (js_set_source(s, fd, ptr, s->last_ptr))
                goto fail;
'''),
('''        fd->source_len = s->buf_ptr - ptr;
        fd->source = js_strndup(ctx, (const char *)ptr, fd->source_len);
        if (!fd->source)
            goto fail;
''','''        if (js_set_source(s, fd, ptr, s->buf_ptr))
            goto fail;
'''),
('    js_free(ctx, fd->source);\n','    js_free_code(ctx->rt, fd->code);\n'),
('    print_lines(b->source, 0, 1);\n',''),
('                   b->source, b->line_num, NULL, b, 0);','                   NULL, b->line_num, NULL, b, 0);'),
('fd->cpool, fd->cpool_count, fd->source, fd->line_num,','fd->cpool, fd->cpool_count, NULL, fd->line_num,'),
('''    b->source = fd->source;
    b->source_len = fd->source_len;
''','''    b->code = fd->code;
    b->source_pos = fd->source_pos;
    b->source_len = fd->source_len;
'''),
# Freed in two steps, for one of which a function that could not be read is still there afterwards
('''static void free_function_bytecode(JSRuntime *rt, JSFunctionBytecode *b)
{
    int i;
''','''static void clear_function_bytecode(JSRuntime *rt, JSFunctionBytecode *b)
{
    int i;
'''),
('''        JS_FreeAtomRT(rt, cv->var_name);
    }
    if (b->realm)
        JS_FreeContext(b->realm);

    JS_FreeAtomRT(rt, b->func_name);
    JS_FreeAtomRT(rt, b->filename);
    js_free_rt(rt, b->pc2line_buf);
    js_free_rt(rt, b->source);
''','''        JS_FreeAtomRT(rt, cv->var_name);
    }
    JS_FreeAtomRT(rt, b->func_name);
    JS_FreeAtomRT(rt, b->filename);
    if (!b->is_read)
        js_free_rt(rt, b->pc2line_buf);
    js_free_rt(rt, b->body);
    b->byte_code_buf = b->pc2line_buf = NULL;
    b->vardefs = NULL;
    b->body = NULL;
    b->cpool_count = 0;
    b->func_name = b->filename = JS_ATOM_NULL;
    /* closure_var_count stays: in a cycle the closures are freed after their function, and each has to give back as many variables */
}

static void free_function_bytecode(JSRuntime *rt, JSFunctionBytecode *b)
{
    clear_function_bytecode(rt, b);
    if (b->realm)
        JS_FreeContext(b->realm);
    js_free_code(rt, b->code);
'''),
# --- a closure is what a function is first needed for
('''    p->u.func.home_object = NULL;
    p->u.func.var_refs = NULL;
    if (b->closure_var_count) {
        var_refs = js_mallocz(ctx, sizeof(var_refs[0]) * b->closure_var_count);
        if (!var_refs)
            goto fail;
        p->u.func.var_refs = var_refs;
        for(i = 0; i < b->closure_var_count; i++) {
            JSClosureVar *cv = &b->closure_var[i];
            JSVarRef *var_ref;
            switch(cv->closure_type) {
            case JS_CLOSURE_LOCAL:
                /* reuse''','''    p->u.func.home_object = NULL;
    p->u.func.var_refs = NULL;
    if (unlikely(!b->byte_code_buf) && js_read_function(ctx, b))
        goto fail;
    if (b->closure_var_count) {
        var_refs = js_mallocz(ctx, sizeof(var_refs[0]) * b->closure_var_count);
        if (!var_refs)
            goto fail;
        p->u.func.var_refs = var_refs;
        for(i = 0; i < b->closure_var_count; i++) {
            JSClosureVar *cv = &b->closure_var[i];
            JSVarRef *var_ref;
            switch(cv->closure_type) {
            case JS_CLOSURE_LOCAL:
                /* reuse'''),
('''    b = JS_VALUE_GET_PTR(bfunc);
    func_obj = JS_NewObjectClass(ctx, func_kind_to_class_id[b->func_kind]);
''','''    b = JS_VALUE_GET_PTR(bfunc);
    if (unlikely(!b->byte_code_buf) && js_read_function(ctx, b)) {
        JS_FreeValue(ctx, bfunc);
        return JS_EXCEPTION;
    }
    func_obj = JS_NewObjectClass(ctx, func_kind_to_class_id[b->func_kind]);
'''),
('''        /* `b->source` must be pure ASCII or UTF-8 encoded */
        if (b->source)
            return JS_NewStringLen(ctx, b->source, b->source_len);
''','''        const char *text = b->code && b->source_len ? js_code_text(b->code, b->source_pos, b->source_len) : NULL;
        if (text)
            return JS_NewStringLen(ctx, text, b->source_len);
'''),
# --- the compiled form: a function has its size before it, the names a table of where they are
('#define BC_VERSION 30\n','#define BC_VERSION 128\n'),
('''    uint32_t flags;
    int idx, i;

    bc_put_u8(s, BC_TAG_FUNCTION_BYTECODE);
    flags = idx = 0;
''','''    uint32_t flags;
    int idx, i;
    size_t start;

    if (!b->byte_code_buf && js_read_function(s->ctx, b))
        return -1;
    bc_put_u8(s, BC_TAG_FUNCTION_BYTECODE);
    start = s->dbuf.size;
    bc_put_u32(s, 0);
    flags = idx = 0;
'''),
('''        if (s->allow_source && b->source) {
            bc_put_leb128(s, b->source_len);
            dbuf_put(&s->dbuf, b->source, b->source_len);
        } else {
            bc_put_leb128(s, 0);
        }
    }
    return 0;
''','''        /* the text is not in the compiled form: who reads it has it */
        bc_put_leb128(s, b->source_pos);
        bc_put_leb128(s, s->allow_source && b->code ? b->source_len : 0);
    }
    if (dbuf_error(&s->dbuf)) {
        JS_ThrowOutOfMemory(s->ctx);
        goto fail;
    }
    put_u32(s->dbuf.buf + start, s->dbuf.size - start - 4);
    return 0;
'''),
('''    bc_put_leb128(s, s->idx_to_atom_count);
    for(i = 0; i < s->idx_to_atom_count; i++) {
        JSAtom atom = s->idx_to_atom[i];
''','''    bc_put_leb128(s, s->idx_to_atom_count);
    size_t table = s->dbuf.size;
    for(i = 0; i <= s->idx_to_atom_count; i++)
        bc_put_u32(s, 0);
    for(i = 0; i < s->idx_to_atom_count; i++) {
        JSAtom atom = s->idx_to_atom[i];
        if (dbuf_error(&s->dbuf))
            break;
        put_u32(s->dbuf.buf + table + 4 * i, s->dbuf.size);
'''),
('''    /* XXX: should check for OOM in above phase */
''','''    if (dbuf_error(&s->dbuf)) {
        dbuf_free(&s->dbuf);
        js_dbuf_init(s->ctx, &s->dbuf);
        JS_ThrowOutOfMemory(s->ctx);
        goto fail;
    }
    put_u32(s->dbuf.buf + table + 4 * s->idx_to_atom_count, s->dbuf.size);
'''),
('''    JSAtom *idx_to_atom;
    int error_state;
    bool allow_sab;
''','''    JSAtom *idx_to_atom;
    const uint8_t *atom_table; /* where each name is */
    JSCode *code; /* NULL: everything is read at once */
    int error_state;
    bool allow_sab;
'''),
('''static int bc_idx_to_atom(BCReaderState *s, JSAtom *patom, uint32_t idx)
{
    JSAtom atom;
''','''static JSAtom bc_read_atom(BCReaderState *s);

static int bc_idx_to_atom(BCReaderState *s, JSAtom *patom, uint32_t idx)
{
    JSAtom atom;
'''),
('''        atom = JS_DupAtom(s->ctx, s->idx_to_atom[idx]);
    }
    *patom = atom;
''','''        if (s->idx_to_atom[idx] == JS_ATOM_NULL) {
            const uint8_t *ptr = s->ptr;
            s->ptr = s->buf_start + get_u32(s->atom_table + 4 * idx);
            atom = bc_read_atom(s);
            s->ptr = ptr;
            if (atom == JS_ATOM_NULL) {
                *patom = JS_ATOM_NULL;
                return s->error_state = -1;
            }
            s->idx_to_atom[idx] = atom;
        }
        atom = JS_DupAtom(s->ctx, s->idx_to_atom[idx]);
    }
    *patom = atom;
'''),
('''static int JS_ReadFunctionBytecode(BCReaderState *s, JSFunctionBytecode *b,
                                   int byte_code_offset, uint32_t bc_len)
{
    uint8_t *bc_buf;
''','''static int JS_ReadFunctionBytecode(BCReaderState *s, JSFunctionBytecode *b,
                                   uint8_t *bc_buf, uint32_t bc_len)
{
'''),
('    bc_buf = (uint8_t*)b + byte_code_offset;\n',''),
('''static JSValue JS_ReadFunctionTag(BCReaderState *s)
{
''','''/* A function that is read when it is first used */
static JSValue js_new_unread_function(BCReaderState *s, uint32_t size)
{
    JSContext *ctx = s->ctx;
    JSFunctionBytecode *b;

    if (s->buf_end - s->ptr < size) {
        bc_read_error_end(s);
        return JS_EXCEPTION;
    }
    b = js_mallocz(ctx, sizeof(*b));
    if (!b)
        return JS_EXCEPTION;
    JS_REF_COUNT(b) = 1;
    b->is_read = 1;
    b->realm = JS_DupContext(ctx);
    b->code = s->code;
    s->code->ref_count++;
    b->code_pos = s->ptr - s->buf_start;
    s->ptr += size;
    add_gc_object(ctx->rt, &b->header, JS_GC_OBJ_TYPE_FUNCTION_BYTECODE);
    return JS_MKPTR(JS_TAG_FUNCTION_BYTECODE, b);
}

/* `into`: the function that js_new_unread_function() made for it, or NULL */
static JSValue JS_ReadFunctionTag(BCReaderState *s, JSFunctionBytecode *into)
{
'''),
('''    b = js_mallocz(ctx, function_size);
    if (!b)
        goto fail;

    memcpy(b, &bc, sizeof(*b));
    bc.func_name = JS_ATOM_NULL;
    JS_REF_COUNT(b) = 1;
    if (local_count != 0) {
        b->vardefs = (void *)((uint8_t*)b + vardefs_offset);
    }
    if (b->closure_var_count != 0) {
        b->closure_var = (void *)((uint8_t*)b + closure_var_offset);
    }
    if (b->cpool_count != 0) {
        b->cpool = (void *)((uint8_t*)b + cpool_offset);
    }

    add_gc_object(ctx->rt, &b->header, JS_GC_OBJ_TYPE_FUNCTION_BYTECODE);

    obj = JS_MKPTR(JS_TAG_FUNCTION_BYTECODE, b);
''','''    bc.is_read = s->code != NULL;
    if (into) {
        self = js_mallocz(ctx, function_size - cpool_offset + 1);
        if (!self)
            goto fail;
        b = into;
        bc.header = b->header;
        bc.realm = b->realm;
        bc.code = b->code;
        bc.code_pos = b->code_pos;
        bc.body = self;
        *b = bc;
        self -= cpool_offset;
    } else {
        b = js_mallocz(ctx, function_size);
        if (!b)
            goto fail;
        memcpy(b, &bc, sizeof(*b));
        self = (uint8_t *)b;
        JS_REF_COUNT(b) = 1;
        if (s->code) {
            b->code = s->code;
            s->code->ref_count++;
        }
    }
    bc.func_name = JS_ATOM_NULL;
    if (local_count != 0) {
        b->vardefs = (void *)(self + vardefs_offset);
    }
    if (b->closure_var_count != 0) {
        b->closure_var = (void *)(self + closure_var_offset);
    }
    if (b->cpool_count != 0) {
        b->cpool = (void *)(self + cpool_offset);
    }

    if (!into) {
        add_gc_object(ctx->rt, &b->header, JS_GC_OBJ_TYPE_FUNCTION_BYTECODE);
        obj = JS_MKPTR(JS_TAG_FUNCTION_BYTECODE, b);
    }
'''),
('''            JSValue val;
            val = JS_ReadObjectRec(s);
            if (JS_IsException(val))
                goto fail;
            b->cpool[i] = val;
''','''            JSValue val;
            if (s->code && s->buf_end - s->ptr >= 5 && *s->ptr == BC_TAG_FUNCTION_BYTECODE) {
                uint32_t size = get_u32(s->ptr + 1);
                s->ptr += 5;
                val = js_new_unread_function(s, size);
            } else {
                val = JS_ReadObjectRec(s);
            }
            if (JS_IsException(val))
                goto fail;
            b->cpool[i] = val;
'''),
('JS_ReadFunctionBytecode(s, b, byte_code_offset, b->byte_code_len)','JS_ReadFunctionBytecode(s, b, self + byte_code_offset, b->byte_code_len)'),
('''        b->pc2line_buf = js_mallocz(ctx, b->pc2line_len);
        if (!b->pc2line_buf)
            goto fail;
        if (bc_get_buf(s, b->pc2line_buf, b->pc2line_len))
            goto fail;
    }
    if (bc_get_leb128_int(s, &b->source_len))
        goto fail;
    if (b->source_len) {
        bc_read_trace(s, "source: %d bytes\\n", b->source_len);
        if (s->ptr_last)
            s->ptr_last += b->source_len;  // omit source code hex dump
        /* b->source is a UTF-8 encoded null terminated C string */
        b->source = js_mallocz(ctx, b->source_len + 1);
        if (!b->source)
            goto fail;
        if (bc_get_buf(s, b->source, b->source_len))
            goto fail;
    }
    bc_read_trace(s, "}\\n");

 nodebug:
    b->realm = JS_DupContext(ctx);
    return obj;
''','''        if (b->is_read) {
            if (s->buf_end - s->ptr < b->pc2line_len) {
                bc_read_error_end(s);
                goto fail;
            }
            b->pc2line_buf = (uint8_t *)s->ptr;
            s->ptr += b->pc2line_len;
        } else {
            b->pc2line_buf = js_mallocz(ctx, b->pc2line_len);
            if (!b->pc2line_buf)
                goto fail;
            if (bc_get_buf(s, b->pc2line_buf, b->pc2line_len))
                goto fail;
        }
    }
    if (bc_get_leb128(s, &b->source_pos))
        goto fail;
    if (bc_get_leb128_int(s, &b->source_len))
        goto fail;
    bc_read_trace(s, "}\\n");

 nodebug:
    if (!into)
        b->realm = JS_DupContext(ctx);
    return obj;
'''),
('''        obj = JS_ReadFunctionTag(s);
''','''        {
            uint32_t size;
            if (bc_get_u32(s, &size))
                return JS_EXCEPTION;
            obj = JS_ReadFunctionTag(s, NULL);
        }
'''),
('    if (h != UINT32_MAX && h != bc_csum(s->ptr, s->buf_end - s->ptr)) {','    if (!s->code && h != UINT32_MAX && h != bc_csum(s->ptr, s->buf_end - s->ptr)) {'),
('''    for(i = 0; i < s->idx_to_atom_count; i++) {
        if (bc_get_u8(s, &type)) {
            return -1;
        }
''','''    s->atom_table = s->ptr;
    if ((s->buf_end - s->ptr) / 4 <= s->idx_to_atom_count)
        return bc_read_error_end(s);
    s->ptr += 4 * (size_t)(s->idx_to_atom_count + 1);
    if (s->code) {
        uint32_t end = get_u32(s->ptr - 4);
        if (end > s->buf_end - s->buf_start)
            return bc_read_error_end(s);
        s->ptr = s->buf_start + end;
        return 0;
    }
    for(i = 0; i < s->idx_to_atom_count; i++) {
        if (bc_get_u8(s, &type)) {
            return -1;
        }
'''))
s=open(Q).read()
# The variables of the reader of functions
a=s.index('static JSValue JS_ReadFunctionTag(BCReaderState *s, JSFunctionBytecode *into)'); s=s[:a]+s[a:].replace('    JSFunctionBytecode bc, *b;\n','    JSFunctionBytecode bc, *b;\n    uint8_t *self;\n',1)
# One name, read by itself
a=s.index('static int JS_ReadObjectAtoms(BCReaderState *s)\n')
s=s[:a]+'''static JSAtom bc_read_atom(BCReaderState *s)
{
    uint8_t type;
    JSAtom atom;
    JSString *p;

    if (bc_get_u8(s, &type))
        return JS_ATOM_NULL;
    if (type & 0x80) {
        atom = 0;
        if ((type & 0x40) && bc_get_leb128(s, &atom))
            return JS_ATOM_NULL;
        atom = (atom << 6) | (type & 0x3F);
        if (!__JS_AtomIsConst(atom)) {
            JS_ThrowInternalError(s->ctx, "out of range atom");
            return JS_ATOM_NULL;
        }
        return atom;
    }
    if (type < JS_ATOM_TYPE_STRING || type >= JS_ATOM_TYPE_PRIVATE) {
        JS_ThrowInternalError(s->ctx, "invalid symbol type %d", type);
        return JS_ATOM_NULL;
    }
    p = JS_ReadString(s);
    return p ? __JS_NewAtom(s->ctx->rt, p, type) : JS_ATOM_NULL;
}

'''+s[a:]
x=s.index('        if (bc_get_u8(s, &type)) {\n            return -1;\n        }\n        if (type & 0x80) {',a); y=s.index('        if (atom == JS_ATOM_NULL)\n            return s->error_state = -1;\n',x)
s=s[:x]+'        atom = bc_read_atom(s);\n'+s[y:]
b=s.index('static int JS_ReadObjectAtoms(BCReaderState *s)\n'); s=s[:b]+s[b:].replace('    uint8_t v8, type;\n    JSString *p;\n','    uint8_t v8;\n',1)
# What functions share
a=s.index('typedef struct BCReaderState {'); b=s.index('} BCReaderState;\n',a)+len('} BCReaderState;\n')
s=s[:b]+'''
struct JSCode {
    int ref_count;
    char *text; /* UTF-8; of a compiled form: NULL before somebody asks for it */
    size_t text_len;
    BCReaderState reader; /* of a compiled form */
    JSCodeOwner owner;
};
'''+s[b:]
b=s.index('/*******************************************************************/\n/* runtime functions & objects */\n')
s=s[:b]+'''static void js_free_code(JSRuntime *rt, JSCode *code)
{
    uint32_t i;

    if (!code || --code->ref_count > 0)
        return;
    if (code->reader.idx_to_atom) {
        for(i = 0; i < code->reader.idx_to_atom_count; i++)
            JS_FreeAtomRT(rt, code->reader.idx_to_atom[i]);
        js_free_rt(rt, code->reader.idx_to_atom);
    }
    js_free_rt(rt, code->text);
    if (code->owner.release)
        code->owner.release(code->owner.opaque);
    js_free_rt(rt, code);
}

static const char *js_code_text(JSCode *code, uint32_t pos, uint32_t len)
{
    if (!code->text && code->owner.text)
        code->text = code->owner.text(code->owner.opaque, &code->text_len);
    if (!code->text || pos > code->text_len || len > code->text_len - pos)
        return NULL;
    return code->text + pos;
}

static int js_read_function(JSContext *ctx, JSFunctionBytecode *b)
{
    BCReaderState *s;
    JSValue ret;

    if (!b->is_read || !b->code || !b->realm) {
        JS_ThrowInternalError(ctx, "function without code");
        return -1;
    }
    s = &b->code->reader;
    s->ctx = b->realm;
    s->ptr = s->buf_start + b->code_pos;
    s->error_state = 0;
    ret = JS_ReadFunctionTag(s, b);
    s->ctx = NULL;
    if (JS_IsException(ret)) {
        clear_function_bytecode(ctx->rt, b);
        b->closure_var_count = 0;
        return -1;
    }
    return 0;
}

/* Reads a compiled function or module, whose functions are read when they are first used. It is trusted input. `owner` has it and its text */
JSValue JS_ReadCode(JSContext *ctx, const uint8_t *buf, size_t buf_len, const JSCodeOwner *owner)
{
    JSCode *code;
    BCReaderState *s;
    JSValue obj;

    code = js_mallocz(ctx, sizeof(*code));
    if (!code) {
        owner->release(owner->opaque);
        return JS_EXCEPTION;
    }
    code->ref_count = 1;
    code->owner = *owner;
    s = &code->reader;
    s->ctx = ctx;
    s->code = code;
    s->buf_start = s->ptr = buf;
    s->buf_end = buf + buf_len;
    s->allow_bytecode = true;
    s->first_atom = JS_ATOM_END;
    obj = JS_ReadObjectAtoms(s) ? JS_EXCEPTION : JS_ReadObjectRec(s);
    s->ctx = NULL;
    js_free_code(ctx->rt, code);
    return obj;
}

/* A string as one piece: the same value, or a new one for a rope */
JSValue JS_FlatString(JSContext *ctx, JSValueConst val)
{
    if (JS_VALUE_GET_TAG(val) == JS_TAG_STRING_ROPE)
        return js_linearize_string_rope(ctx, val);
    return JS_ToString(ctx, val);
}

/* Its characters, Latin-1 or UTF-16 */
const void *JS_FlatStringData(JSValueConst val, size_t *size, bool *is_wide)
{
    JSString *p = JS_VALUE_GET_STRING(val);
    *is_wide = p->is_wide_char;
    *size = (size_t)p->len << p->is_wide_char;
    return str8(p);
}

'''+s[b:]
# A text is copied when its first function needs it; the script's own function owns it
b=s.index('static __exception int js_parse_directives(JSParseState *s)\n')
s=s[:b]+'''static JSCode *js_new_text(JSContext *ctx, const uint8_t *text, size_t len);
static void js_dup_code(JSCode *code);

static __exception int js_set_source(JSParseState *s, JSFunctionDef *fd, const uint8_t *start, const uint8_t *end)
{
    if (!s->code) {
        JSFunctionDef *root = fd;
        while (root->parent)
            root = root->parent;
        s->code = js_new_text(s->ctx, s->buf_start, s->buf_end - s->buf_start);
        if (!s->code)
            return -1;
        root->code = s->code;
    }
    if (fd->code != s->code) {
        js_dup_code(s->code);
        fd->code = s->code;
    }
    fd->source_pos = start - s->buf_start;
    fd->source_len = end - start;
    return 0;
}

'''+s[b:]
b=s.index('static void js_free_code(JSRuntime *rt, JSCode *code)\n{')
s=s[:b]+'''static __maybe_unused void js_dup_code(JSCode *code)
{
    code->ref_count++;
}

static __maybe_unused JSCode *js_new_text(JSContext *ctx, const uint8_t *text, size_t len)
{
    JSCode *code = js_mallocz(ctx, sizeof(*code));
    if (!code)
        return NULL;
    code->ref_count = 1;
    code->text_len = len;
    code->text = js_strndup(ctx, (const char *)text, len);
    if (!code->text) {
        js_free(ctx, code);
        return NULL;
    }
    return code;
}

'''+s[b:]
open(Q,'w').write(s)
sub('napi/quickjs/deps/quickjs/quickjs.h',('JS_EXTERN JSValue JS_ReadObject(JSContext *ctx, const uint8_t *buf, size_t buf_len, int flags);\n','''JS_EXTERN JSValue JS_ReadObject(JSContext *ctx, const uint8_t *buf, size_t buf_len, int flags);
/* Who has a compiled form, and the text that it was made of */
typedef struct JSCodeOwner {
    char *(*text)(void *opaque, size_t *len); /* made with js_malloc_rt(); NULL if it cannot be had */
    void (*release)(void *opaque); /* nothing of the compiled form is used any more */
    void *opaque;
} JSCodeOwner;
JS_EXTERN JSValue JS_ReadCode(JSContext *ctx, const uint8_t *buf, size_t buf_len, const JSCodeOwner *owner);
JS_EXTERN JSValue JS_FlatString(JSContext *ctx, JSValueConst val);
JS_EXTERN const void *JS_FlatStringData(JSValueConst val, size_t *size, bool *is_wide);
'''))
