# Atomics.waitAsync, and notifications between JavaScript and WebAssembly: both wait at the same places of shared memory (Emscripten's threads use all of these)
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,('    struct list_head job_list; /* list of JSJobEntry.link */\n','''    struct list_head job_list; /* list of JSJobEntry.link */
    struct list_head atomics_done; /* JSAtomicsWaiter.link of waitAsync whose promises this thread is to settle; under js_atomics_mutex, as the next two */
    JSAtomicsPost *atomics_post;
    void *atomics_opaque;
    uintptr_t atomics_number;
'''),
('''    init_list_head(&rt->job_list);

    JS_RunGC(rt);
''','''    init_list_head(&rt->job_list);
#ifdef CONFIG_ATOMICS
    js_atomics_drop(rt);
#endif

    JS_RunGC(rt);
'''),
('void JS_FreeRuntime(JSRuntime *rt)\n{','''#ifdef CONFIG_ATOMICS
static void js_atomics_drop(JSRuntime *rt);
#endif

void JS_FreeRuntime(JSRuntime *rt)
{'''),
('''    int32_t *ptr;
} JSAtomicsWaiter;
''','''    int32_t *ptr;
    JSRuntime *rt; /* of waitAsync, or NULL: then the rest is not there */
    JSContext *ctx;
    JSValue array, resolve; /* the array keeps the memory */
    uintptr_t number; /* names it for the time limit, for its address may be another's by then */
    bool timed_out;
} JSAtomicsWaiter;
'''),
('''static JSValue js_atomics_wait(JSContext *ctx,
                               JSValueConst this_obj,
                               int argc, JSValueConst *argv)
{
''','''/* The next `count` waiters at `ptr` go on; js_atomics_mutex is held */
static int js_atomics_wake_locked(void *ptr, int count)
{
    struct list_head *el, *el1;
    int n = 0;

    list_for_each_safe(el, el1, &js_atomics_waiter_list) {
        JSAtomicsWaiter *waiter = list_entry(el, JSAtomicsWaiter, link);
        if (n >= count)
            break;
        if (waiter->ptr != ptr)
            continue;
        list_del(&waiter->link);
        waiter->linked = false;
        n++;
        if (waiter->rt) {
            JSRuntime *rt = waiter->rt;
            bool first = list_empty(&rt->atomics_done);
            list_add_tail(&waiter->link, &rt->atomics_done);
            if (first && rt->atomics_post)
                rt->atomics_post(rt->atomics_opaque, 0, 0);
        } else {
            js_cond_signal(&waiter->cond);
        }
    }
    return n;
}

/* for memory.atomic.notify, whose own waiters come first */
int JS_AtomicsWake(void *ptr, int count);
int JS_AtomicsWake(void *ptr, int count)
{
    int n;
    js_mutex_lock(&js_atomics_mutex);
    n = js_atomics_wake_locked(ptr, count);
    js_mutex_unlock(&js_atomics_mutex);
    return n;
}

void JS_SetAtomicsPost(JSRuntime *rt, JSAtomicsPost *post, void *opaque)
{
    js_mutex_lock(&js_atomics_mutex);
    rt->atomics_post = post;
    rt->atomics_opaque = opaque;
    js_mutex_unlock(&js_atomics_mutex);
}

static void js_atomics_free_later(JSRuntime *rt, JSAtomicsWaiter *waiter)
{
    JS_FreeValueRT(rt, waiter->array);
    JS_FreeValueRT(rt, waiter->resolve);
    JS_FreeContext(waiter->ctx);
    js_free_rt(rt, waiter);
}

void JS_AtomicsSettle(JSRuntime *rt, uintptr_t timed_out)
{
    struct list_head *el, *el1;

    js_mutex_lock(&js_atomics_mutex);
    if (timed_out) {
        /* one that was notified before is no longer in the list, and may be gone */
        list_for_each_safe(el, el1, &js_atomics_waiter_list) {
            JSAtomicsWaiter *waiter = list_entry(el, JSAtomicsWaiter, link);
            if (waiter->rt == rt && waiter->number == timed_out) {
                waiter->timed_out = true;
                list_del(&waiter->link);
                list_add_tail(&waiter->link, &rt->atomics_done);
                break;
            }
        }
    }
    while (!list_empty(&rt->atomics_done)) {
        JSAtomicsWaiter *waiter = list_entry(rt->atomics_done.next, JSAtomicsWaiter, link);
        JSContext *ctx = waiter->ctx;
        JSValue how, ret;
        list_del(&waiter->link);
        js_mutex_unlock(&js_atomics_mutex);
        how = JS_AtomToString(ctx, waiter->timed_out ? JS_ATOM_timed_out : JS_ATOM_ok);
        ret = JS_Call(ctx, waiter->resolve, JS_UNDEFINED, 1, vc(&how));
        if (JS_IsException(ret))
            JS_FreeValue(ctx, JS_GetException(ctx));
        JS_FreeValue(ctx, ret);
        JS_FreeValue(ctx, how);
        js_atomics_free_later(rt, waiter);
        js_mutex_lock(&js_atomics_mutex);
    }
    js_mutex_unlock(&js_atomics_mutex);
}

static void js_atomics_drop(JSRuntime *rt)
{
    struct list_head *el, *el1, mine;

    /* a runtime without Atomics may come before the lock is made */
    js_once(&js_atomics_once, js__atomics_init);
    init_list_head(&mine);
    js_mutex_lock(&js_atomics_mutex);
    rt->atomics_post = NULL;
    list_for_each_safe(el, el1, &js_atomics_waiter_list) {
        if (list_entry(el, JSAtomicsWaiter, link)->rt == rt) {
            list_del(el);
            list_add_tail(el, &mine);
        }
    }
    list_for_each_safe(el, el1, &rt->atomics_done) {
        list_del(el);
        list_add_tail(el, &mine);
    }
    js_mutex_unlock(&js_atomics_mutex);
    list_for_each_safe(el, el1, &mine)
        js_atomics_free_later(rt, list_entry(el, JSAtomicsWaiter, link));
}

/* what waitAsync gives back; takes `value` */
static JSValue js_atomics_async_result(JSContext *ctx, bool async, JSValue value)
{
    JSValue obj = JS_NewObject(ctx);
    if (JS_IsException(obj)) {
        JS_FreeValue(ctx, value);
        return obj;
    }
    if (JS_DefinePropertyValue(ctx, obj, JS_ATOM_async, js_bool(async), JS_PROP_C_W_E) < 0 ||
        JS_DefinePropertyValue(ctx, obj, JS_ATOM_value, value, JS_PROP_C_W_E) < 0) {
        JS_FreeValue(ctx, obj);
        return JS_EXCEPTION;
    }
    return obj;
}

/* magic: waitAsync */
static JSValue js_atomics_wait(JSContext *ctx,
                               JSValueConst this_obj,
                               int argc, JSValueConst *argv, int async)
{
'''),
('    if (!ctx->rt->can_block)\n        return JS_ThrowTypeError(ctx, "cannot block in this thread");','    if (!async && !ctx->rt->can_block)\n        return JS_ThrowTypeError(ctx, "cannot block in this thread");'),
('''    if (res) {
        js_mutex_unlock(&js_atomics_mutex);
        return JS_AtomToString(ctx, JS_ATOM_not_equal);
    }

    waiter = &waiter_s;
''','''    if (res) {
        js_mutex_unlock(&js_atomics_mutex);
        value = JS_AtomToString(ctx, JS_ATOM_not_equal);
        return async ? js_atomics_async_result(ctx, false, value) : value;
    }
    if (async) {
        JSValue funcs[2];
        js_mutex_unlock(&js_atomics_mutex);
        if (timeout == 0)
            return js_atomics_async_result(ctx, false, JS_AtomToString(ctx, JS_ATOM_timed_out));
        waiter = js_mallocz(ctx, sizeof(*waiter));
        if (!waiter)
            return JS_EXCEPTION;
        value = JS_NewPromiseCapability(ctx, funcs);
        if (JS_IsException(value)) {
            js_free(ctx, waiter);
            return value;
        }
        JS_FreeValue(ctx, funcs[1]);
        waiter->ptr = ptr;
        waiter->rt = ctx->rt;
        waiter->ctx = JS_DupContext(ctx);
        waiter->array = js_dup(argv[0]);
        waiter->resolve = funcs[0];
        /* the promise was made without the lock: look again */
        js_mutex_lock(&js_atomics_mutex);
        if (size_log2 == 3)
            res = __atomic_load_n((int64_t *)ptr, __ATOMIC_SEQ_CST) != v;
        else
            res = __atomic_load_n((int32_t *)ptr, __ATOMIC_SEQ_CST) != v;
        if (res) {
            js_mutex_unlock(&js_atomics_mutex);
            js_atomics_free_later(ctx->rt, waiter);
            JS_FreeValue(ctx, value);
            return js_atomics_async_result(ctx, false, JS_AtomToString(ctx, JS_ATOM_not_equal));
        }
        waiter->linked = true;
        waiter->number = ++ctx->rt->atomics_number;
        if (waiter->number == 0)
            waiter->number = ++ctx->rt->atomics_number;
        list_add_tail(&waiter->link, &js_atomics_waiter_list);
        /* a wait of a century is one without an end */
        if (timeout < INT64_C(3155760000000) && ctx->rt->atomics_post)
            ctx->rt->atomics_post(ctx->rt->atomics_opaque, waiter->number, timeout);
        js_mutex_unlock(&js_atomics_mutex);
        return js_atomics_async_result(ctx, true, value);
    }

    waiter = &waiter_s;
    waiter->rt = NULL;
'''),
('    int ret, size_log2, res;\n    double d;\n\n    p = js_atomics_get_buf(ctx, argv[0], argv[1], NULL, &idx, 2);','    int ret, size_log2, res;\n    double d;\n    JSValue value;\n\n    p = js_atomics_get_buf(ctx, argv[0], argv[1], NULL, &idx, 2);'),
('    struct list_head *el, *el1, waiter_list;\n    int size_log2;\n    int count;','    int size_log2;\n    int count;'),
('    JSArrayBuffer *abuf;\n    JSAtomicsWaiter *waiter;\n','    JSArrayBuffer *abuf;\n'),
('''        js_mutex_lock(&js_atomics_mutex);
        init_list_head(&waiter_list);
        list_for_each_safe(el, el1, &js_atomics_waiter_list) {
            waiter = list_entry(el, JSAtomicsWaiter, link);
            if (waiter->ptr == ptr) {
                list_del(&waiter->link);
                waiter->linked = false;
                list_add_tail(&waiter->link, &waiter_list);
                n++;
                if (n >= count)
                    break;
            }
        }
        list_for_each(el, &waiter_list) {
            waiter = list_entry(el, JSAtomicsWaiter, link);
            js_cond_signal(&waiter->cond);
        }
        js_mutex_unlock(&js_atomics_mutex);
''','''        n = JS_AtomicsWake(ptr, count);
#ifdef __wasm_atomics__
        /* WebAssembly waits with memory.atomic.wait */
        if (n < count)
            n += __builtin_wasm_memory_atomic_notify((int *)ptr, count - n);
#endif
'''),
('    JS_CFUNC_DEF(&builtin[JS_ATOM_wait], 4, js_atomics_wait ),','    JS_CFUNC_MAGIC_DEF(&builtin[JS_ATOM_wait], 4, js_atomics_wait, 0 ),\n    JS_CFUNC_MAGIC_DEF("waitAsync", 4, js_atomics_wait, 1 ),'),
('static js_mutex_t js_atomics_mutex;\n','static js_mutex_t js_atomics_mutex;\nstatic void js__atomics_init(void);\n'))
s=open(Q).read(); a='    init_list_head(&rt->job_list);\n\n'; i=s.index('    init_list_head(&rt->job_list);\n'); s=s[:i]+'    init_list_head(&rt->atomics_done);\n'+s[i:]; open(Q,'w').write(s)
sub('napi/quickjs/deps/quickjs/quickjs.h',('JS_EXTERN void JS_SetCanBlock(','''/* Atomics.waitAsync: `post` is called from any thread and has the runtime's own call JS_AtomicsSettle(rt, timed_out) after `ms`. It must not call the engine. */
typedef void JSAtomicsPost(void *opaque, uintptr_t timed_out, int64_t ms);
JS_EXTERN void JS_SetAtomicsPost(JSRuntime *rt, JSAtomicsPost *post, void *opaque);
JS_EXTERN void JS_AtomicsSettle(JSRuntime *rt, uintptr_t timed_out);
JS_EXTERN void JS_SetCanBlock('''))
A='napi/quickjs/src/internal/napi_agent.cc'
sub(A,('''  embedder_hooks_ = hooks;
  embedder_hooks_attached_ = true;
''','''  embedder_hooks_ = hooks;
  embedder_hooks_attached_ = true;
  if (hooks.enqueue_foreground_task_callback != nullptr)
    JS_SetAtomicsPost(runtime_, [](void *opaque, uintptr_t timed_out, int64_t ms) {
      const auto &h = static_cast<napi_agent__ *>(opaque)->embedder_hooks_;
      h.enqueue_foreground_task_callback(h.data, [](napi_env env, void *which) { JS_AtomicsSettle(napi_util__::runtime(env), reinterpret_cast<uintptr_t>(which)); },
                                         reinterpret_cast<void *>(timed_out), nullptr, static_cast<uint64_t>(ms));
    }, this);
'''))
sub('napi/quickjs/src/internal/napi_env.cc',('  closing_ = true;\n  for (auto made','  closing_ = true;\n  if (is_principal())\n    JS_SetAtomicsPost(agent_->runtime(), nullptr, nullptr);\n  for (auto made'))
# A task of the platform is a callback of its own: ticks and promise jobs follow it, as in Node
P='src/edge_runtime_platform_v8.cc'
sub(P,('void RunScheduledForegroundTask(uv_timer_t* handle) {','''void RunAsCallback(napi_env env, const PlatformTask& task) {
  napi_callback_scope scope = nullptr;
  napi_value resource = nullptr;
  if (napi_create_object(env, &resource) == napi_ok) (void)napi_open_callback_scope(env, resource, nullptr, &scope);
  task.callback(env, task.data);
  if (scope != nullptr) (void)napi_close_callback_scope(env, scope);
}

void RunScheduledForegroundTask(uv_timer_t* handle) {'''),
('    scheduled->task.callback(state->env, scheduled->task.data);\n','    RunAsCallback(state->env, scheduled->task);\n'),
('    task.callback(state->env, task.data);\n    ++ran;','    RunAsCallback(state->env, task);\n    ++ran;'))
