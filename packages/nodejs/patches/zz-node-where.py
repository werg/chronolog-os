# --- an uncaught error shows its line as in Node (file:line, the text, ^). The engine keeps the place with the error (where.c);
# Edge guessed it for two kinds of assertion, and wrote "Failed to execute builtin" above
Q='napi/quickjs/deps/quickjs/'
s=open(Q+'quickjs.c').read()
def cut(s,a,b,new=''): i=s.index(a); return s[:i]+new+s[s.index(b,i):]
s=cut(s,'/* Note: it is important that no exception is returned by this function */\nstatic bool can_add_backtrace(','#define JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL')
s=cut(s,'static JSValue js_error_lazy_stack_getter(','JSValue JS_NewError(JSContext *ctx)\n')
s=cut(s,'static bool needs_backtrace(JSValue exc)\n','/* argv[] is modified if')
s=cut(s,'static JSValue js_error_get_stack(JSContext *ctx','static const JSCFunctionListEntry js_error_proto_funcs[]')
s=cut(s,'static JSValue js_error_get_stackTraceLimit(','static const JSCFunctionListEntry js_error_funcs[]')
open(Q+'quickjs.c','w').write(s+open(os.path.join(HERE,'patches','where.c')).read())
sub(Q+'quickjs.c',('        JSValue object_data;    /* for JS_SetObjectData(): 8/16/16 bytes */','        JSValue object_data;    /* for JS_SetObjectData(): 8/16/16 bytes */\n        struct { JSValue stack; struct JSErrorPlace *place; } error; /* JS_CLASS_ERROR; the stack is its object_data */'),
('    case JS_CLASS_ERROR:\n    case JS_CLASS_NUMBER:','    case JS_CLASS_ERROR:\n        p->u.error.place = NULL;\n        /* fall through */\n    case JS_CLASS_NUMBER:'),
('{ JS_ATOM_Error, js_object_data_finalizer, js_object_data_mark }, /* JS_CLASS_ERROR */','{ JS_ATOM_Error, js_error_finalizer, js_error_mark }, /* JS_CLASS_ERROR */'),
('    if (needs_backtrace(rt->current_exception)\n    || JS_IsUndefined(ctx->error_back_trace)) {','    if (needs_backtrace(rt->current_exception)) {'),
('    JS_CGETSET_DEF(&builtin[JS_ATOM_stack], js_error_get_stack, js_error_set_stack ),\n',''),
('    JS_CGETSET_DEF(&builtin[JS_ATOM_stackTraceLimit], js_error_get_stackTraceLimit, js_error_set_stackTraceLimit ),\n    JS_CGETSET_DEF(&builtin[JS_ATOM_prepareStackTrace], js_error_get_prepareStackTrace, js_error_set_prepareStackTrace ),\n','    JS_PROP_INT32_DEF(&builtin[JS_ATOM_stackTraceLimit], 10, JS_PROP_C_W_E ),\n'),
('    JSValue error_prepare_stack;\n    JSValue error_stack_trace_limit;\n','    JSValue stack_get, stack_set; /* of every error */\n'),
('    ctx->error_prepare_stack = JS_UNDEFINED;\n    ctx->error_stack_trace_limit = js_int32(10);\n','    ctx->stack_get = JS_UNDEFINED;\n    ctx->stack_set = JS_UNDEFINED;\n'),
('    JS_MarkValue(rt, ctx->error_prepare_stack, mark_func);\n    JS_MarkValue(rt, ctx->error_stack_trace_limit, mark_func);\n','    JS_MarkValue(rt, ctx->stack_get, mark_func);\n    JS_MarkValue(rt, ctx->stack_set, mark_func);\n'),
('    JS_FreeValue(ctx, ctx->error_prepare_stack);\n    JS_FreeValue(ctx, ctx->error_stack_trace_limit);\n','    JS_FreeValue(ctx, ctx->stack_get);\n    JS_FreeValue(ctx, ctx->stack_set);\n'),
('    /* Error */\n    ft.generic_magic = js_error_constructor;\n','    /* Error */\n    if (js_add_stack_accessor(ctx))\n        return -1;\n    ft.generic_magic = js_error_constructor;\n'),
('    rt->in_free = true;\n    JS_FreeValueRT(rt, rt->current_exception);\n','    rt->in_free = true;\n    JS_FreeValueRT(rt, rt->current_exception);\n    js_free_thrown(rt);\n    JS_FreeValueRT(rt, rt->prepare_stack);\n    rt->prepare_stack = JS_UNDEFINED;\n'),
# `stack` is an error's first property
('''     * it also removes the derived constructor frame.
     */
    build_backtrace(ctx, obj, new_target, NULL, 0, 0,
                    JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL |
                    JS_BACKTRACE_FLAG_FILTER_START);
    return obj;''','''     * it also removes the derived constructor frame.
     */
    return obj;'''),
('    obj = JS_NewObjectProtoClass(ctx, proto, JS_CLASS_ERROR);\n    JS_FreeValue(ctx, proto);\n    if (JS_IsException(obj))\n        return obj;\n','    obj = JS_NewObjectProtoClass(ctx, proto, JS_CLASS_ERROR);\n    JS_FreeValue(ctx, proto);\n    if (JS_IsException(obj))\n        return obj;\n    build_backtrace(ctx, obj, new_target, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL | JS_BACKTRACE_FLAG_FILTER_START);\n'),
('        if (i == JS_ATOM_Private_brand)\n','        if (i == JS_ATOM_Private_brand || i == JS_ATOM_Private_stack)\n'),
('typedef struct JSCode JSCode;\n','''typedef struct JSCode JSCode;
typedef struct JSErrorPlace JSErrorPlace;
static void js_code_starts(JSCode *code, int line, int col);
static void js_error_finalizer(JSRuntime *rt, JSValueConst val);
static void js_error_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func);
static void js_error_thrown(JSContext *ctx, JSValueConst err, JSValueConst func, uint32_t pc);
static void js_free_thrown(JSRuntime *rt);
static void js_error_in_text(JSContext *ctx, JSValueConst err, const char *start, const char *end);
static void build_backtrace(JSContext *ctx, JSValueConst error, JSValueConst filter_func, const char *filename,
                            int line, int col, int flags);
static int js_add_stack_accessor(JSContext *ctx);
static bool needs_backtrace(JSValueConst exc);
struct JSParseState;
static int js_col(struct JSParseState *s, const uint8_t *at);
static JSValue js_error_capture_stack_trace(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);
'''),
# `throw` in the program, told from the engine's own (after finally, for-of's cleanup), which pass on what was thrown before
('                int type;\n                atom = get_u32(pc);\n                type = pc[4];\n                pc += 5;\n','                int type;\n                atom = get_u32(pc);\n                type = pc[4];\n                pc += 5;\n                if (type == JS_THROW_VALUE) {\n                    if (!(b->func_kind & JS_FUNC_ASYNC) || !JS_IsError(sp[-1]))\n                        js_error_thrown(ctx, sp[-1], sf->cur_func, pc - b->byte_code_buf - 6);\n                    JS_Throw(ctx, *--sp);\n                } else\n'),
('#define JS_THROW_ERROR_ITERATOR_THROW 4\n','#define JS_THROW_ERROR_ITERATOR_THROW 4\n#define JS_THROW_VALUE              5\n'),
('''    case TOK_THROW:
        if (next_token(s))
            goto fail;''','''    case TOK_THROW: {
        const int throw_line = s->token.line_num, throw_col = s->token.col_num;
        if (next_token(s))
            goto fail;'''),
('        emit_op(s, OP_throw);\n        if (js_parse_expect_semi(s))\n            goto fail;\n        break;','        emit_source_loc_at(s, throw_line, throw_col);\n        emit_op(s, OP_throw_error);\n        emit_atom(s, JS_ATOM_NULL);\n        emit_u8(s, JS_THROW_VALUE);\n        if (js_parse_expect_semi(s))\n            goto fail;\n        break;\n    }'),
('''                    s->token.line_num, err_col_num, backtrace_flags);
''','''                    s->token.line_num, err_col_num, backtrace_flags);
    if (s->token.ptr && s->token.ptr >= s->token.line_start)
        js_error_in_text(ctx, ctx->rt->current_exception,
                         (const char *)s->token.line_start, (const char *)s->buf_end);
'''),
# Every script has its text, also one without functions
('    /* create the function object and all the enclosed functions */\n    fun_obj = js_create_function(ctx, fd);\n    if (JS_IsException(fun_obj))\n        goto fail1;\n    if (m) {','''    if (js_set_source(s, fd, s->buf_start, s->buf_end))
        goto fail;
    /* create the function object and all the enclosed functions */
    fun_obj = js_create_function(ctx, fd);
    if (JS_IsException(fun_obj))
        goto fail1;
    if (m) {'''))
sub(Q+'quickjs.h',('JS_EXTERN JSValue JS_NewStringUTF16(','JS_EXTERN void JS_SetPrepareStack(JSContext *ctx, JSValueConst prepare);\nJS_EXTERN int JS_GetErrorPlace(JSContext *ctx, JSValueConst err, JSValue *name, JSValue *text, int *line, int *col);\nJS_EXTERN JSValue JS_NewStringUTF16('))
C='napi/quickjs/src/internal/napi_contextify.cc'; s=open(C).read()
i=s.index('        const std::string builtin_id = builtin_id_from_resource_name(resource_name);'); j=s.index('        if (!compile_trace_enabled())',i)
s=s[:i]+'''        const std::string builtin_id = builtin_id_from_resource_name(resource_name);
        const std::string quickjs_file = get_string_property_or_empty(exception, "fileName");
        const int32_t quickjs_line = get_int32_property_or(exception, "lineNumber", -1);
        const int32_t mapped_line = quickjs_line > 0 ? quickjs_line + line_offset : -1;
'''+s[j:]
i=s.index('        if (mode == unofficial_napi_error_metadata_positions_only)\n'); j=s.index('    napi_status napi_contextify__::preserve_error_source_message(',i)
s=s[:i]+'''        JSValue name, text;
        int line = 0, column = 0;
        if (JS_GetErrorPlace(ctx_, napi_quickjs_value_inner(env_, error), &name, &text, &line, &column) <= 0)
            return napi_ok;
        out->line_number = line;
        out->start_column = std::max(0, column - 1);
        out->end_column = out->start_column + 1;
        status = napi_util__::wrap_owned(env_, name, &out->script_resource_name);
        const napi_status text_status = napi_util__::wrap_owned(env_, text, &out->source_line);
        return status != napi_ok ? status : text_status;
    }

'''+s[j:]; open(C,'w').write(s)
R='src/edge_runtime.cc'; s=open(R).read()
i=s.index('  const std::string internal_assert_line = GetInternalAssertExceptionLineForStderr('); j=s.index('  return GetErrorSourceLine(env, exception, true);',i); s=s[:i]+s[j:]
i=s.index('std::string GetAssertThrowsExceptionLineForStderr('); j=s.index('struct PendingExceptionInfo {',i); s=s[:i]+s[j:]
i=s.index('void NormalizeAssertionPropertyBlock('); j=s.index('std::string FormatUncaughtExceptionForStderr(',i); s=s[:i]+s[j:]
i=s.index('  const std::string code = GetNamedStringProperty(env, exception, "code");\n  const std::string operator_name'); j=s.index('  if (!exception_line.empty() && formatted.rfind(',i)
s=s[:i]+'  const std::string exception_line = pending_exception_line.empty() ? GetExceptionLineForStderr(env, exception) : pending_exception_line;\n'+s[j:]
s=s.replace('  NormalizeAssertionPropertyBlock(&formatted);\n',''); open(R,'w').write(s)
sub('src/edge_module_loader.cc',("  std::fprintf(stderr, \"Failed to execute builtin '%s':\\n\", id.c_str());\n",''))
# vm: the stack of an error that leaves a script says it too (displayErrors), as Node's errors::DecorateErrorStack
sub('src/edge_errors_binding.h',('#endif  // EDGE_ERRORS_BINDING_H_','''// Puts the source line of the pending exception (or of `error`) above its stack, once.
void EdgeDecorateErrorStack(napi_env env, napi_value error = nullptr);

#endif  // EDGE_ERRORS_BINDING_H_'''))
s=open('src/edge_errors_binding.cc').read()
s+='''
void EdgeDecorateErrorStack(napi_env env, napi_value error) {
  bool pending = false;
  if (error == nullptr) {
    if (napi_is_exception_pending(env, &pending) != napi_ok || !pending ||
        napi_get_and_clear_last_exception(env, &error) != napi_ok || error == nullptr) return;
  }
  unofficial_napi_error_metadata at = {};
  napi_value stack = nullptr;
  napi_valuetype type = napi_undefined;
  if (unofficial_napi_get_error_metadata(env, error, unofficial_napi_error_metadata_positions_only, &at) == napi_ok &&
      at.line_number > 0 && napi_get_named_property(env, error, "stack", &stack) == napi_ok &&
      napi_typeof(env, stack, &type) == napi_ok && type == napi_string) {
    const auto text = [env](napi_value value) {
      size_t size = 0;
      napi_get_value_string_utf8(env, value, nullptr, 0, &size);
      std::string out(size + 1, '\\0');
      napi_get_value_string_utf8(env, value, out.data(), out.size(), &size);
      out.resize(size);
      return out;
    };
    const std::string line = text(at.source_line);
    std::string under;
    for (int32_t i = 0; i < at.start_column && i < static_cast<int32_t>(line.size()); i++) under += line[i] == '\\t' ? '\\t' : ' ';
    const std::string arrow = text(at.script_resource_name) + ":" + std::to_string(at.line_number) + "\\n" + line + "\\n" + under + "^\\n";
    const std::string before = text(stack);
    napi_value after = nullptr;
    if (before.rfind(arrow, 0) != 0 &&
        napi_create_string_utf8(env, (arrow + "\\n" + before).c_str(), NAPI_AUTO_LENGTH, &after) == napi_ok)
      napi_set_named_property(env, error, "stack", after);
  }
  bool again = false;
  if (napi_is_exception_pending(env, &again) == napi_ok && again) {
    napi_value ignored = nullptr;
    napi_get_and_clear_last_exception(env, &ignored);
  }
  if (pending) napi_throw(env, error);
}
'''
open('src/edge_errors_binding.cc','w').write(s)
L='src/edge_module_loader.cc'
sub(L,('    return nullptr;  // Preserve the syntax error.\n','    EdgeDecorateErrorStack(env);\n    return nullptr;  // Preserve the syntax error.\n'),
('      return nullptr;  // Preserve the compile error.\n','      EdgeDecorateErrorStack(env);\n      return nullptr;  // Preserve the compile error.\n'),
('  if (compile_status != napi_ok || out == nullptr) {\n    return nullptr;','  if (compile_status != napi_ok || out == nullptr) {\n    EdgeDecorateErrorStack(env);\n    return nullptr;'),
('    if (can_parse_as_esm) SayHowToLoadAsModule(env, filename);\n','    EdgeDecorateErrorStack(env);\n    if (can_parse_as_esm) SayHowToLoadAsModule(env, filename);\n'),
('                                                    host_defined_option_id,\n                                                    &result);\n  if (st != napi_ok || result == nullptr) {\n    return nullptr;','                                                    host_defined_option_id,\n                                                    &result);\n  if (st != napi_ok || result == nullptr) {\n    if (display_errors) EdgeDecorateErrorStack(env);\n    return nullptr;'))
B='src/internal_binding/binding_module_wrap.cc'; s=open(B).read()
i=s.index('std::string GetFirstSourceLine('); j=s.index('void SetNamedValue(napi_env env,',i); s=s[:i]+s[j:]
s=s.replace('DecorateModuleCompileError(env, err, resource_name, source_text);','EdgeDecorateErrorStack(env, err);')
if 'edge_errors_binding.h' not in s: s='#include "edge_errors_binding.h"\n'+s
open(B,'w').write(s)
s=open(L).read()
if 'edge_errors_binding.h' not in s: open(L,'w').write('#include "edge_errors_binding.h"\n'+s)
# /a-b/v: these are refused only inside [ ]
sub(Q+'libregexp.c',('        if (s->unicode_sets) {\n            /* invalid characters in unicode sets */','        if (s->unicode_sets && inclass) {\n            /* invalid characters in unicode sets */'))
# Frames: a script's own code has no name in a stack ("at file:1:7", which the prompt looks for to cut its own frames away), eval's
# code is `eval`; the first line's columns were one too small, and vm's columnOffset was dropped
sub(Q+'quickjs.c',('    fd->func_name = JS_DupAtom(ctx, JS_ATOM__eval_);','    fd->func_name = JS_DupAtom(ctx, eval_type >= JS_EVAL_TYPE_DIRECT ? JS_ATOM_eval : JS_ATOM_NULL);'),
('    bool in_build_stack_trace;','    JSValue prepare_stack; /* JS_SetPrepareStack() */\n    JSValue thrown, thrown_by; /* the last thrown value that is no error, and its place */\n    int32_t thrown_pc;\n    int first_col; /* columns before the text of the next JS_Eval2() */'),
('    js_parse_init(ctx, s, input, input_len, filename, line);\n    skip_shebang(','''    js_parse_init(ctx, s, input, input_len, filename, line);
    s->first_col = ctx->rt->first_col;
    ctx->rt->first_col = 0;
    s->mark = s->buf_ptr;
    s->eol = (const uint8_t *)((uintptr_t)s->buf_ptr - 1 - s->first_col);
    skip_shebang('''),
('    const uint8_t *eol;  // most recently seen end-of-line character\n','    const uint8_t *eol;  // most recently seen end-of-line character\n    int first_col;\n'),
('    JSAtom script_id; /* JS_SetScriptId() */\n','    JSAtom script_id; /* JS_SetScriptId() */\n    int first_line, first_col; /* where the text starts in its file: col from 0 */\n'),
('        if (!s->code)\n            return -1;\n        root->code = s->code;','        if (!s->code)\n            return -1;\n        js_code_starts(s->code, root->line_num, s->first_col);\n        root->code = s->code;'),
('        eval_flags = options->eval_flags;\n    }\n    JSValue ret;\n','        eval_flags = options->eval_flags;\n        ctx->rt->first_col = max_int(0, options->first_col);\n    }\n    JSValue ret;\n'))
sub(Q+'quickjs.h',('  int line_num;\n  // can add','  int line_num;\n  int first_col; // columns before the first line\'s text\n  // can add'))
s=open(C).read()
n=s.count('.line_num = std::max<int32_t>(1, line_offset + 1),\n'); assert n==2,n
s=s.replace('.line_num = std::max<int32_t>(1, line_offset + 1),\n','.line_num = std::max<int32_t>(1, line_offset + 1),\n                .first_col = column_offset,\n')
assert s.count('        (void)column_offset;')==2
i=s.index('::run_script('); j=s.index('        (void)column_offset;\n',i); s=s[:j]+s[j+len('        (void)column_offset;\n'):]
s=s.replace('        (void)column_offset;           // QuickJS JS_Eval2 keys only on line_num.\n',''); open(C,'w').write(s)
sub(Q+'quickjs-atom.h',('DEF(Private_brand, "<brand>")\n','DEF(Private_brand, "<brand>")\nDEF(Private_stack, "<stack>")\n'))
sub('napi/quickjs/src/unofficial_napi.cc',("""        (void)callback;
        if (!napi_util__::check_env(env))
            return napi_invalid_arg;
        return napi_ok;""","""        if (!napi_util__::check_env(env))
            return napi_invalid_arg;
        JS_SetPrepareStack(env->context(), callback == nullptr ? JS_UNDEFINED : napi_quickjs_value_inner(env, callback));
        return napi_ok;"""))
s=open(Q+'quickjs.c').read(); i=s.index('    rt->current_exception = JS_UNINITIALIZED;\n',s.index('JSRuntime *JS_NewRuntime3('))
s=s[:i]+'    rt->prepare_stack = rt->thrown = rt->thrown_by = JS_UNDEFINED;\n'+s[i:]; open(Q+'quickjs.c','w').write(s)
sub(Q+'quickjs.c',('    int position;\n} JSCallSiteData;','    int position, promise_index;\n} JSCallSiteData;'),
('static void js_callsite_init_data(JSCallSiteData *csd)\n{\n','static void js_callsite_init_data(JSCallSiteData *csd)\n{\n    csd->promise_index = -1;\n'),
('    js_dbuf_init(ctx, &dbuf);\n    {\n        DynBuf where;\n','    js_dbuf_init(ctx, &dbuf);\n    if (csd->is_async)\n        dbuf_putstr(&dbuf, "async ");\n    if (csd->promise_index >= 0) {\n        dbuf_printf(&dbuf, "%s (index %d)", func_name ? func_name : "", csd->promise_index);\n    } else {\n        DynBuf where;\n'),
('    int first_col;\n','    int first_col;\n    const uint8_t *col_line, *col_at; /* js_col() */\n    int col_extra;\n') if open(Q+'quickjs.c').read().count('    int first_col;\n')==1 else ('// most recently seen end-of-line character\n    int first_col;\n','// most recently seen end-of-line character\n    int first_col;\n    const uint8_t *col_line, *col_at; /* js_col() */\n    int col_extra;\n'),
('                s->col_num = max_int(1, s->mark - s->eol);\n','                s->col_num = js_col(s, s->mark);\n'),
('    s->token.col_num = max_int(1, s->mark - s->eol);\n','    s->token.col_num = js_col(s, s->mark);\n'),
('        err_col_num = (int)(s->token.ptr - s->token.line_start) + 1;','        for (const uint8_t *q = s->token.line_start, *e = (err_col_num = (int)(s->token.ptr - q) + 1, s->token.ptr); q < e; q++)\n            err_col_num -= (*q & 0xC0) == 0x80 ? 1 : *q >= 0xF0 ? -1 : 0;'))
sub(Q+'quickjs.h',('JS_EXTERN void JS_SetPrepareStack(','JS_EXTERN void JS_SetScriptStart(JSContext *ctx, JSValueConst func, int line, int col);\nJS_EXTERN void JS_SetPrepareStack('))
sub(C,('        // JS_EvalFunction consumes its argument; the artifact stays reusable.\n','        if (!JS_IsException(script))\n            JS_SetScriptStart(target, script, std::max<int32_t>(1, line_offset + 1), std::max(0, column_offset));\n        // JS_EvalFunction consumes its argument; the artifact stays reusable.\n'))
# Positions as V8's: a property at its name, an index at its [, await at the word. A static method's object is its class
sub(Q+'quickjs.c',("""                        optional_chain_test(s, &optional_chaining_label, 1);
                    }
                    emit_op(s, OP_get_field);
""","""                        optional_chain_test(s, &optional_chaining_label, 1);
                    }
                    emit_source_loc(s);
                    emit_op(s, OP_get_field);
"""),
("""        parse_array_access:
            prev_op = get_prev_opcode(fd);
""","""        parse_array_access:
            prev_op = get_prev_opcode(fd);
            const int at_line = s->token.line_num, at_col = s->token.col_num;
"""),
("""                emit_op(s, OP_get_super_value);
            } else {
                emit_op(s, OP_get_array_el);
""","""                emit_op(s, OP_get_super_value);
            } else {
                emit_source_loc_at(s, at_line, at_col);
                emit_op(s, OP_get_array_el);
"""),
("""            return js_parse_error(s, "await in default expression");
        if (next_token(s))
            return -1;
        if (js_parse_unary(s, PF_POW_FORBIDDEN))
            return -1;
        emit_op(s, OP_await);
""","""            return js_parse_error(s, "await in default expression");
        const int await_line = s->token.line_num, await_col = s->token.col_num;
        if (next_token(s))
            return -1;
        if (js_parse_unary(s, PF_POW_FORBIDDEN))
            return -1;
        emit_source_loc_at(s, await_line, await_col);
        emit_op(s, OP_await);
"""),
("""        return NULL;
    for (JSObject *o = p; o && o->class_id != JS_CLASS_PROXY; o = o->shape->proto) {
        JSProperty *pr;
""","""        return NULL;
    if (js_class_has_bytecode(p->class_id)) {
        JSProperty *pr;
        JSShapeProperty *prs = find_own_property(&pr, p, JS_ATOM_prototype);
        const bool is_class = prs && !(prs->flags & (JS_PROP_WRITABLE | JS_PROP_TMASK)); /* a function's can be set */
        prs = find_own_property(&pr, p, JS_ATOM_name);
        if (is_class && prs && !(prs->flags & JS_PROP_TMASK) && JS_IsString(pr->u.value) && JS_VALUE_GET_STRING(pr->u.value)->len > 0)
            return JS_ToCString(ctx, pr->u.value);
    }
    for (JSObject *o = p; o && o->class_id != JS_CLASS_PROXY; o = o->shape->proto) {
        JSProperty *pr;
"""),
("""    } else {
        res = JS_Call(ctx, handler, JS_UNDEFINED, 1, &arg);
    }
    if (rt->promise_hook) {
""","""    } else {
        JSValueConst outer = rt->reaction; /* whose handler runs: js_waiting_frames() */
        rt->reaction = argv[0];
        res = JS_Call(ctx, handler, JS_UNDEFINED, 1, &arg);
        rt->reaction = outer;
    }
    if (rt->promise_hook) {
"""),
('    int32_t thrown_pc;\n    int first_col;','    int32_t thrown_pc;\n    JSValueConst reaction;\n    int first_col;'),
('    rt->prepare_stack = rt->thrown = rt->thrown_by = JS_UNDEFINED;\n','    rt->prepare_stack = rt->thrown = rt->thrown_by = JS_UNDEFINED;\n    rt->reaction = JS_UNDEFINED;\n'))
# util.getCallSites() leaves out its own frame
sub('src/edge_util.cc',("""  const uint32_t raw_frames = RawCallSiteFramesForEdge(frames);
  napi_value raw_out = nullptr;""","""  const uint32_t raw_frames = frames + 1;
  napi_value raw_out = nullptr;"""),
("CreateSkippedCallSitesArray(env, raw_out, kEdgeInternalCallSiteFrames, &out)","CreateSkippedCallSitesArray(env, raw_out, 1, &out)"))
# The frame of a function in C is nobody's: js_waiting_frames() asks
text = open(Q+'quickjs.c').read()
start = '    sf->prev_frame = prev_sf;\n    rt->current_stack_frame = sf;\n'
assert text.count(start) == 3
open(Q+'quickjs.c', 'w').write(text.replace(start, start + '    sf->cur_gc_obj = NULL;\n'))
# `import` where there is no module, in V8's words and at the word itself: what Node looks for to say that the file is an ES module
sub(Q+'quickjs.c',("""        import_col_num = s->token.col_num;
        if (next_token(s))
            return -1;
        if (s->token.val == '.') {
""","""        import_col_num = s->token.col_num;
        import_token = s->token;
        if (next_token(s))
            return -1;
        if (s->token.val != '.' && s->token.val != '(' && !s->is_module) {
            js_place_token(s, &import_token);
            return js_parse_error(s, "Cannot use import statement outside a module");
        }
        if (s->token.val == '.') {
"""),
("""            if (!s->is_module)
                return js_parse_error(s, "import.meta only valid in module code");
""","""            if (!s->is_module) {
                js_place_token(s, &import_token);
                return js_parse_error(s, "Cannot use 'import.meta' outside a module");
            }
"""),
('static __exception int js_parse_postfix_expr(JSParseState *s, int parse_flags)\n{\n','''/* The place of `s->token` is that of `at`, for an error; its value stays, which has to be freed */
static void js_place_token(JSParseState *s, const JSToken *at)
{
    s->token.line_num = at->line_num;
    s->token.col_num = at->col_num;
    s->token.ptr = at->ptr;
    s->token.line_start = at->line_start;
}

static __exception int js_parse_postfix_expr(JSParseState *s, int parse_flags)
{
    JSToken import_token;
'''))
sub(Q+'quickjs.c',('js_parse_error(s, "unsupported keyword: %s",',"js_parse_error(s, \"Unexpected token '%s'\","))
# What stands where a statement should have ended, worded as everywhere else
sub(Q+'quickjs.c',("""        return js_parse_error(s, "expecting '%c'", ';');
    }
    return next_token(s);
}
""","""        /* `await x` where await is only a name */
        if (s->last_ptr - s->buf_start >= 5 && !memcmp(s->last_ptr - 5, "await", 5) &&
            (s->last_ptr - s->buf_start == 5 || !lre_js_is_ident_next(s->last_ptr[-6])))
            return js_parse_error(s, "await is only valid in async functions and the top level bodies of modules");
        return js_parse_expect(s, ';');
    }
    return next_token(s);
}
"""))
