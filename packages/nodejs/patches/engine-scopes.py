# Two things about the scopes of blocks.
# An exception that leaves a block ends its variables: `for (…) try { let b = a; f.push(() => b); throw 1 } catch {}` makes new ones at every turn.
# QuickJS ended them only where the block is left by its end or by a jump, so that a later turn wrote into the variables of the functions made before.
# Now the handler does it for every scope inside.
# A function in a block is also a `var` of the function around it, unless a block in between declares that name itself. QuickJS asked that at once,
# and so did not see a `let` further down. Now it asks when the whole function is read. The `var` gets what the block's variable holds where the
# function stands, the same object, not a second one made there.
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,
('''            int label_catch, label_catch2, label_finally, label_end;
''','''            int label_catch, label_catch2, label_finally, label_end;
            int inner, inner_end;
'''),
('''            block_env.label_finally = label_finally;

            if (js_parse_block(s))
                goto fail;

            pop_break_entry(s->cur_func);

            if (js_is_live_code(s)) {
                /* drop the catch offset */
''','''            block_env.label_finally = label_finally;

            inner = s->cur_func->scope_count;
            if (js_parse_block(s))
                goto fail;
            inner_end = s->cur_func->scope_count;

            pop_break_entry(s->cur_func);

            if (js_is_live_code(s)) {
                /* drop the catch offset */
'''),
('''                push_scope(s);  /* catch variable */
                emit_label(s, label_catch);
''','''                push_scope(s);  /* catch variable */
                emit_label(s, label_catch);
                leave_scopes(s, inner, inner_end);
                inner = inner_end;
'''),
('''                emit_label(s, label_catch2);
                /* catch value is at TOS, no need to push undefined */
''','''                emit_label(s, label_catch2);
                leave_scopes(s, inner, s->cur_func->scope_count);
                /* catch value is at TOS, no need to push undefined */
'''),
('''                emit_label(s, label_catch);
                /* catch value is at TOS, no need to push undefined */
''','''                emit_label(s, label_catch);
                leave_scopes(s, inner, inner_end);
                /* catch value is at TOS, no need to push undefined */
'''),
('''static void emit_op(JSParseState *s, uint8_t val)
{
    JSFunctionDef *fd = s->cur_func;
    DynBuf *bc = &fd->byte_code;

    fd->last_opcode_pos = bc->size;
    dbuf_putc(bc, val);
}
''','''static void emit_op(JSParseState *s, uint8_t val)
{
    JSFunctionDef *fd = s->cur_func;
    DynBuf *bc = &fd->byte_code;

    fd->last_opcode_pos = bc->size;
    dbuf_putc(bc, val);
}

/* the variables of the scopes from 'scope' to before 'end' are over: an exception got here from any of them */
static void leave_scopes(JSParseState *s, int scope, int end)
{
    for(; scope < end; scope++) {
        emit_op(s, OP_leave_scope);
        dbuf_put_u16(&s->cur_func->byte_code, scope);
    }
}
'''),
# functions in blocks
('''            emit_op(s, OP_fclosure);
            emit_u32(s, idx);
            if (create_func_var) {
                if (s->cur_func->is_global_var) {
                    JSGlobalVar *hf;
                    /* the global variable must be defined at the start of the
                       function */
                    hf = add_global_var(ctx, s->cur_func, func_name);
                    if (!hf)
                        goto fail;
                    /* it is considered as defined at the top level
                       (needed for annex B.3.3.4 and B.3.3.5
                       checks) */
                    hf->scope_level = 0;
                    hf->force_init = s->cur_func->is_strict_mode;
                    /* store directly into global var, bypass lexical scope */
                    emit_op(s, OP_dup);
                    emit_op(s, OP_scope_put_var);
                    emit_atom(s, func_name);
                    emit_u16(s, 0);
                } else {
                    /* do not call define_var to bypass lexical scope check */
                    func_idx = find_var(ctx, s->cur_func, func_name);
                    if (func_idx < 0) {
                        func_idx = add_var(ctx, s->cur_func, func_name);
                        if (func_idx < 0)
                            goto fail;
                    }
                    /* store directly into local var, bypass lexical catch scope */
                    emit_op(s, OP_dup);
                    emit_op(s, OP_scope_put_var);
                    emit_atom(s, func_name);
                    emit_u16(s, 0);
                }
            }
            if (lexical_func_idx >= 0) {
                /* lexical variable will be initialized upon entering scope */
                s->cur_func->vars[lexical_func_idx].func_pool_idx = idx;
                emit_op(s, OP_drop);
            } else {
''','''            if (lexical_func_idx >= 0) {
                /* lexical variable will be initialized upon entering scope */
                s->cur_func->vars[lexical_func_idx].func_pool_idx = idx;
                if (create_func_var) {
                    /* the outer variable gets what that one holds by now; see
                       define_block_functions(), which makes the outer variable
                       or takes this out */
                    dbuf_put_u32(&s->cur_func->block_functions, s->cur_func->byte_code.size);
                    dbuf_put_u32(&s->cur_func->block_functions, s->cur_func->scope_level);
                    emit_op(s, OP_scope_get_var);
                    emit_atom(s, func_name);
                    emit_u16(s, s->cur_func->scope_level);
                    /* store directly into the variable, bypass lexical scope */
                    emit_op(s, OP_scope_put_var);
                    emit_atom(s, func_name);
                    emit_u16(s, 0);
                }
            } else {
                emit_op(s, OP_fclosure);
                emit_u32(s, idx);
                if (create_func_var) {
                    dbuf_put_u32(&s->cur_func->block_functions, s->cur_func->byte_code.size);
                    dbuf_put_u32(&s->cur_func->block_functions, s->cur_func->scope_level);
                    emit_op(s, OP_dup);
                    emit_op(s, OP_scope_put_var);
                    emit_atom(s, func_name);
                    emit_u16(s, 0);
                }
'''),
('''    int last_opcode_pos; /* -1 if no last opcode */
''','''    int last_opcode_pos; /* -1 if no last opcode */
    DynBuf block_functions; /* where a function in a block is stored into the outer variable (an offset), and its scope */
'''),
('''    js_dbuf_init(ctx, &fd->byte_code);
''','''    js_dbuf_init(ctx, &fd->byte_code);
    js_dbuf_init(ctx, &fd->block_functions);
'''),
('''    dbuf_free(&fd->byte_code);
    js_free(ctx, fd->jump_slots);
''','''    dbuf_free(&fd->byte_code);
    dbuf_free(&fd->block_functions);
    js_free(ctx, fd->jump_slots);
'''),
('''static JSValue js_create_function(JSContext *ctx, JSFunctionDef *fd)
{
''','''/* A function in a block is also a variable of the function around it (ES6 Annex B.3.3), unless a block in between declares
   its name: this can come after it, so it is decided when everything is read */
static __exception int define_block_functions(JSContext *ctx, JSFunctionDef *fd)
{
    size_t i;
    int j;

    if (dbuf_error(&fd->block_functions) || dbuf_error(&fd->byte_code))
        return -1;
    for(i = 0; i < fd->block_functions.size; i += 8) {
        uint8_t *store = fd->byte_code.buf + get_u32(fd->block_functions.buf + i);
        int around = fd->scopes[get_u32(fd->block_functions.buf + i + 4)].parent;
        JSAtom name;
        int size = store[0] == OP_dup ? 8 : 14; /* or OP_scope_get_var of the same name */

        assert(store[size - 7] == OP_scope_put_var);
        name = get_u32(store + size - 6);
        for(j = 0; j < fd->var_count; j++) {
            JSVarDef *vd = &fd->vars[j];
            if (vd->var_name == name && vd->is_lexical &&
                is_child_scope(ctx, fd, around, vd->scope_level))
                goto declared;
        }
        for(j = 0; j < fd->global_var_count; j++) {
            JSGlobalVar *hf = &fd->global_vars[j];
            if (hf->var_name == name && hf->is_lexical)
                goto declared;
        }
        if (fd->is_global_var) {
            /* the global variable must be defined at the start of the
               function */
            JSGlobalVar *hf = add_global_var(ctx, fd, name);
            if (!hf)
                return -1;
            /* it is considered as defined at the top level */
            hf->scope_level = 0;
            hf->force_init = fd->is_strict_mode;
        } else if (find_var(ctx, fd, name) < 0 && add_var(ctx, fd, name) < 0) {
            return -1;
        }
        continue;
    declared:
        memset(store, OP_nop, size);
        JS_FreeAtom(ctx, name);
        if (size == 14)
            JS_FreeAtom(ctx, name);
    }
    dbuf_free(&fd->block_functions);
    return 0;
}

static JSValue js_create_function(JSContext *ctx, JSFunctionDef *fd)
{
'''),
('''    int closure_var_offset, vardefs_offset;

    /* recompute scope linkage */
''','''    int closure_var_offset, vardefs_offset;

    if (define_block_functions(ctx, fd))
        goto fail;

    /* recompute scope linkage */
'''))
