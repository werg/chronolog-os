# --- vm contexts: the global object of a context is the sandbox itself (realm.c). Edge copied the variables in before each
# script and out after it, so what a timer or a promise changed later was lost, and all that an exception left behind
Q='napi/quickjs/deps/quickjs/'
s=open(Q+'quickjs.c').read(); open(Q+'quickjs.c','w').write(s+open(os.path.join(HERE,'patches','realm.c')).read())
sub(Q+'quickjs.c',('#define JS_ERROR_MAP(X)     \\\n','#define JS_ERROR_MAP(X)     \\\n    X(Eval, EVAL)           \\\n'),('    JS_CLASS_RAWJSON,\n\n    JS_CLASS_INIT_COUNT,','    JS_CLASS_RAWJSON,\n    JS_CLASS_REALM_GLOBAL,\n\n    JS_CLASS_INIT_COUNT,'),
('    int64_t monotonic_origin; // for performance.now()\n\n    uint64_t random_state;','    int64_t monotonic_origin; // for performance.now()\n\n    struct list_head own_jobs; /* list of JSJobEntry.link, whose ctx is this one, uncounted */\n    bool has_own_jobs, no_code_from_strings;\n\n    uint64_t random_state;'),
('static JSValue JS_EvalObject(JSContext *ctx, JSValueConst this_obj,\n                             JSValueConst val, int flags, int scope_idx);\n','''static JSValue JS_EvalObject(JSContext *ctx, JSValueConst this_obj,
                             JSValueConst val, int flags, int scope_idx);
struct JSRealmGlobal;
static struct JSRealmGlobal *js_realm_global(JSContext *ctx);
static JSValueConst js_global_own(JSContext *ctx);
static bool js_realm_set_plain(JSContext *ctx, JSAtom prop, JSValueConst value);
static int js_realm_define_function(JSContext *ctx, JSAtom prop, JSValueConst func);
static int js_cannot_redefine(JSContext *ctx, int flags, JSAtom prop);
static JSCode *js_running_code(JSContext *ctx);
static JSValue js_realm_get(JSContext *ctx, JSValueConst obj, JSAtom prop, JSValueConst receiver, bool throw_ref_error);
static JSContext *js_job_context(JSContext *ctx, JSValueConst func);
static void js_free_own_jobs(JSContext *ctx);
'''),
('    init_list_head(&ctx->loaded_modules);\n    if (js_random_bytes(','    init_list_head(&ctx->loaded_modules);\n    init_list_head(&ctx->own_jobs);\n    if (js_random_bytes('),
('    JS_MarkValue(rt, ctx->global_obj, mark_func);\n','''    list_for_each(el, &ctx->own_jobs) {
        JSJobEntry *e = list_entry(el, JSJobEntry, link);
        for(i = 0; i < e->argc; i++)
            JS_MarkValue(rt, e->argv[i], mark_func);
    }
    JS_MarkValue(rt, ctx->global_obj, mark_func);
'''),
('    js_free_modules(ctx, JS_FREE_MODULE_ALL);\n\n    JS_FreeValue(ctx, ctx->global_obj);','    js_free_modules(ctx, JS_FREE_MODULE_ALL);\n    js_free_own_jobs(ctx);\n\n    JS_FreeValue(ctx, ctx->global_obj);'),
('    e->ctx = JS_DupContext(ctx);\n','    e->ctx = ctx->has_own_jobs ? ctx : JS_DupContext(ctx);\n'),
('    list_add_tail(&e->link, &rt->job_list);\n    return 0;','    list_add_tail(&e->link, ctx->has_own_jobs ? &ctx->own_jobs : &rt->job_list);\n    return 0;'),
('        args[4] = value;\n        JS_EnqueueJob(ctx, promise_reaction_job','        args[4] = value;\n        JS_EnqueueJob(js_job_context(ctx, rd->handler), promise_reaction_job'),
('        args[4] = s->promise_result;\n        JS_EnqueueJob(ctx, promise_reaction_job','        args[4] = s->promise_result;\n        JS_EnqueueJob(js_job_context(ctx, rd->handler), promise_reaction_job'),
('        JS_EnqueueJob(ctx, js_promise_resolve_thenable_job','        JS_EnqueueJob(js_job_context(ctx, then), js_promise_resolve_thenable_job'),
('''    JSRuntime *rt = ctx->rt;

    if (!rt->dynamic_code_hooks.ensure_can_compile)''','''    JSRuntime *rt = ctx->rt;

    if (unlikely(ctx->no_code_from_strings)) {
        JS_ThrowEvalError(ctx, "Code generation from strings disallowed for this context");
        return -1;
    }
    if (!rt->dynamic_code_hooks.ensure_can_compile)'''),
('''    return JS_GetPropertyInternal(ctx, ctx->global_obj, prop,
                                 ctx->global_obj, throw_ref_error);''','''    if (js_realm_global(ctx))
        return js_realm_get(ctx, ctx->global_obj, prop, ctx->global_obj, throw_ref_error);
    return JS_GetPropertyInternal(ctx, ctx->global_obj, prop,
                                 ctx->global_obj, throw_ref_error);'''),
('''static int JS_CheckDefineGlobalVar(JSContext *ctx, JSAtom prop, int flags)
{
    JSObject *p;
    JSShapeProperty *prs;

    p = JS_VALUE_GET_OBJ(ctx->global_obj);''','''static int JS_CheckDefineGlobalVar(JSContext *ctx, JSAtom prop, int flags)
{
    JSObject *p;
    JSShapeProperty *prs;

    p = JS_VALUE_GET_OBJ(js_global_own(ctx));'''),
('''        p = JS_VALUE_GET_OBJ(ctx->global_obj);
        flags = JS_PROP_ENUMERABLE | JS_PROP_WRITABLE |
            (def_flags & JS_PROP_CONFIGURABLE);''','''        p = JS_VALUE_GET_OBJ(js_global_own(ctx));
        flags = JS_PROP_ENUMERABLE | JS_PROP_WRITABLE |
            (def_flags & JS_PROP_CONFIGURABLE);'''),
('''    p = JS_VALUE_GET_OBJ(ctx->global_obj);
    prs = find_own_property1(p, prop);
    flags = JS_PROP_HAS_VALUE | JS_PROP_THROW;''','''    if (js_realm_define_function(ctx, prop, func) < 0)
        return -1;
    p = JS_VALUE_GET_OBJ(js_global_own(ctx));
    prs = find_own_property1(p, prop);
    flags = JS_PROP_HAS_VALUE | JS_PROP_THROW;'''),
('''    if (JS_DefineProperty(ctx, ctx->global_obj, prop, func,
                          JS_UNDEFINED, JS_UNDEFINED, flags) < 0)''','''    if (JS_DefineProperty(ctx, js_global_own(ctx), prop, func,
                          JS_UNDEFINED, JS_UNDEFINED, flags) < 0)'''),
('''    /* slow path */
    ret = JS_HasProperty(ctx, ctx->global_obj, prop);''','''    if (js_realm_set_plain(ctx, prop, val)) {
        JS_FreeValue(ctx, val);
        return 0;
    }
    /* slow path */
    ret = JS_HasProperty(ctx, ctx->global_obj, prop);'''),
# Not of the language
('    JS_PROP_STRING_DEF(&builtin[JS_ATOM_Symbol_toStringTag], "global", JS_PROP_CONFIGURABLE ),\n',''),
('        JS_NewGlobalCConstructor2(ctx, func_obj, native_error_name[i],\n                                  ctx->native_error_proto[i]);','''        if (i == JS_INTERNAL_ERROR) { /* no global of the language */
            JS_SetConstructor(ctx, func_obj, ctx->native_error_proto[i]);
            JS_FreeValue(ctx, func_obj);
            continue;
        }
        JS_NewGlobalCConstructor2(ctx, func_obj, native_error_name[i],
                                  ctx->native_error_proto[i]);'''),
# Which script a function is of
('    size_t text_len;\n    BCReaderState reader;','    size_t text_len;\n    JSAtom script_id; /* JS_SetScriptId() */\n    BCReaderState reader;'),
('    js_free_rt(rt, code->text);\n    if (code->owner.release)','    js_free_rt(rt, code->text);\n    JS_FreeAtomRT(rt, code->script_id);\n    if (code->owner.release)'),
('''        js_free(ctx, code);
        return NULL;
    }
    return code;''','''        js_free(ctx, code);
        return NULL;
    }
    if (js_running_code(ctx))
        code->script_id = JS_DupAtom(ctx, js_running_code(ctx)->script_id);
    return code;'''),
('static int check_define_prop_flags' if False else 'static bool check_define_prop_flags(','''static int js_cannot_redefine(JSContext *ctx, int flags, JSAtom prop)
{
    char name[ATOM_GET_STR_BUF_SIZE];
    return JS_ThrowTypeErrorOrFalse(ctx, flags, "Cannot redefine property: %s", JS_AtomGetStr(ctx, name, sizeof(name), prop));
}

static bool check_define_prop_flags('''),
('''        not_configurable:
            return JS_ThrowTypeErrorOrFalse(ctx, flags, "property is not configurable");''','''        not_configurable:
            return js_cannot_redefine(ctx, flags, prop);'''),
('''            fail:
                return JS_ThrowTypeErrorOrFalse(ctx, flags, "property is not configurable");''','''            fail:
                return js_cannot_redefine(ctx, flags, prop);'''))
# A private symbol is a property of the object itself: no proxy or realm hears of it, and a frozen object takes it
own='JS_AtomGetKind(ctx, prop) != JS_ATOM_KIND_PRIVATE'
sub(Q+'quickjs.c',('''        if (unlikely(p->is_exotic)) {
            /* exotic behaviors */''','''        if (unlikely(p->is_exotic) && '''+own+''') {
            /* exotic behaviors */'''),
('''    if (p->is_exotic) {
        if (p->fast_array) {
            /* specific case for fast arrays */''','''    if (p->is_exotic && '''+own+''') {
        if (p->fast_array) {
            /* specific case for fast arrays */'''),
('''        if (p->is_exotic) {
            const JSClassExoticMethods *em = ctx->rt->class_array[p->class_id].exotic;
            if (em && em->has_property) {''','''        if (p->is_exotic && '''+own+''') {
            const JSClassExoticMethods *em = ctx->rt->class_array[p->class_id].exotic;
            if (em && em->has_property) {'''),
('''    if (p->is_exotic) {
        if (p->fast_array) {
            uint32_t idx;
            if (JS_AtomIsArrayIndex(ctx, &idx, atom) &&''','''    if (p->is_exotic && JS_AtomGetKind(ctx, atom) != JS_ATOM_KIND_PRIVATE) {
        if (p->fast_array) {
            uint32_t idx;
            if (JS_AtomIsArrayIndex(ctx, &idx, atom) &&'''),
('        if (p1->is_exotic) {\n            if (p1->fast_array) {','        if (p1->is_exotic && '+own+') {\n            if (p1->fast_array) {'),
('''        if (unlikely(!p->extensible)) {
            char name[ATOM_GET_STR_BUF_SIZE];
            JS_AtomGetStr(ctx, name, sizeof(name), prop);
            ret = JS_ThrowTypeErrorOrFalse(ctx, flags, "Cannot add property''','''        if (unlikely(!p->extensible) && '''+own+''') {
            char name[ATOM_GET_STR_BUF_SIZE];
            JS_AtomGetStr(ctx, name, sizeof(name), prop);
            ret = JS_ThrowTypeErrorOrFalse(ctx, flags, "Cannot add property'''),
('    /* add a new property or modify an existing exotic one */\n    if (p->is_exotic) {','    /* add a new property or modify an existing exotic one */\n    if (p->is_exotic && '+own+') {'),
('    if (!p->extensible) {\n    not_extensible:','    if (!p->extensible && '+own+') {\n    not_extensible:'))
sub(Q+'quickjs.h',('JS_EXTERN JSValue JS_NewStringUTF16(','''JS_EXTERN JSValue JS_ThrowEvalError(JSContext *ctx, const char *fmt, ...);
JS_EXTERN JSValue JS_NewEvalError(JSContext *ctx, const char *fmt, ...);
JS_EXTERN int JS_SetScriptId(JSContext *ctx, JSValueConst func, JSValueConst symbol);
JS_EXTERN JSValue JS_GetScriptId(JSContext *ctx);
/* The scripts of `ctx` use `sandbox` as their global object */
JS_EXTERN int JS_SetGlobalSandbox(JSContext *ctx, JSValueConst sandbox);
/* Its jobs wait for JS_RunOwnJobs() */
JS_EXTERN void JS_SetOwnJobs(JSContext *ctx);
JS_EXTERN int JS_RunOwnJobs(JSContext *ctx);
/* eval() and Function() throw EvalError in it */
JS_EXTERN void JS_DisallowCodeFromStrings(JSContext *ctx);
JS_EXTERN JSValue JS_NewStringUTF16('''))
C='napi/quickjs/src/internal/napi_contextify.cc'
def cut(s,a,b):
    i=s.index(a); j=s.index(b,i); return s[:i]+s[j:]
s=open(C).read()
s=cut(s,'        bool atom_equals_cstr(','    } // namespace\n')
s=cut(s,'        bool has_baseline_atom(','        napi_env env = nullptr;\n').replace('        std::vector<JSAtom> baseline_atoms;\n','')
s=s.replace('''            for (JSAtom atom : baseline_atoms)
                JS_FreeAtomRT(rt, atom);
            baseline_atoms.clear();
''','')
s=cut(s,'    napi_status copy_own_properties_between_contexts(','    napi_contextify__::context_record *napi_contextify__::find_live_record(')
s=cut(s,'        napi_status define_contextify_internal_property(','        bool is_same_object(')
s=cut(s,'        constexpr int k_contextify_internal_property_flags =','        bool is_same_object(')
s=cut(s,'        if (record->has_sandbox())\n        {\n            napi_status status = define_contextify_internal_property(','        // The handle is valid while the current scope holds the key.')
s=cut(s,'    // The live sandbox realm whose context is `ctx`, or null.\n','    napi_status napi_contextify__::run_script(')
open(C,'w').write(s)
sub(C,('''        auto record = std::make_unique<context_record>(env_,
''','''        // Not the language's, so not in a new context
        for (const char *name : {"performance", "DOMException", "btoa", "atob", "queueMicrotask", "navigator"})
        {
            JSAtom atom = JS_NewAtom(child_ctx, name);
            JS_DeleteProperty(child_ctx, child_global, atom, 0);
            JS_FreeAtom(child_ctx, atom);
        }
        if (JS_IsObject(sandbox_or_undefined))
        {
            const bool set = JS_SetGlobalSandbox(child_ctx, sandbox_or_undefined) >= 0;
            JS_FreeValue(child_ctx, child_global);
            child_global = JS_GetGlobalObject(child_ctx);
            if (!set)
            {
                JS_FreeValue(child_ctx, child_global);
                JS_SetContextOpaque(child_ctx, nullptr);
                JS_FreeContext(child_ctx);
                return nullptr;
            }
        }

        auto record = std::make_unique<context_record>(env_,
'''),
('''                linked = !raw->has_sandbox() ||
                         JS_DefinePropertyValue(child_ctx, raw->global, sandbox_link_atom_,
                                                JS_DupValue(child_ctx, raw->sandbox),
                                                k_contextify_link_flags) > 0;
''','                linked = true;\n'),
('        if (!linked || (raw->has_sandbox() && collect_global_baseline(raw) != napi_ok) ||\n','        if (!linked ||\n'),
('''            if (raw->anchored)
            {
                JS_DeleteProperty(ctx_, key, context_link_atom_, 0);
                JS_DeleteProperty(child_ctx, raw->global, sandbox_link_atom_, 0);
            }
''','''            if (raw->anchored)
                JS_DeleteProperty(ctx_, key, context_link_atom_, 0);
'''),
('''        // QuickJS has no per-realm code-generation switches or microtask
        // queues, so those options are ignored. No provider uses name or
        // origin either.
''','''        // WebAssembly is shared with the main context, so allow_code_gen_wasm is not kept. No provider uses name or
        // origin.
'''),
('''            return napi_util__::return_pending_if_caught(env_, "Failed to create QuickJS context");
''','''            return napi_util__::return_pending_if_caught(env_, "Failed to create QuickJS context");
        if (options.own_microtask_queue)
            JS_SetOwnJobs(record->ctx);
        if (!options.allow_code_gen_strings)
            JS_DisallowCodeFromStrings(record->ctx);
'''),
('''            napi_status sync_status = record->has_sandbox() ? sync_sandbox_to_context(record) : napi_ok;
            if (sync_status != napi_ok)
            {
                env_->module_wrap().unregister_dynamic_import_referrer(filename, host_defined_option_id);
                return sync_status;
            }
''',''),
('''            sync_status = record->has_sandbox() ? sync_context_to_sandbox(record) : napi_ok;
            if (sync_status != napi_ok)
            {
                JS_FreeValue(record->ctx, result);
                env_->module_wrap().unregister_dynamic_import_referrer(filename, host_defined_option_id);
                return sync_status;
            }
            env_->module_wrap().unregister_dynamic_import_referrer(filename, host_defined_option_id);
            *result_out = env_->wrap_value_in_current_scope(result, true);
            return (*result_out == nullptr) ? napi_generic_failure : napi_ok;
''','''            env_->module_wrap().unregister_dynamic_import_referrer(filename, host_defined_option_id);
            *result_out = env_->wrap_value_in_current_scope(result, true);
            // Its promises are part of what the time limit is for
            const napi_status done = limit.finish(run_own_jobs(record->ctx));
            return done != napi_ok ? done : (*result_out == nullptr) ? napi_generic_failure : napi_ok;
'''),
('''        // The function sees the sandbox's globals as they are now.
        if (record != nullptr && record->has_sandbox())
        {
            napi_status sync_status = sync_sandbox_to_context(record);
            if (sync_status != napi_ok)
                return sync_status;
        }

''',''),
('    napi_status napi_contextify__::run_script(','''    napi_status napi_contextify__::run_own_jobs(JSContext *ctx) const
    {
        if (JS_RunOwnJobs(ctx) == 0)
            return napi_ok;
        napi_util__::set_last_exception(env_, JS_GetException(ctx));
        return napi_quickjs_set_last_error(env_, napi_pending_exception, "Exception while running microtasks");
    }

    napi_status napi_contextify__::run_script('''))
sub('napi/quickjs/src/internal/napi_contextify.h',('        napi_status sync_sandbox_in(JSContext *ctx) const;\n        napi_status sync_sandbox_out(JSContext *ctx) const;\n','        // The microtasks of a realm that has its own queue\n        napi_status run_own_jobs(JSContext *ctx) const;\n'))
sub('napi/quickjs/src/internal/napi_contextify.h',('        context_record *sandbox_record_for(JSContext *ctx) const;\n',''),('        JSAtom sandbox_link_atom_ = JS_ATOM_NULL;\n',''))
s=open('napi/quickjs/src/internal/napi_contextify.h').read()
s=cut(s,'        // For napi_run_script in a sandbox realm: copy','        // The microtasks of a realm that has its own queue'); open('napi/quickjs/src/internal/napi_contextify.h','w').write(s)
sub(C,('        if (sandbox_link_atom_ != JS_ATOM_NULL)\n            JS_FreeAtom(ctx_, sandbox_link_atom_);\n',''),('        sandbox_link_atom_ = JS_ATOM_NULL;\n',''),
('context_link_atom_ != JS_ATOM_NULL && sandbox_link_atom_ != JS_ATOM_NULL)','context_link_atom_ != JS_ATOM_NULL)'),
('return context_link_atom_ != JS_ATOM_NULL && sandbox_link_atom_ != JS_ATOM_NULL;','return context_link_atom_ != JS_ATOM_NULL;'),
('        JSValue sandbox_symbol = JS_NewPrivateSymbol(ctx_, "contextify sandbox");\n',''),
('        if (!JS_IsException(context_symbol) && !JS_IsException(sandbox_symbol))\n        {\n','        if (!JS_IsException(context_symbol))\n        {\n'),
('            sandbox_link_atom_ = JS_ValueToAtom(ctx_, sandbox_symbol);\n',''),('        JS_FreeValue(ctx_, sandbox_symbol);\n',''))
M='napi/quickjs/src/internal/napi_module_wrap.cc'; s=open(M).read()
s=cut(s,'  const bool source_running = std::find(','  JSValue result;\n  {\n    context_stack_scope callback_scope')
s=cut(s,'  if (source_running && !env_->termination_requested())\n','  return result;\n')
s=s.replace('''  {
    context_stack_scope callback_scope{module_callback_contexts_, entry->ctx};
    result = JS_Call(ctx_, callback, receiver, argc, argv);
  }
''','''  result = JS_Call(ctx_, callback, receiver, argc, argv);
''')
s=cut(s,'  // A sandbox realm has a separate engine global. Populate it','  // The module and its dependencies evaluate in their shared realm.')
s=s.replace('''  JSValue promise;
  {
    context_stack_scope source_scope{source_evaluation_contexts_, entry->synthetic ? nullptr : entry->ctx};
    promise = JS_EvaluateModule(entry->ctx, entry->module);
  }
''','''  JSValue promise = JS_EvaluateModule(entry->ctx, entry->module);
''').replace('entry->synthetic ? napi_ok : env_->contextify().sync_sandbox_out(entry->ctx)','env_->contextify().run_own_jobs(entry->ctx)')
open(M,'w').write(s)
F='napi/quickjs/src/js_native_api_quickjs.cc'; s=open(F).read()
s=cut(s,'    // A sandbox realm\'s global is its sandbox (napi_get_global), so the\n','    JSValue out = JS_Eval(env->context(), str, len, "<napi_run_script>"')
s=cut(s,'    sync_status = env->contextify().sync_sandbox_out(','    *result = env->wrap_value_in_current_scope(out, true);\n'); open(F,'w').write(s)

# --- run_script: one way for all contexts. A script that another context compiled is read from its compiled form
def swap(path,a,b,new):
    s=open(path).read(); i=s.index(a); j=s.index(b,i); open(path,'w').write(s[:i]+new+s[j:])
sub(C,("    napi_status napi_contextify__::run_own_jobs(","""    // The script or function of a handle for `target`, which it need not be compiled for; undefined if there is none
    JSValue napi_contextify__::compiled_for(JSContext *target, napi_bytecode_record__ *handle) const
    {
        if (handle == nullptr || JS_IsUndefined(handle->artifact)) return JS_UNDEFINED;
        if (handle->ctx == target) return JS_DupValue(target, handle->artifact);
        if (handle->shape != unofficial_napi_bytecode_shape_script) return JS_UNDEFINED;
        if (handle->bytes == nullptr || handle->bytes->empty())
        {
            size_t size = 0;
            uint8_t *bytes = JS_WriteObject(handle->ctx, &size, handle->artifact, JS_WRITE_OBJ_BYTECODE);
            if (bytes == nullptr)
            {
                JS_FreeValue(handle->ctx, JS_GetException(handle->ctx));
                return JS_UNDEFINED;
            }
            handle->bytes = std::make_shared<const std::vector<uint8_t>>(bytes, bytes + size);
            js_free(handle->ctx, bytes);
        }
        return napi_bytecode_read(target, *handle);
    }

    JSValue napi_contextify__::script_id_of(JSContext *ctx) const
    {
        for (const auto &record : contexts_)
            if (record->ctx == ctx) return JS_DupValue(ctx, record->host_defined_option_id);
        return JS_UNDEFINED;
    }

    napi_status napi_contextify__::run_own_jobs("""))
swap(C,"        env_->module_wrap().register_dynamic_import_referrer(filename, host_defined_option_id);\n","    napi_status napi_contextify__::compile_function(","""        JSContext *target = record != nullptr ? record->ctx : ctx_;
        napi_script_limit__ limit(env_, timeout, break_on_sigint);
        JSValue script = compiled_for(target, bytecode_record);
        if (JS_IsUndefined(script))
        {
            const std::string src = bytecode_record != nullptr ? bytecode_record->source_utf8() : napi_util__::to_utf8(env_, source->text);
            const std::string label = filename == nullptr ? "<contextify>" : napi_util__::to_utf8(env_, filename);
            JSEvalOptions options{
                .version = JS_EVAL_OPTIONS_VERSION,
                .eval_flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY,
                .filename = label.c_str(),
                .line_num = std::max<int32_t>(1, line_offset + 1),
            };
            script = JS_Eval2(target, src.c_str(), src.size(), &options);
        }
        if (!JS_IsException(script) && host_defined_option_id != nullptr)
            JS_SetScriptId(target, script, napi_quickjs_value_inner(env_, host_defined_option_id));
        // JS_EvalFunction consumes its argument; the artifact stays reusable.
        JSValue result = JS_IsException(script) ? script : JS_EvalFunction(target, script);
        if (JS_IsException(result))
        {
            napi_util__::set_last_exception(env_, JS_GetException(target));
            return limit.finish(napi_quickjs_set_last_error(env_, napi_pending_exception, "Exception while running contextify script"));
        }
        *result_out = env_->wrap_value_in_current_scope(result, true);
        // Its promises are part of what the time limit is for
        const napi_status done = limit.finish(run_own_jobs(target));
        return done != napi_ok ? done : (*result_out == nullptr) ? napi_generic_failure : napi_ok;
    }

""")
sub(C,('        JSValue out = JS_NewObject(compile_ctx);\n        JS_SetPropertyStr(compile_ctx, out, "function", fn);','        if (host_defined_option_id != nullptr)\n            JS_SetScriptId(compile_ctx, fn, napi_quickjs_value_inner(env_, host_defined_option_id));\n        JSValue out = JS_NewObject(compile_ctx);\n        JS_SetPropertyStr(compile_ctx, out, "function", fn);'),
('        (void)context_extensions_or_undefined;\n        (void)host_defined_option_id;\n','        (void)context_extensions_or_undefined;\n'))
sub('napi/quickjs/src/internal/napi_contextify.h',('        napi_status run_own_jobs(JSContext *ctx) const;\n','        napi_status run_own_jobs(JSContext *ctx) const;\n        // The host_defined_option_id of the realm, for code that no script stands behind\n        JSValue script_id_of(JSContext *ctx) const;\n'),
('    class napi_contextify__ final\n','    struct napi_bytecode_record__;\n    class napi_contextify__ final\n'),
('        context_record *find_live_record(','        JSValue compiled_for(JSContext *target, napi_bytecode_record__ *handle) const;\n        context_record *find_live_record('))
# import(): the engine knows which script it is in. Edge went by the name, and only while the script ran
W='napi/quickjs/src/internal/napi_module_wrap.h'
swap(M,'void napi_module_wrap__::register_dynamic_import_referrer(','int napi_module_wrap__::initialize_synthetic_module(','')
swap(M,'  for (auto &referrer : script_referrers_)\n','  for (const auto &promise : pending_dynamic_imports_)','')
swap(M,'struct napi_module_wrap__::script_referrer\n','napi_module_wrap__::napi_module_wrap__(','')
swap(W,'  void register_dynamic_import_referrer(','  int initialize_','')
sub(W,('  struct script_referrer;\n',''),('  std::vector<script_referrer> script_referrers_;\n',''),('  JSValue import_module_dynamically(JSModuleDef *referrer,','  JSValue import_module_dynamically(JSContext *ctx, JSModuleDef *referrer,'))
sub(M,('JSValue napi_module_wrap__::import_module_dynamically(JSModuleDef *referrer,','JSValue napi_module_wrap__::import_module_dynamically(JSContext *ctx, JSModuleDef *referrer,'),
('  record *entry = find_by_module(referrer);\n  if (entry == nullptr && JS_IsString(referrer_name))','  JSValue script = JS_GetScriptId(ctx);\n  record *entry = JS_IsUndefined(script) ? find_by_module(referrer) : nullptr;\n  if (entry == nullptr && JS_IsUndefined(script) && JS_IsString(referrer_name))'))
swap(M,'  JSValue referrer_symbol = entry != nullptr\n','  JSValue attrs = clone_attributes(attributes);\n','''  if (entry == nullptr && !JS_IsSymbol(script))
    script = env_->contextify().script_id_of(ctx);
  JSValue referrer_symbol = entry != nullptr ? JS_DupValue(ctx_, entry->host_defined_option_id)
                            : JS_IsSymbol(script) ? script
                                                  : get_symbols_binding_property("vm_dynamic_import_default_internal");
''')
sub('napi/quickjs/src/internal/napi_agent.cc',('                              referrer, referrer_name, specifier, attributes, phase)','                              ctx, referrer, referrer_name, specifier, attributes, phase)'))
sub('src/edge_module_loader.cc',('  napi_value context_symbol = GetUtilPrivateSymbolByName(env, "contextify_context_private_symbol");\n','  napi_value id_symbol = GetUtilPrivateSymbolByName(env, "host_defined_option_symbol");\n  if (id_symbol != nullptr) (void)napi_set_property(env, out, id_symbol, host_defined_option_id);\n  napi_value context_symbol = GetUtilPrivateSymbolByName(env, "contextify_context_private_symbol");\n'))
# --- vm.Script keeps what it compiled. Edge compiled the text again for each run, also where the program had given cachedData,
# and kept text, name and offsets as properties that programs see
L='src/edge_module_loader.cc'
swap(L,'      ClearContextifyHostDefinedOptionProperties(env, wrapper);\n','      if (detach_wrapper) {\n        void* removed','')
sub(L,('static void ClearContextifyHostDefinedOptionProperties(napi_env env, napi_value target);\n\n',''),
('  napi_ref host_defined_option_ref = nullptr;\n};\nusing TraceEvents','  napi_ref host_defined_option_ref = nullptr;\n  EdgeBytecode bytecode;\n  napi_ref filename_ref = nullptr;\n  int32_t line_offset = 0, column_offset = 0;\n};\nusing TraceEvents'),
('  DeleteRefIfPresent(env, &instance->host_defined_option_ref);\n','  DeleteRefIfPresent(env, &instance->host_defined_option_ref);\n  DeleteRefIfPresent(env, &instance->filename_ref);\n'),
('''  if (state == nullptr || wrapper == nullptr || host_defined_option_id == nullptr ||
      IsUndefinedValue(env, host_defined_option_id)) {
    return nullptr;
  }
''','''  if (state == nullptr || wrapper == nullptr) return nullptr;
'''),
('      napi_create_reference(env, host_defined_option_id, 1, &instance->host_defined_option_ref) != napi_ok ||\n','''      (host_defined_option_id != nullptr && !IsUndefinedValue(env, host_defined_option_id) &&
       napi_create_reference(env, host_defined_option_id, 1, &instance->host_defined_option_ref) != napi_ok) ||
'''),
('''  napi_set_named_property(env, this_arg, "contextifyCode", code);
  napi_set_named_property(env, this_arg, "contextifyFilename", filename);
''',''),
('    napi_set_named_property(env, this_arg, "contextifyLineOffset", argv[2]);\n',''),('    napi_set_named_property(env, this_arg, "contextifyColumnOffset", argv[3]);\n',''))
swap(L,'static void SetContextifyHostDefinedOption(','static ContextifyScriptInstance* TrackContextifyScript(','')
swap(L,'static napi_value GetContextifyHostDefinedOption(','static napi_value GetNamedPropertyOrUndefined(','''static ContextifyScriptInstance* ContextifyScriptOf(napi_env env, napi_value wrapper) {
  void* data = nullptr;
  return napi_unwrap(env, wrapper, &data) == napi_ok ? static_cast<ContextifyScriptInstance*>(data) : nullptr;
}

''')
swap(L,'  if (host_defined_option_id != nullptr) {\n    SetContextifyHostDefinedOption(','  const bool has_cached_data_arg =','''  SetHostDefinedOptionSymbol(env, this_arg, host_defined_option_id);
  ContextifyScriptInstance* instance = TrackContextifyScript(env, this_arg, host_defined_option_id);
  if (instance == nullptr) return nullptr;

''')
swap(L,'  return this_arg;\n}\n\nstatic napi_value ContextifyScriptRunInContextCallback(','static napi_value ContextifyScriptRunInContextCallback(','''  if (napi_create_reference(env, filename, 1, &instance->filename_ref) != napi_ok) return nullptr;
  instance->bytecode = std::move(script_bytecode);
  instance->line_offset = line_offset;
  instance->column_offset = column_offset;
  return this_arg;
}

''')
swap(L,'  napi_value code_value = GetNamedPropertyOrUndefined(env, this_arg, "contextifyCode");\n','  unofficial_napi_realm realm = nullptr;\n  if (EdgeGetRealmForContext(env, sandbox','''  ContextifyScriptInstance* instance = ContextifyScriptOf(env, this_arg);
  if (instance == nullptr || !instance->bytecode) return nullptr;
  napi_value filename_value = nullptr;
  napi_get_reference_value(env, instance->filename_ref, &filename_value);
  napi_value host_defined_option_id = nullptr;
  if (instance->host_defined_option_ref != nullptr)
    napi_get_reference_value(env, instance->host_defined_option_ref, &host_defined_option_id);

''')
sub(L,('    ClearContextifyHostDefinedOptionProperties(env, this_arg);\n    return nullptr;','    return nullptr;'),('  ClearContextifyHostDefinedOptionProperties(env, this_arg);\n  if (st','  if (st'),
('      unofficial_napi_js_source_from_text(code_value);\n  const napi_status st = unofficial_napi_run_script(','      instance->bytecode.source();\n  const napi_status st = unofficial_napi_run_script('),
('''                                                    filename_value,
                                                    line_offset,
                                                    column_offset,
                                                    timeout,''','''                                                    filename_value,
                                                    instance->line_offset,
                                                    instance->column_offset,
                                                    timeout,'''))
swap(L,'static bool CreateScriptCachedDataBuffer(','static napi_value ContextifyScriptConstructorCallback(','')
swap(L,'  napi_value code_value = GetNamedPropertyOrUndefined(env, this_arg, "contextifyCode");\n','static napi_value ContextifyStartSigintWatchdogCallback(','''  ContextifyScriptInstance* instance = ContextifyScriptOf(env, this_arg);
  napi_value out = nullptr;
  if (instance == nullptr || instance->bytecode.Serialize(&out) != napi_ok || out == nullptr) return nullptr;
  return EnsureNodeBuffer(env, out);
}

''')
sub(M,('''  JS_SetPropertyStr(ctx_, napi_quickjs_value_inner(env_, wrapper), "contextifyHostDefinedOptionId",
                    JS_DupValue(ctx_, value));
''',''),('  entry->host_defined_option_id = host_id;\n  napi_status wrapper_status','  entry->host_defined_option_id = host_id;\n  JS_SetScriptId(ctx, module_value, host_id);\n  napi_status wrapper_status'))
# Which module a function is of: found by its code. By the name alone it was the first with that name, such as the one that
# only looked whether a file is a module, whose `import.meta` nobody fills in
sub(Q+'quickjs.c',('static JSValue js_import_meta(JSContext *ctx)\n{\n','''/* The module that runs, or else one with the name */
static JSModuleDef *js_find_running_module(JSContext *ctx, JSAtom name)
{
    JSCode *code = js_running_code(ctx);
    struct list_head *el;
    if (code) list_for_each(el, &ctx->loaded_modules) {
        JSModuleDef *m = list_entry(el, JSModuleDef, link);
        JSFunctionBytecode *b = NULL;
        if (JS_VALUE_GET_TAG(m->func_obj) == JS_TAG_FUNCTION_BYTECODE)
            b = JS_VALUE_GET_PTR(m->func_obj);
        else if (JS_VALUE_GET_TAG(m->func_obj) == JS_TAG_OBJECT && js_class_has_bytecode(JS_VALUE_GET_OBJ(m->func_obj)->class_id))
            b = JS_VALUE_GET_OBJ(m->func_obj)->u.func.function_bytecode;
        if (b && b->code == code)
            return m;
    }
    return js_find_loaded_module_by_name(ctx, name);
}

static JSValue js_import_meta(JSContext *ctx)
{
'''),
('    m = js_find_loaded_module_by_name(ctx, filename);\n','    m = js_find_running_module(ctx, filename);\n'),
('    /* XXX: inefficient, need to add a module or script pointer in\n       JSFunctionBytecode */\n',''),
('            referrer = js_find_loaded_module_by_name(ctx, basename_atom);\n','            referrer = js_find_running_module(ctx, basename_atom);\n'))
