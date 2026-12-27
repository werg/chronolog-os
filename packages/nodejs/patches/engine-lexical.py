# --- QuickJS: `let`, `const` and classes without a check at each use
# Whether such a variable has its value was asked every time it was read or written, and the question also kept its uses from becoming the short
# instructions that a `var` has (`i++` was four instead of one). The compiler knows most answers. Within its function, code that stands after the
# declaration runs after it, for a loop that starts again enters the scope again, and what jumps over a declaration leaves its scope. Not so are
# a `switch`, which jumps to a case past those before it, `using`, whose end is reached from everywhere in the scope, and `this` before super().
# The value of a pattern (`let [a] = f()`) stands behind it and runs first: there, what the pattern sets doesn't count yet.
# Functions within the function still ask. A variable that nobody asks about isn't emptied when its scope is entered either.
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,
('''    RelocEntry *first_reloc;
} LabelSlot;
''','''    RelocEntry *first_reloc;
    /* phase 2: how much of set_vars there was here; of a pattern's value: the labels of the pattern and of what comes
       behind both (-1 if this is none); of the latter: the part of set_vars that the pattern had set */
    int set_count, pattern, behind, unset_from, unset_to;
} LabelSlot;
'''),
('''    ls->first_reloc = NULL;
    return label;
''','''    ls->first_reloc = NULL;
    ls->pattern = -1;
    ls->set_count = ls->unset_from = ls->unset_to = 0;
    return label;
'''),
('''    BlockEnv *top_break; /* break/continue label stack */

    /* constant pool''','''    BlockEnv *top_break; /* break/continue label stack */
    DynBuf set_vars; /* phase 2: see now_set() */

    /* constant pool'''),
('''    uint8_t var_kind : 4; /* see JSVarKindEnum */
    /* if is_captured = true, provides the index of the corresponding
''','''    uint8_t var_kind : 4; /* see JSVarKindEnum */
    /* only used during compilation: */
    uint8_t is_set : 1;   /* the code from here on runs with its value there */
    uint8_t is_asked : 1; /* some use asks whether it has one */
    /* if is_captured = true, provides the index of the corresponding
'''),
('''    uint8_t has_using : 1; /* scope has using declarations */
''','''    uint8_t has_using : 1; /* scope has using declarations */
    uint8_t is_switch : 1; /* its code is entered at any case */
'''),
('''    fd->scopes[0].has_using = 0;
''','''    fd->scopes[0].has_using = 0;
    fd->scopes[0].is_switch = 0;
'''),
('''        fd->scopes[scope].has_using = 0;
''','''        fd->scopes[scope].has_using = 0;
        fd->scopes[scope].is_switch = 0;
'''),
('''            push_scope(s);
            label_break = new_label(s);
            push_break_entry(s->cur_func, &break_entry,
                             label_name, label_break, -1, 1);

            if (js_parse_expect(s, '{'))
''','''            if (push_scope(s) >= 0)
                s->cur_func->scopes[s->cur_func->scope_level].is_switch = 1;
            label_break = new_label(s);
            push_break_entry(s->cur_func, &break_entry,
                             label_name, label_break, -1, 1);

            if (js_parse_expect(s, '{'))
'''),
('''static int optimize_scope_make_ref(JSContext *ctx, JSFunctionDef *s,
''','''/* a use of the local variable has to ask whether it has a value */
static bool must_ask(JSFunctionDef *s, int var_idx)
{
    JSVarDef *vd = &s->vars[var_idx];
    if (!vd->is_lexical || vd->is_set)
        return false;
    vd->is_asked = 1;
    return true;
}

/* the variable gets its value here; `set` lists the variables in the order in which they do */
static void now_set(JSFunctionDef *s, DynBuf *set, int var_idx)
{
    JSVarDef *vd = &s->vars[var_idx];
    JSVarScope *scope = &s->scopes[vd->scope_level];
    if (vd->is_lexical && !vd->is_set && vd->var_name != JS_ATOM_this && !scope->is_switch && !scope->has_using &&
        !dbuf_put_u32(set, var_idx))
        vd->is_set = 1;
}

static int optimize_scope_make_ref(JSContext *ctx, JSFunctionDef *s,
'''),
('''                    if (s->vars[var_idx].is_lexical)
                        get_op = OP_get_loc_check;
''','''                    if (must_ask(s, var_idx))
                        get_op = OP_get_loc_check;
'''),
('''                            if (var_name == JS_ATOM_this)
                                dbuf_putc(bc, OP_put_loc_check_init);
                            else
                                dbuf_putc(bc, OP_put_loc);
                        } else {
                            dbuf_putc(bc, OP_put_loc_check);
                        }
''','''                            if (var_name == JS_ATOM_this)
                                dbuf_putc(bc, OP_put_loc_check_init);
                            else
                                dbuf_putc(bc, OP_put_loc);
                            now_set(s, &s->set_vars, var_idx);
                        } else {
                            dbuf_putc(bc, must_ask(s, var_idx) ? OP_put_loc_check : OP_put_loc);
                        }
'''),
('''                    if (s->vars[var_idx].is_lexical) {
                        dbuf_putc(bc, OP_get_loc_check);
''','''                    if (must_ask(s, var_idx)) {
                        dbuf_putc(bc, OP_get_loc_check);
'''),
('''    DynBuf bc_out;
    CodeContext cc;
    int scope;

    cc.bc_buf = bc_buf = s->byte_code.buf;
''','''    DynBuf bc_out;
    DynBuf emptied; /* where which variable is emptied */
    CodeContext cc;
    int scope;

    js_dbuf_init(ctx, &emptied);
    js_dbuf_init(ctx, &s->set_vars);
    cc.bc_buf = bc_buf = s->byte_code.buf;
'''),
('''                                dbuf_putc(&bc_out, OP_put_loc);
                                dbuf_put_u16(&bc_out, scope_idx);
                            } else {
                                /* XXX: should check if variable can be used
                                   before initialization */
''','''                                dbuf_putc(&bc_out, OP_put_loc);
                                dbuf_put_u16(&bc_out, scope_idx);
                                vd->is_set = 1;
                            } else {
                                dbuf_put_u32(&emptied, bc_out.size);
                                dbuf_put_u32(&emptied, scope_idx);
'''),
('''            dbuf_put(&bc_out, bc_buf + pos, len);
            break;
        }
    }

    /* set the new byte code */
''','''            dbuf_put(&bc_out, bc_buf + pos, len);
            break;
        }
    }

    for (i = 0; !dbuf_error(&bc_out) && !dbuf_error(&emptied) && i < emptied.size; i += 8) {
        JSVarDef *vd = &s->vars[get_u32(emptied.buf + i + 4)];
        if (vd->is_set && !vd->is_asked && !vd->is_captured)
            memset(bc_out.buf + get_u32(emptied.buf + i), OP_nop, 3);
    }
    dbuf_free(&emptied);
    dbuf_free(&s->set_vars);

    /* set the new byte code */
'''),
('''        dbuf_put(&bc_out, bc_buf + pos, len);
    }
    dbuf_free(&s->byte_code);
    s->byte_code = bc_out;
    return -1;
''','''        dbuf_put(&bc_out, bc_buf + pos, len);
    }
    dbuf_free(&emptied);
    dbuf_free(&s->set_vars);
    dbuf_free(&s->byte_code);
    s->byte_code = bc_out;
    return -1;
'''),
# The value of a pattern
('''        emit_goto(s, OP_goto, label_assign);
        emit_label(s, label_done);
        has_initializer = true;
''','''        emit_goto(s, OP_goto, label_assign);
        emit_label(s, label_done);
        s->cur_func->label_slots[label_parse].pattern = label_assign;
        s->cur_func->label_slots[label_parse].behind = label_done;
        has_initializer = true;
'''),
('''                ls->pos2 = bc_out.size + opcode_info[op].size;
''','''                ls->pos2 = bc_out.size + opcode_info[op].size;
                ls->set_count = s->set_vars.size;
                if (ls->pattern >= 0) {
                    LabelSlot *behind = &s->label_slots[ls->behind];
                    behind->unset_from = s->label_slots[ls->pattern].set_count;
                    behind->unset_to = s->set_vars.size;
                    for (i = behind->unset_from; i < behind->unset_to; i += 4)
                        s->vars[get_u32(s->set_vars.buf + i)].is_set = 0;
                }
                for (i = ls->unset_from; i < ls->unset_to; i += 4)
                    s->vars[get_u32(s->set_vars.buf + i)].is_set = 1;
'''),
# A `const` that has no value yet is a ReferenceError also for a write, and only one that has a value the TypeError. Of a
# function around this one it is captured for that
('''                if (vd->is_const) {
                    dbuf_putc(bc, OP_throw_error);
''','''                if (vd->is_const) {
                    if (must_ask(s, idx)) {
                        dbuf_putc(bc, OP_get_loc_check);
                        dbuf_put_u16(bc, idx);
                        dbuf_putc(bc, OP_drop);
                    }
                    dbuf_putc(bc, OP_throw_error);
'''),
('''                if (op == OP_scope_put_var || op == OP_scope_make_ref) {
                    if (vd->is_const) {
                        dbuf_putc(bc, OP_throw_error);
                        dbuf_put_u32(bc, JS_DupAtom(ctx, var_name));
                        dbuf_putc(bc, JS_THROW_VAR_RO);
                        goto done;
                    }
                }
''',''),
('''                s->closure_var[idx].is_const) {
                dbuf_putc(bc, OP_throw_error);
''','''                s->closure_var[idx].is_const) {
                if (s->closure_var[idx].is_lexical) {
                    dbuf_putc(bc, OP_get_var_ref_check);
                    dbuf_put_u16(bc, idx);
                    dbuf_putc(bc, OP_drop);
                }
                dbuf_putc(bc, OP_throw_error);
'''))
