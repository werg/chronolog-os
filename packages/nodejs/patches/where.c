
/* An error's stack, as in V8: making or throwing an error notes the functions that were running; the text (or what
   Error.prepareStackTrace makes of it) is made when `stack` is read. `stack` is an own accessor of the error with the same
   two functions for all. Another object (Error.captureStackTrace(obj)) has a hidden error of its own that knows its stack.

   Beside it, where the error was thrown, for whoever shows it: script, line and the text of the line */
#define JS_MAX_FRAMES 200

struct JSErrorFrame {
    JSValue func, this_val;
    int32_t pc; /* -1: not in bytecode. Of FRAME_ALL: which of its promises */
    bool is_constructor;
    uint8_t kind;
};
/* waits: `async f`; a promise of Promise.all() that is waited for */
enum { FRAME_CALL, FRAME_ASYNC, FRAME_ALL, FRAME_ALL_SETTLED, FRAME_ANY };

struct JSErrorPlace {
    bool captured, pending; /* its stack: frames were noted; the text is still to make */
    JSValue thrown; /* the function whose `throw` threw it, and where in it */
    int32_t thrown_pc;
    bool in_text; /* a syntax error, at: */
    JSAtom filename;
    int line, col;
    char *text;
    int count;
    struct JSErrorFrame *frames;
};

static JSErrorPlace *js_error_place(JSContext *ctx, JSValueConst err, bool make)
{
    JSObject *p;
    if (JS_VALUE_GET_TAG(err) != JS_TAG_OBJECT)
        return NULL;
    p = JS_VALUE_GET_OBJ(err);
    if (p->class_id != JS_CLASS_ERROR)
        return NULL;
    if (!p->u.error.place && make && (p->u.error.place = js_mallocz_rt(ctx->rt, sizeof(JSErrorPlace))))
        p->u.error.place->thrown = JS_UNDEFINED;
    return p->u.error.place;
}

/* An error of the engine that has no stack yet */
static bool needs_backtrace(JSValueConst exc)
{
    JSErrorPlace *at = js_error_place(NULL, exc, false);
    JSObject *p;
    if (JS_VALUE_GET_TAG(exc) != JS_TAG_OBJECT || (at && at->captured))
        return false;
    p = JS_VALUE_GET_OBJ(exc);
    return (p->class_id == JS_CLASS_ERROR || p->class_id == JS_CLASS_DOM_EXCEPTION) && !find_own_property1(p, JS_ATOM_stack);
}

static void js_error_free_frames(JSRuntime *rt, JSErrorPlace *at)
{
    struct JSErrorFrame *frames = at->frames;
    int i, n = at->count;
    at->frames = NULL;
    at->count = 0;
    for (i = 0; i < n; i++) {
        JS_FreeValueRT(rt, frames[i].func);
        JS_FreeValueRT(rt, frames[i].this_val);
    }
    js_free_rt(rt, frames);
}

static void js_error_finalizer(JSRuntime *rt, JSValueConst val)
{
    JSObject *p = JS_VALUE_GET_OBJ(val);
    JSErrorPlace *at = p->u.error.place;
    p->u.error.place = NULL;
    if (at) {
        js_error_free_frames(rt, at);
        JS_FreeValueRT(rt, at->thrown);
        JS_FreeAtomRT(rt, at->filename);
        js_free_rt(rt, at->text);
        js_free_rt(rt, at);
    }
    js_object_data_finalizer(rt, val);
}

static void js_error_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func)
{
    JSErrorPlace *at = JS_VALUE_GET_OBJ(val)->u.error.place;
    int i;
    if (at) {
        JS_MarkValue(rt, at->thrown, mark_func);
        for (i = 0; i < at->count; i++) {
            JS_MarkValue(rt, at->frames[i].func, mark_func);
            JS_MarkValue(rt, at->frames[i].this_val, mark_func);
        }
    }
    js_object_data_mark(rt, val, mark_func);
}

/* `throw`, except in an async function, whose caller gets a rejection. A syntax error stays in its text. What is not an error
   is remembered until the next one */
static void js_error_thrown(JSContext *ctx, JSValueConst err, JSValueConst func, uint32_t pc)
{
    JSRuntime *rt = ctx->rt;
    JSErrorPlace *at = js_error_place(ctx, err, true);
    JSValue before;
    if (at) {
        if (at->in_text)
            return;
        before = at->thrown;
        at->thrown = js_dup(func);
        at->thrown_pc = pc;
        JS_FreeValue(ctx, before);
    } else if (!JS_IsError(err)) {
        js_free_thrown(rt);
        rt->thrown = js_dup(err);
        rt->thrown_by = js_dup(func);
        rt->thrown_pc = pc;
    }
}

static void js_free_thrown(JSRuntime *rt)
{
    JSValue a = rt->thrown, b = rt->thrown_by;
    rt->thrown = rt->thrown_by = JS_UNDEFINED;
    JS_FreeValueRT(rt, a);
    JS_FreeValueRT(rt, b);
}

static void js_error_in_text(JSContext *ctx, JSValueConst err, const char *start, const char *end)
{
    JSErrorPlace *at = js_error_place(ctx, err, false);
    const char *stop = start;
    if (!at || !at->in_text || at->text)
        return;
    while (stop < end && *stop != '\n' && *stop != '\r')
        stop++;
    at->text = js_malloc_rt(ctx->rt, stop - start + 1);
    if (at->text) {
        memcpy(at->text, start, stop - start);
        at->text[stop - start] = '\0';
    }
}

static __maybe_unused void js_code_starts(JSCode *code, int line, int col)
{
    code->first_line = line;
    code->first_col = col;
}

/* Error.stackTraceLimit; -1: it is no number, and there are no stacks */
static int js_stack_limit(JSContext *ctx)
{
    JSProperty *pr;
    JSShapeProperty *prs;
    double d;
    if (JS_VALUE_GET_TAG(ctx->error_ctor) != JS_TAG_OBJECT)
        return 10;
    prs = find_own_property(&pr, JS_VALUE_GET_OBJ(ctx->error_ctor), JS_ATOM_stackTraceLimit);
    if (!prs || (prs->flags & JS_PROP_TMASK) || !JS_IsNumber(pr->u.value) || JS_ToFloat64(ctx, &d, pr->u.value) || isnan(d))
        return -1;
    return d < 0 ? 0 : d > JS_MAX_FRAMES ? JS_MAX_FRAMES : (int)d;
}

static JSCFunctionDataRecord *js_all_element(JSValueConst func)
{
    JSObject *p = JS_VALUE_GET_TAG(func) == JS_TAG_OBJECT ? JS_VALUE_GET_OBJ(func) : NULL;
    return p && p->class_id == JS_CLASS_C_FUNCTION_DATA && p->u.c_function_data_record->func == js_promise_all_resolve_element
        ? p->u.c_function_data_record : NULL;
}

/* Who waits for an async function, from the inside out: the one handler of its promise, and so on. With what an await inside it
   resumed, nobody above it runs */
static int js_waiting_frames(JSContext *ctx, JSStackFrame *last, struct JSErrorFrame *out, int room)
{
    JSValueConst promise, func;
    JSPromiseData *pd;
    JSObject *p;
    int n = 0, steps = 0;

    if (last && last->cur_gc_obj && JS_GC_TYPE(last->cur_gc_obj) == JS_GC_OBJ_TYPE_ASYNC_FUNCTION)
        promise = js_promise_function_promise(((JSAsyncFunctionData *)last->cur_gc_obj)->resolving_funcs[0]);
    else
        promise = js_promise_function_promise(ctx->rt->reaction); /* of the handler that runs */
    while (n < room && steps++ < 4 * JS_MAX_FRAMES && (pd = JS_GetOpaque(promise, JS_CLASS_PROMISE))) {
        struct list_head *reactions = &pd->promise_reactions[0];
        JSPromiseReactionData *rd;
        JSCFunctionDataRecord *r;
        if (pd->promise_state != JS_PROMISE_PENDING || list_empty(reactions) || reactions->next != reactions->prev)
            break;
        rd = list_entry(reactions->next, JSPromiseReactionData, link);
        func = rd->handler;
        p = JS_VALUE_GET_TAG(func) == JS_TAG_OBJECT ? JS_VALUE_GET_OBJ(func) : NULL;
        if (p && p->class_id == JS_CLASS_ASYNC_FUNCTION_RESOLVE) {
            JSAsyncFunctionData *task = p->u.async_function_data;
            JSStackFrame *sf;
            JSObject *f;
            if (!task || !task->is_active)
                break;
            sf = &task->func_state.frame;
            f = JS_VALUE_GET_OBJ(sf->cur_func);
            out[n].func = js_dup(sf->cur_func);
            out[n].this_val = js_dup(sf->this_val);
            out[n].pc = sf->cur_pc ? sf->cur_pc - f->u.func.function_bytecode->byte_code_buf - 1 : -1;
            out[n].is_constructor = false;
            out[n++].kind = FRAME_ASYNC;
            promise = js_promise_function_promise(task->resolving_funcs[0]);
        } else if ((r = js_all_element(func)) || (r = js_all_element(list_entry(pd->promise_reactions[1].next, JSPromiseReactionData, link)->handler))) {
            out[n].func = out[n].this_val = JS_UNDEFINED;
            out[n].pc = JS_VALUE_GET_INT(r->data[1]);
            out[n].is_constructor = false;
            out[n++].kind = (r->magic & 3) == PROMISE_MAGIC_all ? FRAME_ALL : (r->magic & 3) == PROMISE_MAGIC_any ? FRAME_ANY : FRAME_ALL_SETTLED;
            promise = js_promise_function_promise(r->data[3]);
        } else if (p && p->class_id == JS_CLASS_PROMISE_RESOLVE_FUNCTION) {
            promise = js_promise_function_promise(func);
        } else {
            promise = js_promise_function_promise(rd->resolving_funcs[0]);
        }
    }
    return n;
}

/* Notes the running functions as the stack of the error. filename != NULL: a syntax error in that text */
static int js_capture_stack(JSContext *ctx, JSValueConst error, JSValueConst filter_func, const char *filename,
                            int line, int col, int flags)
{
    JSRuntime *rt = ctx->rt;
    JSObject *p;
    JSProperty *pr;
    JSErrorPlace *at;
    JSStackFrame *sf, *picked[JS_MAX_FRAMES], *last = NULL;
    struct JSErrorFrame waiting[10];
    JSValue hidden = JS_UNDEFINED;
    int i, n = 0, m = 0, limit = js_stack_limit(ctx);

    if (JS_VALUE_GET_TAG(error) != JS_TAG_OBJECT)
        return 0;
    p = JS_VALUE_GET_OBJ(error);
    if (p->class_id != JS_CLASS_ERROR) {
        hidden = JS_NewObjectClass(ctx, JS_CLASS_ERROR);
        if (JS_IsException(hidden))
            return -1;
    }
    at = js_error_place(ctx, p->class_id == JS_CLASS_ERROR ? error : hidden, true);
    if (!at)
        goto fail;

    if (!find_own_property1(p, JS_ATOM_stack) && p->extensible && !p->is_exotic) {
        pr = add_property(ctx, p, JS_ATOM_stack, JS_PROP_CONFIGURABLE | JS_PROP_GETSET);
        if (!pr)
            goto fail;
        pr->u.getset.getter = JS_VALUE_GET_OBJ(js_dup(ctx->stack_get));
        pr->u.getset.setter = JS_VALUE_GET_OBJ(js_dup(ctx->stack_set));
    } else if (JS_DefineProperty(ctx, error, JS_ATOM_stack, JS_UNDEFINED, ctx->stack_get, ctx->stack_set,
                                 JS_PROP_HAS_GET | JS_PROP_HAS_SET | JS_PROP_HAS_CONFIGURABLE | JS_PROP_HAS_ENUMERABLE |
                                 JS_PROP_CONFIGURABLE | JS_PROP_THROW) < 0) {
        goto fail;
    }

    js_error_free_frames(rt, at);
    at->captured = true;
    at->pending = limit >= 0;
    if (filename) {
        JS_FreeAtom(ctx, at->filename);
        at->in_text = true;
        at->filename = JS_NewAtom(ctx, filename);
        at->line = line;
        at->col = col;
        limit--;
    }
    sf = rt->current_stack_frame;
    if (filename && (flags & JS_BACKTRACE_FLAG_SINGLE_LEVEL))
        sf = NULL;
    if (flags & (JS_BACKTRACE_FLAG_FILTER_FUNC | JS_BACKTRACE_FLAG_FILTER_START)) {
        JSStackFrame *from = sf;
        while (from && !js_same_value(ctx, from->cur_func, filter_func))
            from = from->prev_frame;
        if (from || ((flags & JS_BACKTRACE_FLAG_FILTER_FUNC) && JS_IsFunction(ctx, filter_func)))
            sf = from;
    }
    if (sf && (flags & JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL))
        sf = sf->prev_frame;
    if (!sf && !filename) /* all of it was skipped */
        for (last = rt->current_stack_frame; last && last->prev_frame; last = last->prev_frame)
            continue;
    for (; sf && n < limit; sf = sf->prev_frame) {
        JSObject *f = JS_VALUE_GET_OBJ(sf->cur_func);
        last = sf->prev_frame ? NULL : sf;
        if (js_frame_is_hidden(f))
            continue;
        picked[n++] = sf;
        if (js_class_has_bytecode(f->class_id) && f->u.func.function_bytecode->backtrace_barrier)
            break;
    }
    if (last && n < limit)
        m = js_waiting_frames(ctx, last, waiting, min_int(limit - n, countof(waiting)));
    at->frames = n + m ? js_malloc_rt(rt, (n + m) * sizeof(at->frames[0])) : NULL;
    if (at->frames) {
        for (i = 0; i < n; i++) {
            JSObject *f = JS_VALUE_GET_OBJ(picked[i]->cur_func);
            at->frames[i].func = js_dup(picked[i]->cur_func);
            at->frames[i].this_val = js_dup(picked[i]->this_val);
            at->frames[i].is_constructor = picked[i]->is_constructor;
            at->frames[i].pc = js_class_has_bytecode(f->class_id) && picked[i]->cur_pc
                ? picked[i]->cur_pc - f->u.func.function_bytecode->byte_code_buf - 1 : -1;
            at->frames[i].kind = FRAME_CALL;
        }
        memcpy(at->frames + n, waiting, m * sizeof(waiting[0]));
        at->count = n + m;
    }
    if (!JS_IsUndefined(hidden))
        return JS_DefinePropertyValue(ctx, error, JS_ATOM_Private_stack, hidden, JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_FreeValue(ctx, p->u.error.stack);
    p->u.error.stack = JS_UNDEFINED;
    return 0;
fail:
    JS_FreeValue(ctx, hidden);
    return -1;
}

/* For the engine's own errors: whatever was thrown before stays */
static void build_backtrace(JSContext *ctx, JSValueConst error, JSValueConst filter_func, const char *filename,
                            int line, int col, int flags)
{
    JSValue before = ctx->rt->current_exception;
    ctx->rt->current_exception = JS_UNINITIALIZED;
    js_capture_stack(ctx, error, filter_func, filename, line, col, flags);
    JS_FreeValue(ctx, ctx->rt->current_exception);
    ctx->rt->current_exception = before;
}

static JSStackFrame js_error_frame(const struct JSErrorFrame *f)
{
    JSStackFrame sf;
    memset(&sf, 0, sizeof(sf));
    sf.cur_func = f->func;
    sf.this_val = f->this_val;
    sf.is_constructor = f->is_constructor;
    if (f->pc >= 0)
        sf.cur_pc = JS_VALUE_GET_OBJ(f->func)->u.func.function_bytecode->byte_code_buf + f->pc + 1;
    return sf;
}

static const char *const js_all_names[] = { "Promise.all", "Promise.allSettled", "Promise.any" };

static JSValue js_error_sites(JSContext *ctx, JSErrorPlace *at)
{
    JSValue list = JS_NewArray(ctx), site;
    JSCallSiteData csd;
    JSStackFrame sf;
    int i, n = 0;

    if (JS_IsException(list))
        return list;
    for (i = at->in_text ? -1 : 0; i < at->count; i++) {
        if (i < 0) {
            const char *name = JS_AtomToCString(ctx, at->filename);
            js_new_callsite_data2(ctx, &csd, name ? name : "", at->line, at->col);
            JS_FreeCString(ctx, name);
        } else {
            struct JSErrorFrame *f = &at->frames[i];
            if (f->kind >= FRAME_ALL) {
                js_callsite_init_data(&csd);
                csd.native = true;
                csd.func_name = JS_NewString(ctx, js_all_names[f->kind - FRAME_ALL]);
                csd.promise_index = f->pc;
            } else {
                sf = js_error_frame(f);
                js_new_callsite_data(ctx, &csd, &sf);
            }
            csd.is_async = f->kind != FRAME_CALL;
        }
        site = js_new_callsite(ctx, &csd);
        if (JS_IsException(site)) {
            js_callsite_free_data(ctx, &csd);
            goto fail;
        }
        if (JS_DefinePropertyValueUint32(ctx, list, n++, site, JS_PROP_C_W_E) < 0)
            goto fail;
    }
    return list;
fail:
    JS_FreeValue(ctx, list);
    return JS_EXCEPTION;
}

/* The engine's own text, for a program that has no other */
static JSValue js_error_text(JSContext *ctx, JSValueConst error, JSErrorPlace *at)
{
    DynBuf buf, where;
    JSValue head = JS_CLASS_ERROR == JS_GetClassID(error) ? js_error_toString(ctx, error, 0, NULL) : JS_ToString(ctx, error), text;
    const char *str;
    int i, line, col;

    if (JS_IsException(head))
        return head;
    js_dbuf_init(ctx, &buf);
    str = JS_ToCString(ctx, head);
    dbuf_putstr(&buf, str ? str : "Error");
    JS_FreeCString(ctx, str);
    JS_FreeValue(ctx, head);
    if (at->in_text) {
        str = JS_AtomToCString(ctx, at->filename);
        dbuf_printf(&buf, "\n    at %s:%d:%d", str ? str : "", at->line, at->col);
        JS_FreeCString(ctx, str);
    }
    for (i = 0; i < at->count; i++) {
        struct JSErrorFrame *f = &at->frames[i];
        const char *func, *type;
        if (f->kind >= FRAME_ALL) {
            dbuf_printf(&buf, "\n    at async %s (index %d)", js_all_names[f->kind - FRAME_ALL], f->pc);
            continue;
        }
        func = get_func_name(ctx, f->func);
        type = f->is_constructor ? NULL : get_stack_frame_type_name(ctx, f->this_val);
        js_dbuf_init(ctx, &where);
        if (f->pc >= 0) {
            JSFunctionBytecode *b = JS_VALUE_GET_OBJ(f->func)->u.func.function_bytecode;
            line = find_line_num(ctx, b, f->pc, &col);
            str = b->filename ? JS_AtomToCString(ctx, b->filename) : NULL;
            dbuf_putstr(&where, str ? str : "<null>");
            JS_FreeCString(ctx, str);
            if (line != -1)
                dbuf_printf(&where, ":%d:%d", line, col);
        }
        dbuf_putc(&where, '\0');
        dbuf_putstr(&buf, f->kind == FRAME_ASYNC ? "\n    at async " : "\n    at ");
        js_format_frame(&buf, f->is_constructor, type, func, f->pc >= 0 && !dbuf_error(&where) ? (const char *)where.buf : NULL);
        dbuf_free(&where);
        JS_FreeCString(ctx, type);
        JS_FreeCString(ctx, func);
    }
    text = dbuf_error(&buf) ? JS_ThrowOutOfMemory(ctx) : JS_NewStringLen(ctx, (char *)buf.buf, buf.size);
    dbuf_free(&buf);
    return text;
}

/* The error that has the stack of an object, and the object that has it: itself or one it inherits from */
static JSObject *js_stack_of(JSValueConst this_val, JSObject **owner)
{
    JSObject *p = JS_VALUE_GET_TAG(this_val) == JS_TAG_OBJECT ? JS_VALUE_GET_OBJ(this_val) : NULL;
    JSProperty *pr;
    for (; p; p = p->shape->proto) {
        *owner = p;
        if (p->class_id == JS_CLASS_ERROR && p->u.error.place && p->u.error.place->captured)
            return p;
        if (find_own_property(&pr, p, JS_ATOM_Private_stack) && JS_VALUE_GET_TAG(pr->u.value) == JS_TAG_OBJECT)
            return JS_VALUE_GET_OBJ(pr->u.value);
    }
    return NULL;
}

static void js_set_stack(JSContext *ctx, JSObject *p, JSValue stack)
{
    JSErrorPlace *at = p->u.error.place;
    JSValue before = p->u.error.stack;
    int i;
    /* the frames go; the first is where it came from */
    for (i = 0; i < at->count && JS_IsUndefined(at->thrown); i++) {
        if (at->frames[i].pc >= 0 && at->frames[i].kind == FRAME_CALL) {
            at->thrown = js_dup(at->frames[i].func);
            at->thrown_pc = at->frames[i].pc;
        }
    }
    at->pending = false;
    p->u.error.stack = stack;
    js_error_free_frames(ctx->rt, at);
    JS_FreeValue(ctx, before);
}

static JSValue js_error_get_stack(JSContext *ctx, JSValueConst this_val)
{
    JSObject *owner, *p = js_stack_of(this_val, &owner);
    JSErrorPlace *at;
    JSValue stack, sites, prepare, error, hold;

    if (!p)
        return JS_UNDEFINED;
    at = p->u.error.place;
    if (!at->pending)
        return js_dup(p->u.error.stack);
    error = js_dup(JS_MKPTR(JS_TAG_OBJECT, owner));
    hold = js_dup(JS_MKPTR(JS_TAG_OBJECT, p));
    stack = JS_EXCEPTION;
    prepare = js_dup(ctx->rt->prepare_stack);
    if (JS_IsFunction(ctx, prepare)) {
        sites = js_error_sites(ctx, at);
        if (!JS_IsException(sites)) {
            JSValueConst args[3] = { ctx->global_obj, error, sites };
            stack = JS_Call(ctx, prepare, JS_UNDEFINED, 3, args);
            JS_FreeValue(ctx, sites);
        }
    } else {
        prepare = JS_IsNull(ctx->error_ctor) ? JS_UNDEFINED : JS_GetProperty(ctx, ctx->error_ctor, JS_ATOM_prepareStackTrace);
        if (JS_IsFunction(ctx, prepare)) {
            sites = js_error_sites(ctx, at);
            if (!JS_IsException(sites)) {
                JSValueConst args[2] = { error, sites };
                stack = JS_Call(ctx, prepare, ctx->error_ctor, 2, args);
                JS_FreeValue(ctx, sites);
            }
        } else if (!JS_IsException(prepare)) {
            stack = js_error_text(ctx, error, at);
        }
    }
    JS_FreeValue(ctx, prepare);
    if (!JS_IsException(stack) && at->pending)
        js_set_stack(ctx, p, js_dup(stack));
    JS_FreeValue(ctx, error);
    JS_FreeValue(ctx, hold);
    return stack;
}

static JSValue js_error_set_stack(JSContext *ctx, JSValueConst this_val, JSValueConst value)
{
    JSObject *owner, *p = js_stack_of(this_val, &owner);
    if (p)
        js_set_stack(ctx, p, js_dup(value));
    return JS_UNDEFINED;
}

static int js_add_stack_accessor(JSContext *ctx)
{
    JSCFunctionType f;
    f.getter = js_error_get_stack;
    ctx->stack_get = JS_NewCFunction2(ctx, f.generic, "", 0, JS_CFUNC_getter, 0);
    f.setter = js_error_set_stack;
    ctx->stack_set = JS_NewCFunction2(ctx, f.generic, "", 1, JS_CFUNC_setter, 0);
    return JS_IsException(ctx->stack_get) || JS_IsException(ctx->stack_set) ? -1 : 0;
}

static JSValue js_error_capture_stack_trace(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (JS_VALUE_GET_TAG(argv[0]) != JS_TAG_OBJECT)
        return JS_ThrowTypeErrorNotAnObject(ctx);
    if (js_capture_stack(ctx, argv[0], argv[1], NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL | JS_BACKTRACE_FLAG_FILTER_FUNC) < 0)
        return JS_EXCEPTION;
    return JS_UNDEFINED;
}

/* prepare(global object, error, call sites) makes every stack from here on (V8's PrepareStackTraceCallback) */
void JS_SetPrepareStack(JSContext *ctx, JSValueConst prepare)
{
    JSValue before = ctx->rt->prepare_stack;
    ctx->rt->prepare_stack = js_dup(prepare);
    JS_FreeValue(ctx, before);
}

/* 1: *name, *text (new values), *line and *col (from 1) are set. 0: not known */
int JS_GetErrorPlace(JSContext *ctx, JSValueConst err, JSValue *name, JSValue *text, int *line, int *col)
{
    JSObject *owner, *p = js_stack_of(err, &owner);
    JSErrorPlace *at = p ? p->u.error.place : js_error_place(ctx, err, false);
    JSFunctionBytecode *b;
    JSValueConst func = JS_UNDEFINED;
    const char *whole, *from, *to, *end;
    int n, pc = 0;

    if (at && at->in_text) {
        if (!at->text)
            return 0;
        *name = JS_AtomToString(ctx, at->filename);
        *text = JS_NewString(ctx, at->text);
        *line = at->line;
        *col = at->col;
        return 1;
    }
    if (at) {
        func = at->thrown;
        pc = at->thrown_pc;
        for (n = 0; n < at->count && JS_IsUndefined(func); n++) {
            if (at->frames[n].pc >= 0 && at->frames[n].kind == FRAME_CALL) {
                func = at->frames[n].func;
                pc = at->frames[n].pc;
            }
        }
    } else if (js_same_value(ctx, err, ctx->rt->thrown)) {
        func = ctx->rt->thrown_by;
        pc = ctx->rt->thrown_pc;
    }
    if (JS_IsUndefined(func))
        return 0;
    b = JS_VALUE_GET_OBJ(func)->u.func.function_bytecode;
    if (!b->code || !(whole = js_code_text(b->code, b->source_pos, 0)))
        return 0;
    end = whole + (b->code->text_len - b->source_pos);
    *line = find_line_num(ctx, b, pc, col);
    from = whole;
    for (n = b->line_num; n < *line && from < end; from++)
        n += *from == '\n';
    if (n != *line)
        return 0;
    if (*line == b->code->first_line)
        *col -= b->code->first_col;
    while (from > b->code->text && from[-1] != '\n')
        from--;
    for (to = from; to < end && *to != '\n' && *to != '\r'; to++)
        continue;
    *name = JS_AtomToString(ctx, b->filename);
    *text = JS_NewStringLen(ctx, from, to - from);
    return 1;
}

/* The text of a compiled script starts there in its file */
void JS_SetScriptStart(JSContext *ctx, JSValueConst func, int line, int col)
{
    JSFunctionBytecode *b;
    if (JS_VALUE_GET_TAG(func) != JS_TAG_FUNCTION_BYTECODE)
        return;
    b = JS_VALUE_GET_PTR(func);
    if (b->code)
        js_code_starts(b->code, line, col);
}

static int js_extra_byte(uint8_t c)
{
    return (c & 0xC0) == 0x80 ? 1 : c >= 0xF0 ? -1 : 0;
}

/* Columns count UTF-16 units, the parser bytes. This follows its place in the line, there and back */
static int js_col(JSParseState *s, const uint8_t *at)
{
    if (s->col_line != s->line_start) {
        s->col_line = s->col_at = s->line_start;
        s->col_extra = 0;
    }
    for (; s->col_at < at; s->col_at++)
        s->col_extra += js_extra_byte(*s->col_at);
    while (s->col_at > at && s->col_at > s->line_start)
        s->col_extra -= js_extra_byte(*--s->col_at);
    return max_int(1, (int)(at - s->eol) - s->col_extra);
}
