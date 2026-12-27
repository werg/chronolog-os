
/* The global object of a vm context. What its scripts declare, set, delete and list is the sandbox's, at that moment;
   what the sandbox does not have comes from the realm's own globals. As V8's interceptors in Node's ContextifyContext. */
typedef struct JSRealmGlobal {
    JSValue sandbox;
    JSValue own; /* the object with the built-in globals */
} JSRealmGlobal;

static JSRealmGlobal *js_realm_global(JSContext *ctx)
{
    JSObject *p = JS_VALUE_GET_OBJ(ctx->global_obj);
    return p->class_id == JS_CLASS_REALM_GLOBAL ? p->u.opaque : NULL;
}

/* What the language declares globals on */
static JSValueConst js_global_own(JSContext *ctx)
{
    JSRealmGlobal *g = js_realm_global(ctx);
    return g ? g->own : ctx->global_obj;
}

/* A variable that is a plain property of the sandbox, NULL if it takes the long way */
static JSProperty *js_realm_plain(JSRealmGlobal *g, JSAtom prop, int flags)
{
    JSObject *p = JS_VALUE_GET_OBJ(g->sandbox);
    JSShapeProperty *prs;
    JSProperty *pr;
    if (p->is_exotic)
        return NULL;
    prs = find_own_property(&pr, p, prop);
    return prs && (prs->flags & (JS_PROP_TMASK | JS_PROP_LENGTH | flags)) == flags ? pr : NULL;
}

static void js_realm_global_finalizer(JSRuntime *rt, JSValueConst val)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(val)->u.opaque;
    if (g) {
        JS_FreeValueRT(rt, g->sandbox);
        JS_FreeValueRT(rt, g->own);
        js_free_rt(rt, g);
    }
}

static void js_realm_global_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(val)->u.opaque;
    if (g) {
        JS_MarkValue(rt, g->sandbox, mark_func);
        JS_MarkValue(rt, g->own, mark_func);
    }
}

static bool js_same_object(JSValueConst a, JSValueConst b)
{
    return JS_VALUE_GET_TAG(a) == JS_TAG_OBJECT && JS_VALUE_GET_TAG(b) == JS_TAG_OBJECT &&
        JS_VALUE_GET_PTR(a) == JS_VALUE_GET_PTR(b);
}

static int js_realm_get_own_property(JSContext *ctx, JSPropertyDescriptor *desc, JSValueConst obj, JSAtom prop)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    int has = JS_GetOwnProperty(ctx, desc, g->sandbox, prop);
    if (has == 0)
        return JS_GetOwnProperty(ctx, desc, g->own, prop);
    if (has > 0 && desc && js_same_object(desc->value, g->sandbox)) {
        JS_FreeValue(ctx, desc->value);
        desc->value = js_dup(obj);
    }
    return has;
}

static int js_realm_get_own_property_names(JSContext *ctx, JSPropertyEnum **ptab, uint32_t *plen, JSValueConst obj)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    JSPropertyEnum *first, *second, *all;
    uint32_t n1, n2, i, n;
    const int flags = JS_GPN_STRING_MASK | JS_GPN_SYMBOL_MASK;

    if (JS_GetOwnPropertyNames(ctx, &first, &n1, g->sandbox, flags) < 0)
        return -1;
    if (JS_GetOwnPropertyNames(ctx, &second, &n2, g->own, flags) < 0) {
        JS_FreePropertyEnum(ctx, first, n1);
        return -1;
    }
    all = js_malloc(ctx, sizeof(*all) * max_int(1, n1 + n2));
    if (!all) {
        JS_FreePropertyEnum(ctx, first, n1);
        JS_FreePropertyEnum(ctx, second, n2);
        return -1;
    }
    memcpy(all, first, sizeof(*all) * n1);
    n = n1;
    for (i = 0; i < n2; i++) {
        int has = JS_GetOwnProperty(ctx, NULL, g->sandbox, second[i].atom);
        if (has == 0) {
            all[n++] = second[i];
        } else {
            JS_FreeAtom(ctx, second[i].atom);
            if (has < 0)
                JS_FreeValue(ctx, JS_GetException(ctx));
        }
    }
    js_free(ctx, first);
    js_free(ctx, second);
    *ptab = all;
    *plen = n;
    return 0;
}

static JSValue js_realm_get(JSContext *ctx, JSValueConst obj, JSAtom prop, JSValueConst receiver, bool throw_ref_error)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    JSProperty *pr = js_realm_plain(g, prop, 0);
    int has;
    if (pr)
        return js_dup(js_same_object(pr->u.value, g->sandbox) ? obj : pr->u.value);
    has = JS_HasProperty(ctx, g->sandbox, prop);
    if (has < 0)
        return JS_EXCEPTION;
    if (has) {
        JSValue val = JS_GetProperty(ctx, g->sandbox, prop);
        if (js_same_object(val, g->sandbox)) {
            JS_FreeValue(ctx, val);
            val = js_dup(obj);
        }
        return val;
    }
    return JS_GetPropertyInternal(ctx, g->own, prop, receiver, throw_ref_error);
}

static JSValue js_realm_get_property(JSContext *ctx, JSValueConst obj, JSAtom prop, JSValueConst receiver)
{
    return js_realm_get(ctx, obj, prop, receiver, false);
}

static int js_realm_has_property(JSContext *ctx, JSValueConst obj, JSAtom prop)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    int has = JS_HasProperty(ctx, g->sandbox, prop);
    return has ? has : JS_HasProperty(ctx, g->own, prop);
}

/* 1: there and cannot be written, 0: there, -1: not there, -2: exception */
static int js_realm_read_only(JSContext *ctx, JSValueConst obj, JSAtom prop)
{
    JSObject *p = JS_VALUE_GET_OBJ(obj);
    JSValue at = js_dup(obj);
    for (;;) {
        JSPropertyDescriptor desc;
        JSValue proto;
        int has = JS_GetOwnProperty(ctx, &desc, at, prop);
        if (has) {
            JS_FreeValue(ctx, at);
            if (has < 0)
                return -2;
            js_free_desc(ctx, &desc);
            return !(desc.flags & (JS_PROP_GETSET | JS_PROP_WRITABLE));
        }
        proto = JS_GetPrototype(ctx, at);
        JS_FreeValue(ctx, at);
        if (JS_IsException(proto))
            return -2;
        at = proto;
        if (JS_VALUE_GET_TAG(at) != JS_TAG_OBJECT || JS_VALUE_GET_OBJ(at) == p) {
            JS_FreeValue(ctx, at);
            return -1;
        }
    }
}

/* A declared variable is on the realm's own object too, where it stays when the sandbox loses it */
static int js_realm_keep(JSContext *ctx, JSRealmGlobal *g, JSAtom prop, JSValueConst value, bool always)
{
    JSPropertyDescriptor desc;
    int has = JS_GetOwnProperty(ctx, &desc, g->own, prop);
    if (has < 0)
        return -1;
    if (has) {
        js_free_desc(ctx, &desc);
        if ((desc.flags & (JS_PROP_GETSET | JS_PROP_WRITABLE)) != JS_PROP_WRITABLE)
            return true;
    } else if (!always) {
        return true;
    }
    return JS_SetPropertyInternal(ctx, g->own, prop, js_dup(value), 0);
}

static int js_realm_set_property(JSContext *ctx, JSValueConst obj, JSAtom prop, JSValueConst value,
                                 JSValueConst receiver, int flags)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    int own, sandbox, done;

    if (!js_same_object(obj, receiver)) /* of an object that inherits from the global one */
        return JS_SetPropertyInternal2(ctx, g->own, prop, js_dup(value), receiver, flags);
    own = js_realm_read_only(ctx, g->own, prop);
    sandbox = own == -2 ? -2 : js_realm_read_only(ctx, g->sandbox, prop);
    if (sandbox == -2)
        return -1;
    if (own == 1)
        return JS_ThrowTypeErrorReadOnly(ctx, flags, prop, obj);
    if (sandbox == 1)
        return js_cannot_redefine(ctx, flags, prop);
    if (own == -1 && sandbox == -1 && JS_AtomGetKind(ctx, prop) != JS_ATOM_KIND_STRING)
        return js_realm_keep(ctx, g, prop, value, true);
    done = JS_SetPropertyInternal(ctx, g->sandbox, prop, js_dup(value), 0);
    return done < 0 ? -1 : js_realm_keep(ctx, g, prop, value, !done);
}

/* A plain variable at once. false: js_realm_set_property() */
static bool js_realm_set_plain(JSContext *ctx, JSAtom prop, JSValueConst value)
{
    JSRealmGlobal *g = js_realm_global(ctx);
    JSProperty *pr, *kept;
    JSShapeProperty *prs;
    if (!g || !(pr = js_realm_plain(g, prop, JS_PROP_WRITABLE)))
        return false;
    prs = find_own_property(&kept, JS_VALUE_GET_OBJ(g->own), prop);
    if (prs && (prs->flags & (JS_PROP_TMASK | JS_PROP_WRITABLE)) != JS_PROP_WRITABLE)
        return false;
    if (prs) {
        JSValue before = pr->u.value;
        pr->u.value = js_dup(value);
        set_value(ctx, &kept->u.value, js_dup(value)); /* may run finalizers, so the last with `kept` */
        JS_FreeValue(ctx, before);
    } else {
        set_value(ctx, &pr->u.value, js_dup(value));
    }
    return true;
}

/* A function that a script declares: on the sandbox as an ordinary property */
static int js_realm_define_function(JSContext *ctx, JSAtom prop, JSValueConst func)
{
    JSRealmGlobal *g = js_realm_global(ctx);
    return g ? JS_DefinePropertyValue(ctx, g->sandbox, prop, js_dup(func), JS_PROP_C_W_E) : true;
}

static int js_realm_define_own_property(JSContext *ctx, JSValueConst obj, JSAtom prop, JSValueConst val,
                                        JSValueConst getter, JSValueConst setter, int flags)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    JSPropertyDescriptor desc;
    int has = JS_GetOwnProperty(ctx, &desc, g->own, prop), done;
    if (has < 0)
        return -1;
    if (has) {
        js_free_desc(ctx, &desc);
        if (!(desc.flags & (JS_PROP_GETSET | JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE)))
            return JS_DefineProperty(ctx, g->own, prop, val, getter, setter, flags);
    }
    done = JS_DefineProperty(ctx, g->sandbox, prop, val, getter, setter, flags);
    if (done <= 0 || JS_AtomGetKind(ctx, prop) != JS_ATOM_KIND_STRING)
        return done;
    return JS_DefineProperty(ctx, g->own, prop, val, getter, setter, flags & ~(JS_PROP_THROW | JS_PROP_THROW_STRICT)) < 0 ? -1 : done;
}

static int js_realm_delete_property(JSContext *ctx, JSValueConst obj, JSAtom prop)
{
    JSRealmGlobal *g = JS_VALUE_GET_OBJ(obj)->u.opaque;
    int done = JS_DeleteProperty(ctx, g->sandbox, prop, 0);
    return done > 0 ? JS_DeleteProperty(ctx, g->own, prop, 0) : done;
}

static const JSClassExoticMethods js_realm_global_methods = {
    .get_own_property = js_realm_get_own_property,
    .get_own_property_names = js_realm_get_own_property_names,
    .delete_property = js_realm_delete_property,
    .define_own_property = js_realm_define_own_property,
    .has_property = js_realm_has_property,
    .get_property = js_realm_get_property,
    .set_property = js_realm_set_property,
};

static const JSClassShortDef js_realm_global_class_def[] = {
    { JS_ATOM_Object, js_realm_global_finalizer, js_realm_global_mark }, /* JS_CLASS_REALM_GLOBAL */
};

int JS_SetGlobalSandbox(JSContext *ctx, JSValueConst sandbox)
{
    JSRuntime *rt = ctx->rt;
    JSRealmGlobal *g;
    JSValue obj, proto;

    if (!JS_IsRegisteredClass(rt, JS_CLASS_REALM_GLOBAL)) {
        if (init_class_range(rt, js_realm_global_class_def, JS_CLASS_REALM_GLOBAL, countof(js_realm_global_class_def)))
            return -1;
        rt->class_array[JS_CLASS_REALM_GLOBAL].exotic = &js_realm_global_methods;
    }
    g = js_malloc(ctx, sizeof(*g));
    if (!g)
        return -1;
    proto = JS_NewObject(ctx); /* V8 has one between it and Object.prototype */
    obj = JS_NewObjectProtoClass(ctx, proto, JS_CLASS_REALM_GLOBAL);
    JS_FreeValue(ctx, proto);
    if (JS_IsException(obj)) {
        js_free(ctx, g);
        return -1;
    }
    g->sandbox = js_dup(sandbox);
    g->own = ctx->global_obj;
    JS_VALUE_GET_OBJ(obj)->u.opaque = g;
    ctx->global_obj = obj;
    return JS_DefinePropertyValue(ctx, g->own, JS_ATOM_globalThis, js_dup(obj), JS_PROP_CONFIGURABLE | JS_PROP_WRITABLE);
}

/* The context whose queue a job belongs to: that of the function it calls */
static JSContext *js_job_context(JSContext *ctx, JSValueConst func)
{
    JSContext *realm;
    if (JS_VALUE_GET_TAG(func) != JS_TAG_OBJECT)
        return ctx;
    if (JS_VALUE_GET_OBJ(func)->class_id == JS_CLASS_ASYNC_FUNCTION_RESOLVE ||
        JS_VALUE_GET_OBJ(func)->class_id == JS_CLASS_ASYNC_FUNCTION_REJECT) {
        JSAsyncFunctionData *s = JS_VALUE_GET_OBJ(func)->u.async_function_data;
        return s && s->is_active ? js_job_context(ctx, s->func_state.frame.cur_func) : ctx;
    }
    realm = JS_GetFunctionRealm(ctx, func);
    if (!realm)
        JS_FreeValue(ctx, JS_GetException(ctx));
    return realm ? realm : ctx;
}

/* vm's microtaskMode 'afterEvaluate': the context has a queue of its own, run by JS_RunOwnJobs() only */
void JS_SetOwnJobs(JSContext *ctx)
{
    ctx->has_own_jobs = true;
}

void JS_DisallowCodeFromStrings(JSContext *ctx)
{
    ctx->no_code_from_strings = true;
}

static void js_free_own_jobs(JSContext *ctx)
{
    struct list_head *el, *el1;
    int i;
    list_for_each_safe(el, el1, &ctx->own_jobs) {
        JSJobEntry *e = list_entry(el, JSJobEntry, link);
        list_del(&e->link);
        for (i = 0; i < e->argc; i++)
            JS_FreeValue(ctx, e->argv[i]);
        js_free(ctx, e);
    }
}

/* 0, or -1 if a job was interrupted; those that were left are dropped then */
int JS_RunOwnJobs(JSContext *ctx)
{
    JSRuntime *rt = ctx->rt;
    int i, ret = 0;
    JS_DupContext(ctx);
    while (!list_empty(&ctx->own_jobs)) {
        JSJobEntry *e = list_entry(ctx->own_jobs.next, JSJobEntry, link);
        JSValue res;
        list_del(&e->link);
        rt->executing_job_depth++;
        res = e->job_func(ctx, e->argc, vc(e->argv));
        rt->executing_job_depth--;
        for (i = 0; i < e->argc; i++)
            JS_FreeValue(ctx, e->argv[i]);
        js_free(ctx, e);
        if (JS_IsException(res)) {
            js_free_own_jobs(ctx);
            ret = -1;
            break;
        }
        JS_FreeValue(ctx, res);
    }
    JS_FreeContext(ctx);
    return ret;
}

/* The code that runs: that of the nearest function with bytecode */
static JSCode *js_running_code(JSContext *ctx)
{
    JSStackFrame *sf;
    for (sf = ctx->rt->current_stack_frame; sf; sf = sf->prev_frame) {
        if (JS_VALUE_GET_TAG(sf->cur_func) == JS_TAG_OBJECT && js_class_has_bytecode(JS_VALUE_GET_OBJ(sf->cur_func)->class_id))
            return JS_VALUE_GET_OBJ(sf->cur_func)->u.func.function_bytecode->code;
    }
    return NULL;
}

/* `symbol` names the script that `func` was compiled from, to the host. All of its functions have it, and the code that
   they make with eval() and Function() */
int JS_SetScriptId(JSContext *ctx, JSValueConst func, JSValueConst symbol)
{
    JSFunctionBytecode *b;
    JSAtom id;
    if (JS_VALUE_GET_TAG(func) == JS_TAG_MODULE)
        return JS_SetScriptId(ctx, ((JSModuleDef *)JS_VALUE_GET_PTR(func))->func_obj, symbol);
    if (JS_VALUE_GET_TAG(func) == JS_TAG_FUNCTION_BYTECODE)
        b = JS_VALUE_GET_PTR(func);
    else if (JS_VALUE_GET_TAG(func) == JS_TAG_OBJECT && js_class_has_bytecode(JS_VALUE_GET_OBJ(func)->class_id))
        b = JS_VALUE_GET_OBJ(func)->u.func.function_bytecode;
    else
        return 0;
    if (!b->code || !JS_IsSymbol(symbol))
        return 0;
    id = JS_ValueToAtom(ctx, symbol);
    if (id == JS_ATOM_NULL)
        return -1;
    JS_FreeAtom(ctx, b->code->script_id);
    b->code->script_id = id;
    return 0;
}

/* Of the code that runs; undefined if it has none */
JSValue JS_GetScriptId(JSContext *ctx)
{
    JSCode *code = js_running_code(ctx);
    return code && code->script_id != JS_ATOM_NULL ? JS_AtomToValue(ctx, code->script_id) : JS_UNDEFINED;
}
