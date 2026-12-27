# The engine says what V8 says where programs read it: positions, stack traces, messages of TypeError and SyntaxError
Q='napi/quickjs/deps/quickjs/quickjs.c'
C='napi/quickjs/src/internal/napi_contextify.cc'
# A function compiled from a source keeps the source's lines and has no name of its own, as V8's compileFunction
sub(C,('std::string compile_source = "(function anonymous(";','std::string compile_source = "(function (";'),
    ('            .line_num = 1,\n        };\n        JSValue bytecode = JS_Eval2(ctx, compile_source.c_str()','            .line_num = -1,\n        };\n        JSValue bytecode = JS_Eval2(ctx, compile_source.c_str()'))
# An uncaught error without an arrow message has none, rather than the word "undefined"
sub(C,('''        if (JS_IsUndefined(value))
        {
            JS_FreeValue(ctx_, value);
            return napi_util__::create_undefined(env_, &out->stderr_line);
        }''','''        if (JS_IsUndefined(value))
        {
            JS_FreeValue(ctx_, value);
            return napi_ok;
        }'''),('''        if (!JS_IsObject(raw_error))
            return napi_util__::create_undefined(env_, &out->stderr_line);''','''        if (!JS_IsObject(raw_error))
            return napi_ok;'''))

# --- stack traces as V8 writes them
# The receiver's type is the name of its constructor (read without running any code); the global object has none
sub(Q,('''    p = JS_VALUE_GET_OBJ(this_val);
    if (p->class_id >= ctx->rt->class_count)
        return NULL;
    return JS_AtomToCString(ctx, ctx->rt->class_array[p->class_id].class_name);
}''','''    p = JS_VALUE_GET_OBJ(this_val);
    if (p->class_id >= ctx->rt->class_count || p == JS_VALUE_GET_OBJ(ctx->global_obj))
        return NULL;
    for (JSObject *o = p; o && o->class_id != JS_CLASS_PROXY; o = o->shape->proto) {
        JSProperty *pr;
        JSShapeProperty *prs = find_own_property(&pr, o, JS_ATOM_constructor);
        if (!prs)
            continue;
        if ((prs->flags & JS_PROP_TMASK) != JS_PROP_NORMAL || JS_VALUE_GET_TAG(pr->u.value) != JS_TAG_OBJECT)
            break;
        JSProperty *name_pr;
        prs = find_own_property(&name_pr, JS_VALUE_GET_OBJ(pr->u.value), JS_ATOM_name);
        if (prs && (prs->flags & JS_PROP_TMASK) == JS_PROP_NORMAL && JS_IsString(name_pr->u.value) &&
            JS_VALUE_GET_STRING(name_pr->u.value)->len > 0)
            return JS_ToCString(ctx, name_pr->u.value);
        break;
    }
    return JS_AtomToCString(ctx, ctx->rt->class_array[p->class_id].class_name);
}

static JSValue js_function_apply(JSContext *ctx, JSValueConst this_val,
                                 int argc, JSValueConst *argv, int magic);
static JSValue js_function_call(JSContext *ctx, JSValueConst this_val,
                                int argc, JSValueConst *argv);
static JSValue js_reflect_apply(JSContext *ctx, JSValueConst this_val,
                                int argc, JSValueConst *argv);

/* Frames that V8 does not show: call, apply, a bound function, and functions of the embedder (C closures) */
static bool js_frame_is_hidden(JSObject *p)
{
    if (p->class_id == JS_CLASS_BOUND_FUNCTION || p->class_id == JS_CLASS_C_CLOSURE ||
        p->class_id == JS_CLASS_C_FUNCTION_DATA)
        return true;
    if (p->class_id != JS_CLASS_C_FUNCTION)
        return false;
    return p->u.cfunc.c_function.generic_magic == js_function_apply ||
           p->u.cfunc.c_function.generic == js_function_call ||
           p->u.cfunc.c_function.generic == js_reflect_apply;
}

/* One line of a stack trace, without "    at ". `location` is NULL for a builtin. */
static void js_format_frame(DynBuf *dbuf, bool is_constructor, const char *type_name,
                            const char *func_name, const char *location)
{
    bool named = func_name && func_name[0];
    bool accessor = named && (!strncmp(func_name, "get ", 4) || !strncmp(func_name, "set ", 4));
    bool typed = !is_constructor && type_name && type_name[0] && !accessor;
    if (!is_constructor && !typed && !named && location) {
        dbuf_putstr(dbuf, location);
        return;
    }
    if (is_constructor)
        dbuf_putstr(dbuf, "new ");
    if (typed)
        dbuf_printf(dbuf, "%s.", type_name);
    dbuf_putstr(dbuf, named ? func_name : "<anonymous>");
    dbuf_printf(dbuf, " (%s)", location ? location : "<anonymous>");
}'''))
s=open(Q).read()
a=s.index('''            const char *type_name_str;

            /* func_name_str is UTF-8 encoded if needed */''')
z=s.index('''            dbuf_putc(&dbuf, '\\n');
        }
        i++;''',a)
s=s[:a]+'''            const char *type_name_str;
            DynBuf where;

            /* func_name_str is UTF-8 encoded if needed */
            func_name_str = get_func_name(ctx, sf->cur_func);
            type_name_str = sf->is_constructor
                                ? NULL
                                : get_stack_frame_type_name(ctx, sf->this_val);
            js_dbuf_init(ctx, &where);
            if (b && sf->cur_pc) {
                const char *atom_str;
                int line_num1, col_num1;
                uint32_t pc;

                pc = sf->cur_pc - b->byte_code_buf - 1;
                line_num1 = find_line_num(ctx, b, pc, &col_num1);
                atom_str = b->filename ? JS_AtomToCString(ctx, b->filename) : NULL;
                dbuf_putstr(&where, atom_str ? atom_str : "<null>");
                JS_FreeCString(ctx, atom_str);
                if (line_num1 != -1)
                    dbuf_printf(&where, ":%d:%d", line_num1, col_num1);
            } else if (b) {
                // FIXME(bnoordhuis) Missing `sf->cur_pc = pc` in bytecode
                // handler in JS_CallInternal. Almost never user observable
                // except with intercepting JS proxies that throw exceptions.
                dbuf_putstr(&where, "missing");
            }
            dbuf_putc(&where, '\\0');
            dbuf_putstr(&dbuf, "    at ");
            js_format_frame(&dbuf, sf->is_constructor, type_name_str, func_name_str,
                            b && !dbuf_error(&where) ? (const char *)where.buf : NULL);
            dbuf_free(&where);
            JS_FreeCString(ctx, type_name_str);
            JS_FreeCString(ctx, func_name_str);
'''+s[z:]
s=s.replace('''        p = JS_VALUE_GET_OBJ(sf->cur_func);
        b = NULL;
        backtrace_barrier = false;
''','''        p = JS_VALUE_GET_OBJ(sf->cur_func);
        if (js_frame_is_hidden(p))
            continue;
        b = NULL;
        backtrace_barrier = false;
''',1)
# CallSite.toString, for Error.prepareStackTrace
a=s.index('''    js_dbuf_init(ctx, &dbuf);
    if (csd->is_constructor)
        dbuf_putstr(&dbuf, "new ");''')
z=s.index('''    JS_FreeCString(ctx, filename);
    JS_FreeCString(ctx, func_name);
    JS_FreeCString(ctx, type_name);
    if (dbuf_error(&dbuf)) {''',a)
s=s[:a]+'''    js_dbuf_init(ctx, &dbuf);
    {
        DynBuf where;
        js_dbuf_init(ctx, &where);
        if (filename && filename[0]) {
            dbuf_putstr(&where, filename);
            if (csd->line_num >= 0)
                dbuf_printf(&where, ":%d:%d", csd->line_num, csd->col_num);
        } else if (!csd->native) {
            dbuf_putstr(&where, "<anonymous>");
        }
        dbuf_putc(&where, '\\0');
        js_format_frame(&dbuf, csd->is_constructor, type_name, func_name,
                        csd->native || dbuf_error(&where) ? NULL : (const char *)where.buf);
        dbuf_free(&where);
    }

'''+s[z:]
open(Q,'w').write(s)

# --- messages
sub(Q,("\"cannot read property '%s' of null\", prop","\"Cannot read properties of null (reading '%s')\", prop"),
    ("\"cannot read property '%s' of undefined\", prop","\"Cannot read properties of undefined (reading '%s')\", prop"),
    ("\"cannot read property '%s' of null\", atom","\"Cannot read properties of null (reading '%s')\", atom"),
    ("\"cannot read property '%s' of undefined\", atom","\"Cannot read properties of undefined (reading '%s')\", atom"),
    ("\"cannot set property '%s' of null\", prop","\"Cannot set properties of null (setting '%s')\", prop"),
    ("\"cannot set property '%s' of undefined\", prop","\"Cannot set properties of undefined (setting '%s')\", prop"))
# JSON.parse
sub(Q,('''            js_parse_error(s, "unexpected token: '%.*s'",
                           (int)(s->buf_ptr - s->token.ptr), s->token.ptr);
        }
        goto fail;''','''            json_unexpected_token(s);
        }
        goto fail;'''),
    ('''        if (js_parse_error(s, "unexpected data at the end")) {''','''        if (js_parse_error(s, "Unexpected non-whitespace character after JSON at position %d",
                           (int)(s->token.ptr - s->buf_start))) {'''),
    ('''static JSValue JS_ParseJSON_internal(''','''static JSValue JS_ParseJSON_internal('''))
sub(Q,('''    default:
    def_token:
        if (s->token.val == TOK_EOF) {
            js_parse_error(s, "Unexpected end of JSON input");''','''    default:
    def_token:
        if (s->token.val == TOK_EOF) {
            js_parse_error(s, "Unexpected end of JSON input");'''))
s=open(Q).read()
a=s.index('static JSValue json_parse_value(JSParseState *s, JSONParseRecord *pr)')
s=s[:a]+'''/* V8's words for a token that cannot be there, with what surrounds it */
static void json_unexpected_token(JSParseState *s)
{
    const uint8_t *start = s->buf_start, *end = s->buf_end, *at = s->token.ptr;
    int len = end - start, pos = at - start, n = 1;

    if (s->token.val == TOK_NUMBER || s->token.val == TOK_STRING) {
        js_parse_error(s, "Unexpected %s in JSON at position %d",
                       s->token.val == TOK_NUMBER ? "number" : "string", pos);
        return;
    }
    while (at + n < end && (at[n] & 0xc0) == 0x80)
        n++;
    if (len <= 20) {
        js_parse_error(s, "Unexpected token '%.*s', \\"%.*s\\" is not valid JSON", n, at, len, start);
    } else {
        int from = pos < 10 ? 0 : pos - 10, to = pos + 10 > len ? len : pos + 10;
        while (from > 0 && (start[from] & 0xc0) == 0x80)
            from--;
        while (to < len && (start[to] & 0xc0) == 0x80)
            to++;
        js_parse_error(s, "Unexpected token '%.*s', %s\\"%.*s\\"%s is not valid JSON", n, at,
                       from ? "..." : "", to - from, start + from, to < len ? "..." : "");
    }
}

'''+s[a:]
open(Q,'w').write(s)

# --- "o.a is not a function": what was called is named from the caller's bytecode
sub(Q,('''static JSValue JS_ThrowTypeErrorNotAFunction(JSContext *ctx)
{
    return JS_ThrowTypeError(ctx, "not a function");
}''','''static JSValue JS_ThrowTypeErrorNotAFunction(JSContext *ctx)
{
    return JS_ThrowTypeError(ctx, "not a function");
}

static JSValue js_throw_callee(JSContext *ctx, const char *what);'''))
sub(Q,('''        not_a_function:
            return JS_ThrowTypeErrorNotAFunction(caller_ctx);''','''        not_a_function:
            return js_throw_callee(caller_ctx, "function");'''),
    ('''        not_a_function:
            return JS_ThrowTypeErrorNotAFunction(ctx);
        }
        return call_func(ctx, func_obj, new_target, argc,''','''        not_a_function:
            return js_throw_callee(ctx, "constructor");
        }
        return call_func(ctx, func_obj, new_target, argc,'''),
    ('''    if (unlikely(!p->is_constructor))
        return JS_ThrowTypeErrorNotAConstructor(ctx, func_obj);''','''    if (unlikely(!p->is_constructor))
        return js_throw_callee(ctx, "constructor");'''))
s=open(Q).read()
s+=open(os.path.join(HERE,'patches','callee.c')).read()
open(Q,'w').write(s)

# Deeper than one megabyte allows (Node goes to about ten thousand frames); more than two exhausts the host's stack first
sub('napi/quickjs/deps/quickjs/quickjs.h',('#define JS_DEFAULT_STACK_SIZE (1024 * 1024)','#define JS_DEFAULT_STACK_SIZE (2 * 1024 * 1024)'))
# Error.stackTraceLimit up to a few hundred
sub(Q,('    JSCallSiteData csd[64];','    JSCallSiteData csd[200];'))

# `new X()` is at `new`, as V8 reports it
sub(Q,('''    bool accept_lparen = (parse_flags & PF_POSTFIX_CALL) != 0;
''','''    bool accept_lparen = (parse_flags & PF_POSTFIX_CALL) != 0;
    int new_line_num = 0, new_col_num = 0;
'''),('''    case TOK_NEW:
        if (next_token(s))''','''    case TOK_NEW:
        new_line_num = s->token.line_num;
        new_col_num = s->token.col_num;
        if (next_token(s))'''),
    ('''                    } else if (call_type == FUNC_CALL_NEW) {
                        emit_op(s, OP_call_constructor);
                        emit_u16(s, arg_count);''','''                    } else if (call_type == FUNC_CALL_NEW) {
                        emit_source_loc_at(s, new_line_num, new_col_num);
                        emit_op(s, OP_call_constructor);
                        emit_u16(s, arg_count);'''))
# Writing to what cannot be written
sub(Q,('''                if (type == JS_THROW_VAR_RO)
                    JS_ThrowTypeErrorReadOnly(ctx, JS_PROP_THROW, atom);''','''                if (type == JS_THROW_VAR_RO)
                    JS_ThrowTypeError(ctx, "Assignment to constant variable.");'''))

# A call is at what was called (the property's name, or the function's), as V8 reports it
sub(Q,('''    int new_line_num = 0, new_col_num = 0;
''','''    int new_line_num = 0, new_col_num = 0;
    int callee_line_num = s->token.line_num, callee_col_num = s->token.col_num;
'''),('''        parse_property:
            if (s->token.val == TOK_PRIVATE_NAME) {''','''        parse_property:
            callee_line_num = s->token.line_num;
            callee_col_num = s->token.col_num;
            if (s->token.val == TOK_PRIVATE_NAME) {'''),
    ('''            emit_func_call:
                switch(opcode) {''','''            emit_func_call:
                emit_source_loc_at(s, callee_line_num, callee_col_num);
                switch(opcode) {'''),
    ('''                /* drop the index */
                emit_op(s, OP_drop);

                /* apply function call */''','''                /* drop the index */
                emit_op(s, OP_drop);

                /* apply function call */
                emit_source_loc_at(s, callee_line_num, callee_col_num);'''))

# What a property's write refuses, naming the object as V8 does: #<Constructor> (found without running code) or [object Array]
s=open(Q).read()
s=s.replace("static int JS_ThrowTypeErrorReadOnly(JSContext *ctx, int flags, JSAtom atom)\n{",
    """static void js_object_label(JSContext *ctx, JSValueConst obj, char *buf, size_t size);

static int JS_ThrowTypeErrorReadOnly(JSContext *ctx, int flags, JSAtom atom, JSValueConst obj)
{""")
s=s.replace("""        JS_ThrowTypeErrorAtom(ctx, "'%s' is read-only", atom);""","""        char name[ATOM_GET_STR_BUF_SIZE], label[128];
        JS_AtomGetStr(ctx, name, sizeof(name), atom);
        js_object_label(ctx, obj, label, sizeof(label));
        JS_ThrowTypeError(ctx, "Cannot assign to read only property '%s' of object '%s'", name, label);""")
def once(a,b,n=1):
    global s
    assert s.count(a)==n,(a,s.count(a)); s=s.replace(a,b)
once("return JS_ThrowTypeErrorReadOnly(ctx, flags, JS_ATOM_length);","return JS_ThrowTypeErrorReadOnly(ctx, flags, JS_ATOM_length, JS_MKPTR(JS_TAG_OBJECT, p));",3)
once("ret = JS_ThrowTypeErrorReadOnly(ctx, flags, prop);","ret = JS_ThrowTypeErrorReadOnly(ctx, flags, prop, this_obj);")
once("return JS_ThrowTypeErrorReadOnly(ctx, JS_PROP_THROW, prop);","return JS_ThrowTypeErrorReadOnly(ctx, JS_PROP_THROW, prop, ctx->global_obj);",2)
once("""static int call_setter(JSContext *ctx, JSObject *setter,
                       JSValueConst this_obj, JSValue val, int flags)
{""","""static int call_setter(JSContext *ctx, JSObject *setter,
                       JSValueConst this_obj, JSValue val, int flags, JSAtom prop)
{""")
once("return call_setter(ctx, pr->u.getset.setter, this_obj, val, flags);","return call_setter(ctx, pr->u.getset.setter, this_obj, val, flags, prop);",2)
once("ret = call_setter(ctx, setter, this_obj, val, flags);","ret = call_setter(ctx, setter, this_obj, val, flags, prop);")
once("""            JS_ThrowTypeError(ctx, "no setter for property");""","""            char name[ATOM_GET_STR_BUF_SIZE], label[128];
            JS_AtomGetStr(ctx, name, sizeof(name), prop);
            js_object_label(ctx, this_obj, label, sizeof(label));
            JS_ThrowTypeError(ctx, "Cannot set property %s of %s which has only a getter", name, label);""")
# adding to an object that takes no more
once("""            ret = JS_ThrowTypeErrorOrFalse(ctx, flags, "object is not extensible");""","""            char name[ATOM_GET_STR_BUF_SIZE];
            JS_AtomGetStr(ctx, name, sizeof(name), prop);
            ret = JS_ThrowTypeErrorOrFalse(ctx, flags, "Cannot add property %s, object is not extensible", name);""",2)
once("""    not_extensible:
        return JS_ThrowTypeErrorOrFalse(ctx, flags, "object is not extensible");""","""    not_extensible:
        {
            char name[ATOM_GET_STR_BUF_SIZE];
            JS_AtomGetStr(ctx, name, sizeof(name), prop);
            return JS_ThrowTypeErrorOrFalse(ctx, flags, "Cannot define property %s, object is not extensible", name);
        }""")
once("static JSValue JS_ParseJSON_internal(","""static void js_object_label(JSContext *ctx, JSValueConst obj, char *buf, size_t size)
{
    const char *name = NULL;
    if (JS_VALUE_GET_TAG(obj) == JS_TAG_OBJECT) {
        int id = JS_VALUE_GET_OBJ(obj)->class_id;
        if (id == JS_CLASS_ARRAY) {
            snprintf(buf, size, "[object Array]");
            return;
        }
        if (id != JS_CLASS_PROXY)
            name = get_stack_frame_type_name(ctx, obj);
    }
    snprintf(buf, size, "#<%s>", name && name[0] ? name : "Object");
    JS_FreeCString(ctx, name);
}

static JSValue JS_ParseJSON_internal(""")
open(Q,'w').write(s)

# A new SharedArrayBuffer is zeros. (Node's own lock for its loader thread was made of what the memory held before.)
sub('napi/quickjs/src/internal/napi_shared_array_buffer.cc',('''new (std::nothrow) uint8_t[header_size() + size];''','''new (std::nothrow) uint8_t[header_size() + size]();'''))

# A stack starts with "Name: message" where no Error.prepareStackTrace makes it: the errors of a new vm context
sub(Q,('''    } else {
        js_dbuf_init(ctx, &dbuf);
        if (stack_trace_limit == 0)
            goto done;''','''    } else {
        js_dbuf_init(ctx, &dbuf);
        if (JS_IsObject(error_val)) {
            JSValue pending = JS_GetException(ctx);
            const char *part[2] = { "Error", "" };
            const char *read[2] = { NULL, NULL };
            for (int k = 0; k < 2; k++) {
                JSValue v = JS_GetPropertyStr(ctx, error_val, k ? "message" : "name");
                if (JS_IsException(v))
                    JS_FreeValue(ctx, JS_GetException(ctx));
                else if (!JS_IsUndefined(v) && (read[k] = JS_ToCString(ctx, v)) != NULL)
                    part[k] = read[k];
                else
                    JS_FreeValue(ctx, JS_GetException(ctx));
                JS_FreeValue(ctx, v);
            }
            dbuf_printf(&dbuf, "%s%s%s\\n", part[0], part[0][0] && part[1][0] ? ": " : "", part[1]);
            JS_FreeCString(ctx, read[0]);
            JS_FreeCString(ctx, read[1]);
            JS_Throw(ctx, pending);
        }
        if (stack_trace_limit == 0)
            goto done;'''))

# Deleting what cannot be deleted
sub(Q,('''        JS_ThrowTypeError(ctx, "could not delete property");''','''        char name[ATOM_GET_STR_BUF_SIZE], label[128];
        JS_AtomGetStr(ctx, name, sizeof(name), prop);
        js_object_label(ctx, obj, label, sizeof(label));
        JS_ThrowTypeError(ctx, "Cannot delete property '%s' of %s", name, label);'''))
# crypto.getHashes() has the names that createHash() and createSign() take, as RSA-SHA256, which some libraries look for in it first
sub('src/crypto/edge_crypto_binding.cc',('''      &unique_hashes);
#endif
  static const char* kFallbackCandidates[] = {''','''      &unique_hashes);
#endif
  EVP_MD_do_all_sorted(
      [](const EVP_MD*, const char* name, const char*, void* arg) {
        // Known by name is not enough: MD4 and others are only in OpenSSL's legacy provider
        const EVP_MD* known = name == nullptr ? nullptr : EVP_get_digestbyname(name);
        EVP_MD* real = known == nullptr ? nullptr : EVP_MD_fetch(nullptr, EVP_MD_get0_name(known), nullptr);
        if (real == nullptr) return;
        EVP_MD_free(real);
        static_cast<std::unordered_set<std::string>*>(arg)->emplace(name);
      },
      &unique_hashes);
  static const char* kFallbackCandidates[] = {'''))
# What an earlier call left in OpenSSL's queue is no reason of this one: ERR_get_error() takes the oldest
sub('src/crypto/edge_secure_context_bridge.h',('#include <openssl/ssl.h>\n','#include <openssl/err.h>\n#include <openssl/ssl.h>\n'),('  *out = reinterpret_cast<SecureContextHolder*>(raw);\n','  ERR_clear_error();\n  *out = reinterpret_cast<SecureContextHolder*>(raw);\n'))
# A file with module syntax that has to be a script: Node says how to make it a module, before the error itself
sub('src/edge_process.h',('#endif  // EDGE_PROCESS_H_','''// process.emit('warning') at once, for what is said before an error that ends the program
void EdgeEmitWarningSync(napi_env env, const char* message);

#endif  // EDGE_PROCESS_H_'''))
s=open('src/edge_process.cc').read(); open('src/edge_process.cc','w').write(s+'''
void EdgeEmitWarningSync(napi_env env, const char* message) {
  EmitProcessMethodsWarningSync(env, message, "Warning", "");
}
''')
sub('src/edge_module_loader.cc',('static napi_value CreateContextifyCjsLoaderResult(napi_env env,\n','''// The pending exception stays
static void SayHowToLoadAsModule(napi_env env, napi_value filename) {
  napi_value error = nullptr;
  if (napi_get_and_clear_last_exception(env, &error) != napi_ok || error == nullptr) return;
  EdgeEmitWarningSync(env, ("Failed to load the ES module: " + ValueToUtf8(env, filename) +
                            ". Make sure to set \\"type\\": \\"module\\" in the nearest package.json file or use the .mjs extension.").c_str());
  napi_throw(env, error);
}

static napi_value CreateContextifyCjsLoaderResult(napi_env env,
'''),
('        return CreateContextifyCjsLoaderResult(env, nullptr, true);\n      }\n      return nullptr;  // Preserve the compile error.\n','        return CreateContextifyCjsLoaderResult(env, nullptr, true);\n      }\n      if (produce_status == napi_pending_exception && !should_detect_module && can_parse_as_module) SayHowToLoadAsModule(env, filename);\n      return nullptr;  // Preserve the compile error.\n'),
('''  if (status != napi_pending_exception || !should_detect_module) {
    return nullptr;
  }
''','''  if (status != napi_pending_exception) {
    return nullptr;
  }
'''),
('''  if (!can_parse_as_esm) {
    if (compile_error != nullptr) napi_throw(env, compile_error);
    return nullptr;
  }

  return CreateContextifyCjsLoaderResult(env, nullptr, true);''','''  if (!can_parse_as_esm || !should_detect_module) {
    if (compile_error != nullptr) napi_throw(env, compile_error);
    if (can_parse_as_esm) SayHowToLoadAsModule(env, filename);
    return nullptr;
  }

  return CreateContextifyCjsLoaderResult(env, nullptr, true);'''))
