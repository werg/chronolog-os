
/* The name of what the running function just called, as V8 writes it: the bytecode up to the call is
   walked in order, with a name in the place of each value on the stack. */
#define CALLEE_SLOTS 48
#define CALLEE_NAME 80

typedef struct {
    int depth;
    char names[CALLEE_SLOTS][CALLEE_NAME];
} CalleeStack;

static void callee_push(CalleeStack *st, const char *name)
{
    if (st->depth == CALLEE_SLOTS) {
        memmove(st->names[0], st->names[1], (CALLEE_SLOTS - 1) * CALLEE_NAME);
        st->depth--;
    }
    snprintf(st->names[st->depth++], CALLEE_NAME, "%s", name);
}

static void callee_atom(JSContext *ctx, CalleeStack *st, const char *object, JSAtom atom)
{
    char buf[CALLEE_NAME], joined[2 * CALLEE_NAME];
    JS_AtomGetStr(ctx, buf, sizeof buf, atom);
    if (!object) {
        callee_push(st, buf);
        return;
    }
    snprintf(joined, sizeof joined, "%s.%s", object[0] ? object : "(intermediate value)", buf);
    callee_push(st, joined);
}

static bool js_describe_callee(JSContext *ctx, char *out, size_t size)
{
    JSStackFrame *sf = ctx->rt->current_stack_frame;
    JSFunctionBytecode *b;
    CalleeStack st;
    int pos = 0, end;

    if (!sf || JS_VALUE_GET_TAG(sf->cur_func) != JS_TAG_OBJECT ||
        !js_class_has_bytecode(JS_VALUE_GET_OBJ(sf->cur_func)->class_id) || !sf->cur_pc)
        return false;
    b = JS_VALUE_GET_OBJ(sf->cur_func)->u.func.function_bytecode;
    end = sf->cur_pc - b->byte_code_buf;
    if (end <= 0 || end > b->byte_code_len)
        return false;
    st.depth = 0;
    while (pos < end) {
        const uint8_t *at = b->byte_code_buf + pos;
        int op = at[0], n_pop, n_push, argc = -1, idx;
        const JSOpCode *oi = &short_opcode_info(op);
        char object[CALLEE_NAME];

        n_pop = oi->n_pop;
        n_push = oi->n_push;
        if (oi->fmt == OP_FMT_npop || oi->fmt == OP_FMT_npop_u16)
            argc = get_u16(at + 1);
        else if (oi->fmt == OP_FMT_npopx)
            argc = op - OP_call0;
        if (argc >= 0)
            n_pop += argc;
        if (pos + oi->size >= end) {
            /* the call itself: below its arguments is what was called */
            int down;
            if (op == OP_call_constructor)
                down = argc + 2;
            else if (argc >= 0 && op != OP_eval)
                down = argc + 1;
            else
                return false;
            if (st.depth < down || !st.names[st.depth - down][0])
                return false;
            snprintf(out, size, "%s", st.names[st.depth - down]);
            return true;
        }
        object[0] = '\0';
        if (n_pop > st.depth) {
            st.depth = 0;
            n_pop = 0;
        }
        switch (op) {
        case OP_get_var:
        case OP_get_var_undef:
            callee_atom(ctx, &st, NULL, get_u32(at + 1));
            break;
        case OP_push_this:
            callee_push(&st, "this");
            break;
        case OP_get_field:
        case OP_get_field2:
            if (st.depth) {
                memcpy(object, st.names[st.depth - 1], CALLEE_NAME);
                if (op == OP_get_field)
                    st.depth--;
            }
            callee_atom(ctx, &st, object, get_u32(at + 1));
            break;
        case OP_get_loc: case OP_get_loc_check:
            idx = get_u16(at + 1);
            goto local;
        case OP_get_loc8:
            idx = at[1];
            goto local;
        case OP_get_loc0: case OP_get_loc1: case OP_get_loc2: case OP_get_loc3:
            idx = op - OP_get_loc0;
        local:
            if (idx < b->var_count)
                callee_atom(ctx, &st, NULL, b->vardefs[b->arg_count + idx].var_name);
            else
                callee_push(&st, "");
            break;
        case OP_get_arg:
            idx = get_u16(at + 1);
            goto arg;
        case OP_get_arg0: case OP_get_arg1: case OP_get_arg2: case OP_get_arg3:
            idx = op - OP_get_arg0;
        arg:
            if (idx < b->arg_count)
                callee_atom(ctx, &st, NULL, b->vardefs[idx].var_name);
            else
                callee_push(&st, "");
            break;
        case OP_get_var_ref: case OP_get_var_ref_check:
            idx = get_u16(at + 1);
            goto ref;
        case OP_get_var_ref0: case OP_get_var_ref1: case OP_get_var_ref2: case OP_get_var_ref3:
            idx = op - OP_get_var_ref0;
        ref:
            if (idx < b->closure_var_count)
                callee_atom(ctx, &st, NULL, b->closure_var[idx].var_name);
            else
                callee_push(&st, "");
            break;
        default:
            st.depth -= n_pop;
            while (n_push-- > 0)
                callee_push(&st, "");
            break;
        }
        pos += oi->size;
    }
    return false;
}

static JSValue js_throw_callee(JSContext *ctx, const char *what)
{
    char name[CALLEE_NAME];
    if (!js_describe_callee(ctx, name, sizeof name))
        snprintf(name, sizeof name, "%s", "(intermediate value)");
    return JS_ThrowTypeError(ctx, "%s is not a %s", name, what);
}
