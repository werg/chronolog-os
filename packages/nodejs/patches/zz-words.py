# What a syntax error says, in V8's words where V8 says it at the same place: people look them up, and programs read them
Q='napi/quickjs/deps/quickjs/'
def says(old, new, args=''): sub(Q+'quickjs.c',('js_parse_error(s, "%s"' % old, 'js_parse_error(s, "%s"%s' % (new, args)))
sub(Q+'quickjs.c',
# The token that stands where another should
('''static int js_parse_expect(JSParseState *s, int tok)
{
    char buf[ATOM_GET_STR_BUF_SIZE];

    if (s->token.val == tok)
        return next_token(s);

    switch''','''/* The words that only strict code reserves, and await and enum, which are tokens or names by place */
static bool js_is_strict_word(JSAtom atom)
{
    return atom >= JS_ATOM_implements && atom <= JS_ATOM_yield; /* implements interface let package private protected public static yield */
}
static bool token_is_ident(int tok);

static int js_parse_unexpected(JSParseState *s)
{
    char buf[ATOM_GET_STR_BUF_SIZE];

    if (s->token.val != TOK_EOF && s->token.val != TOK_STRING && token_is_ident(s->token.val) && s->cur_func->is_strict_mode &&
        js_is_strict_word(s->token.u.ident.atom))
        return js_parse_error(s, "Unexpected strict mode reserved word");
    switch'''),
('''    case TOK_ERROR:
        return js_parse_error(s, "Invalid or unexpected token");
    default:
''','''    case TOK_PRIVATE_NAME:
        return js_parse_error(s, "Private field '%s' must be declared in an enclosing class",
                              JS_AtomGetStr(s->ctx, buf, sizeof(buf), s->token.u.ident.atom));
    case TOK_AWAIT:
    case TOK_ENUM:
        return js_parse_error(s, "Unexpected reserved word");
    case TOK_ERROR:
    case '@':
    case '#':
    case '\\\\':
        return js_parse_error(s, "Invalid or unexpected token");
    default:
'''),
('''static int js_parse_expect_semi(JSParseState *s)
''','''static int js_parse_expect(JSParseState *s, int tok)
{
    return s->token.val == tok ? next_token(s) : js_parse_unexpected(s);
}

static int js_parse_expect_semi(JSParseState *s)
'''),
('''        return js_parse_error(s, "unexpected token in expression: '%.*s'",
                              (int)(s->buf_ptr - s->token.ptr), s->token.ptr);
''','''        return js_parse_unexpected(s);
'''),
# A name twice
('''                    return js_parse_error(s, "invalid redefinition of lexical identifier");
''','''                    return js_parse_redeclared(s, name);
'''),
('''            return js_parse_error(s, "invalid redefinition of parameter name");
''','''            return js_parse_redeclared(s, name);
'''),
('''            return js_parse_error(s, "invalid redefinition of a variable");
''','''            return js_parse_redeclared(s, name);
'''),
('''                return js_parse_error(s, "invalid redefinition of global identifier");
''','''                return js_parse_redeclared(s, name);
'''),
('''            return js_parse_error(s, "invalid redefinition of lexical identifier");
''','''            return js_parse_redeclared(s, name);
'''),
('''static int define_var(JSParseState *s,''','''static int js_parse_redeclared(JSParseState *s, JSAtom name)
{
    char buf[ATOM_GET_STR_BUF_SIZE];
    return js_parse_error(s, "Identifier '%s' has already been declared", JS_AtomGetStr(s->ctx, buf, sizeof(buf), name));
}

static int define_var(JSParseState *s,'''),
('js_parse_error(s, "invalid redefinition of global identifier in module code")','js_parse_redeclared(s, func_name)'),
('js_parse_error(s, "invalid redefinition of global identifier")','js_parse_redeclared(s, func_name)'),
('''                    js_parse_error(s, "private class field is already defined");
''','''                    js_parse_redeclared(s, name);
'''),
# An argument list that doesn't end
('''                /* accept a trailing comma before the ')' */
                if (js_parse_expect(s, ','))
                    return -1;
            }
''','''                /* accept a trailing comma before the ')' */
                if (s->token.val != ',')
                    return js_parse_error(s, "missing ) after argument list");
                if (next_token(s))
                    return -1;
            }
'''),
('''                    /* accept a trailing comma before the ')' */
                    if (js_parse_expect(s, ','))
                        return -1;
''','''                    /* accept a trailing comma before the ')' */
                    if (s->token.val != ',')
                        return js_parse_error(s, "missing ) after argument list");
                    if (next_token(s))
                        return -1;
'''),
# Labels, breaks
('''        return js_parse_error(s, "break/continue label not found");
''','''        char buf[ATOM_GET_STR_BUF_SIZE];
        return js_parse_error(s, "Undefined label '%s'", JS_AtomGetStr(s->ctx, buf, sizeof(buf), name));
'''),
('''                js_parse_error(s, "duplicate label name");
''','''                char buf[ATOM_GET_STR_BUF_SIZE];
                js_parse_error(s, "Label '%s' has already been declared", JS_AtomGetStr(ctx, buf, sizeof(buf), label_name));
'''),
# Declarations
('''                    js_parse_error(s, "missing initializer for variable");
''','''                    js_parse_error(s, "Missing initializer in %s declaration", tok == TOK_CONST ? "const" : "using");
'''),
('''            } else {
                return js_parse_error(s, "variable name expected");
            }
        }
        if (s->token.val != ',')
''','''            } else if (s->token.val == '[' || s->token.val == '{') {
                return js_parse_error(s, "Missing initializer in destructuring declaration");
            } else {
                return js_parse_unexpected(s);
            }
        }
        if (s->token.val != ',')
'''),
('''            js_parse_error(s, "class declarations can't appear in single-statement context");
''','''            js_parse_unexpected(s);
'''),
('''        js_parse_error(s, "class statement requires a name");
''','''        js_parse_unexpected(s);
'''),
('''        if (!(decl_mask & DECL_MASK_OTHER)) {
            js_parse_error(s, "lexical declarations can't appear in single-statement context");
''','''        if (!(decl_mask & DECL_MASK_OTHER)) {
            if (s->token.val == TOK_CONST)
                js_parse_unexpected(s);
            else
                js_parse_error(s, "Lexical declaration cannot appear in a single-statement context");
'''),
('''                        js_parse_error(s, "invalid switch statement");
''','''                        js_parse_unexpected(s);
'''),
# Parameters
('''            if (rest && s->token.val != ')') {
                js_parse_expect(s, ')');
''','''            if (rest && s->token.val != ')') {
                js_parse_error(s, s->token.val == '=' ? "Rest parameter may not have a default initializer" : "Rest parameter must be last formal parameter");
'''),
('''            js_parse_error(s, "invalid number of arguments for getter or setter");
''','''            js_parse_error(s, func_type == JS_PARSE_FUNC_GETTER ? "Getter must not have any formal parameters." : "Setter must have exactly one formal parameter.");
'''),
('''            return js_parse_error(s, "a declaration in the head of a for-%s loop can't have an initializer",
''','''            return js_parse_error(s, "for-%s loop variable declaration may not have an initializer.",
'''),
('''            return js_parse_error(s, "'for await' loop should be used with 'of'");
''','''            return js_parse_unexpected(s);
'''),
('''                if (!token_is_ident(s->token.val)) {
                    return js_parse_error(s, "expecting field name");
''','''                if (!token_is_ident(s->token.val)) {
                    if (s->token.val == TOK_TEMPLATE)
                        return js_parse_error(s, "Invalid tagged template on optional chain");
                    return js_parse_unexpected(s);
'''),
# A regular expression that isn't one, with the expression
('''        JS_ThrowSyntaxError(ctx, "%s", error_msg);
''','''        const char *source = JS_ToCString(ctx, pattern), *set = JS_IsUndefined(flags) ? NULL : JS_ToCString(ctx, flags);
        JS_ThrowSyntaxError(ctx, "Invalid regular expression: /%s/%s: %s", source ? source : "", set ? set : "", error_msg);
        JS_FreeCString(ctx, source);
        JS_FreeCString(ctx, set);
'''))
for old, new in {
'unexpected end of string': 'Invalid or unexpected token', 'unexpected end of comment': 'Invalid or unexpected token', 'unexpected character': 'Invalid or unexpected token',
'invalid number literal': 'Invalid or unexpected token', 'invalid UTF-8 sequence': 'Invalid or unexpected token', 'invalid first character of private name': 'Invalid or unexpected token',
'unexpected end of regexp': 'Invalid regular expression: missing /', 'unexpected line terminator in regexp': 'Invalid regular expression: missing /',
"expected '}' after template expression": 'Missing } in template expression', 'template literal cannot appear in an optional chain': 'Invalid tagged template on optional chain',
'Octal literals are not allowed in strict mode': 'Octal literals are not allowed in strict mode.',
'return not in a function': 'Illegal return statement', 'break must be inside a loop or switch': 'Illegal break statement',
'continue must be inside a loop': 'Illegal continue statement: no surrounding iteration statement', 'line terminator not allowed after throw': 'Illegal newline after throw',
'duplicate default': 'More than one default clause in switch statement', 'expecting catch or finally': 'Missing catch or finally after try',
'invalid assignment left-hand side': 'Invalid left-hand side in assignment', 'invalid for-in/of left-hand side': 'Invalid left-hand side in for-loop',
'invalid destructuring target': 'Invalid destructuring assignment target', 'assignment rest property must be last': 'Rest element must be last element',
'rest element must be the last one': 'Rest element must be last element', 'invalid lvalue in strict mode': 'Unexpected eval or arguments in strict mode',
'invalid variable name in strict mode': 'Unexpected eval or arguments in strict mode', 'invalid argument name in strict code': 'Unexpected eval or arguments in strict mode',
'invalid import binding': 'Unexpected eval or arguments in strict mode', 'invalid function name in strict code': 'Unexpected eval or arguments in strict mode', "'let' is not a valid lexical identifier": 'let is disallowed as a lexically bound name',
"invalid lexical variable name 'let'": 'let is disallowed as a lexically bound name', "lexical declarations can't appear in single-statement context": 'Lexical declaration cannot appear in a single-statement context',
'invalid keyword: with': 'Strict mode code may not include a with statement', 'cannot delete a direct reference in strict mode': 'Delete of an unqualified identifier in strict mode.',
'cannot delete a private class field': 'Private fields can not be deleted', 'new.target only allowed within functions': 'new.target expression is not allowed here',
'super() is only valid in a derived class constructor': "'super' keyword unexpected here", "invalid use of 'super'": "'super' keyword unexpected here",
'property constructor appears more than once': 'A class may only have one constructor', 'duplicate __proto__ property name': 'Duplicate __proto__ fields are not allowed in object literals',
"unparenthesized unary expression can't appear on the left-hand side of '**'": 'Unary operator used immediately before exponentiation expression. Parenthesis must be used to disambiguate operator precedence',
'function name expected': 'Function statements require a function name', 'yield in default expression': 'Yield expression not allowed in formal parameter',
'await in default expression': 'Illegal await-expression in formal parameters of async function',
}.items(): says(old, new)
# Where only the name of what was wanted was said: what stands there instead
for old in ('invalid property name', 'invalid method name', 'invalid field name', 'identifier expected', 'string expected', 'from clause expected', 'identifier or string expected', "expecting 'as'",
    'invalid export syntax', 'variable name expected', 'missing formal parameter', 'meta expected', 'expecting target', 'missing binding pattern'):
    sub(Q+'quickjs.c',('js_parse_error(s, "%s")' % old, 'js_parse_unexpected(s)'))
sub(Q+'quickjs.c',('js_parse_error(s, "expecting \'%c\'", \'}\')', 'js_parse_unexpected(s)'))
sub(Q+'quickjs.c',('return js_parse_error(s, "\'%s\' is a reserved identifier",\n                          JS_AtomGetStr(s->ctx, buf1, sizeof(buf1),\n                                        s->token.u.ident.atom));',
'(void)buf1;\n    return js_parse_error(s, js_is_strict_word(s->token.u.ident.atom) ? "Unexpected strict mode reserved word" : "Unexpected reserved word");'),
('"undefined private field \'%s\'"','"Private field \'%s\' must be declared in an enclosing class"'),
('js_parse_error(s, "unexpected \'yield\' keyword")','js_parse_error(s, s->cur_func->is_strict_mode ? "Unexpected strict mode reserved word" : "Yield expression not allowed in formal parameter")'),
('js_parse_error(s, "invalid increment/decrement operand")','js_parse_error(s, "Invalid left-hand side expression in %s operation", s->token.val == TOK_INC || s->token.val == TOK_DEC ? "postfix" : "prefix")'),
('"invalid regular expression flags"','"Invalid regular expression flags"'))
s=open(Q+'libregexp.c').read()
for old, new in {'nothing to repeat': 'Nothing to repeat', 'invalid class range': 'Range out of order in character class', 'duplicate group name': 'Duplicate capture group name',
'invalid group name': 'Invalid capture group name', 'group name not defined': 'Invalid named capture referenced', 'expecting group name': 'Invalid named reference', 'invalid group': 'Invalid group',
'invalid repetition count': 'numbers out of order in {} quantifier', 'too many captures': 'Too many captures', 'extraneous characters at the end': 'Unmatched \')\'',
'invalid escape sequence in regular expression': 'Invalid escape', 'invalid decimal escape in regular expression': 'Invalid decimal escape', 'back reference out of range in regular expression': 'Invalid escape',
'unknown unicode property name': 'Invalid property name', 'unknown unicode property value': 'Invalid property name', 'unknown unicode script': 'Invalid property name', 'unknown unicode general category': 'Invalid property name'}.items():
    assert '"%s"' % old in s, old; s=s.replace('"%s"' % old, '"%s"' % new)
for a, b in (('''    case '{':
        if (s->is_unicode) {
            return re_parse_error(s, "syntax error");''', 'Nothing to repeat'), ('''    case '}':
        if (s->is_unicode)
            return re_parse_error(s, "syntax error");''', 'Lone quantifier brackets')):
    assert s.count(a)==1, a; s=s.replace(a,a.replace('syntax error',b))
a='''        return re_parse_error(s, "expecting '%c'", c);'''
assert a in s; s=s.replace(a,'''        return c == ')' ? re_parse_error(s, "Unterminated group") : re_parse_error(s, "expecting '%c'", c);''')
open(Q+'libregexp.c','w').write(s)
# An import of what a module doesn't export: the module as the import names it, and the place of the import. Node looks for these words, and says of a CommonJS module what to
# write instead. `pos`: where the name stands in the module's text.
sub(Q+'quickjs.c',('''typedef struct JSExportEntry {
''','''typedef struct JSExportEntry {
    int pos; /* in the text, of an indirect export */
'''),('''typedef struct JSImportEntry {
''','''typedef struct JSImportEntry {
    int pos; /* in the text */
'''),
('''static int js_parse_expect_semi(JSParseState *s)
''','''static int js_parse_here(JSParseState *s)
{
    return (int)(s->token.ptr - s->buf_start);
}

static int js_parse_expect_semi(JSParseState *s)
'''),
('''static int add_import(JSParseState *s, JSModuleDef *m,
                      JSAtom local_name, JSAtom import_name)
''','''static int add_import(JSParseState *s, JSModuleDef *m,
                      JSAtom local_name, JSAtom import_name, int pos)
'''),
('''    mi->var_idx = var_idx;
    return 0;
''','''    mi->var_idx = var_idx;
    mi->pos = pos;
    return 0;
'''),
('add_import(s, m, local_name, import_name))','add_import(s, m, local_name, import_name, pos))'),
('''    JSModuleImportPhaseEnum import_phase = JS_MODULE_IMPORT_PHASE_EVALUATION;

    if (next_token(s))
        return -1;

    first_import =''','''    JSModuleImportPhaseEnum import_phase = JS_MODULE_IMPORT_PHASE_EVALUATION;
    int pos;

    if (next_token(s))
        return -1;

    pos = js_parse_here(s);
    first_import ='''),
('''            while (s->token.val != '}') {
                if (token_is_ident(s->token.val)) {
                    import_name =''','''            while (s->token.val != '}') {
                pos = js_parse_here(s);
                if (token_is_ident(s->token.val)) {
                    import_name ='''),
('''        while (s->token.val != '}') {
            if (token_is_ident(s->token.val)) {
                local_name = JS_DupAtom(ctx, s->token.u.ident.atom);
            } else if (s->token.val == TOK_STRING) {
                local_name =''','''        while (s->token.val != '}') {
            int pos = js_parse_here(s);
            if (token_is_ident(s->token.val)) {
                local_name = JS_DupAtom(ctx, s->token.u.ident.atom);
            } else if (s->token.val == TOK_STRING) {
                local_name ='''),
('''            if (!me)
                return -1;
            if (s->token.val != ',')
''','''            if (!me)
                return -1;
            me->pos = pos;
            if (s->token.val != ',')
'''),
('''            bc_put_leb128(s, me->u.req_module_idx);
''','''            bc_put_leb128(s, me->u.req_module_idx);
            bc_put_leb128(s, me->pos);
'''),
('''        bc_put_leb128(s, mi->req_module_idx);
''','''        bc_put_leb128(s, mi->req_module_idx);
        bc_put_leb128(s, mi->pos);
'''),
('''                if (bc_get_leb128_int(s, &me->u.req_module_idx))
                    goto fail;
''','''                if (bc_get_leb128_int(s, &me->u.req_module_idx) || bc_get_leb128_int(s, &me->pos))
                    goto fail;
'''),
('''            if (bc_get_leb128_int(s, &mi->req_module_idx))
''','''            if (bc_get_leb128_int(s, &mi->req_module_idx) || bc_get_leb128_int(s, &mi->pos))
'''),
('''static int js_read_function(JSContext *ctx, JSFunctionBytecode *b)
{
''','''static const char *js_code_end(JSCode *code)
{
    return code->text + code->text_len;
}

static int js_read_function(JSContext *ctx, JSFunctionBytecode *b)
{
'''),
('''static void js_resolve_export_throw_error(JSContext *ctx,
''','''static const char *js_code_end(JSCode *code);

static void JS_PRINTF_FORMAT_ATTR(2, 3) js_throw_syntax_unplaced(JSContext *ctx, JS_PRINTF_FORMAT const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    JS_ThrowError2(ctx, JS_SYNTAX_ERROR, false, fmt, ap);
    va_end(ap);
}

/* `m` imports `name`, or passes it on, from its request `req`, and that has no such export */
static void js_throw_no_export(JSContext *ctx, JSResolveResultEnum res, JSModuleDef *m, int req, JSAtom name, int pos)
{
    char of[ATOM_GET_STR_BUF_SIZE], what[ATOM_GET_STR_BUF_SIZE];
    JSFunctionBytecode *b = NULL;
    const char *text, *start, *end, *at, *file;
    int line = 1, col = 1;

    if (res == JS_RESOLVE_RES_EXCEPTION)
        return;
    JS_AtomGetStr(ctx, of, sizeof(of), m->req_module_entries[req].module_name);
    JS_AtomGetStr(ctx, what, sizeof(what), name);
    if (res == JS_RESOLVE_RES_CIRCULAR)
        js_throw_syntax_unplaced(ctx, "Detected cycle while resolving name '%s' in '%s'", what, of);
    else if (res == JS_RESOLVE_RES_AMBIGUOUS)
        js_throw_syntax_unplaced(ctx, "The requested module '%s' contains conflicting star exports for name '%s'", of, what);
    else
        js_throw_syntax_unplaced(ctx, "The requested module '%s' does not provide an export named '%s'", of, what);
    if (JS_VALUE_GET_TAG(m->func_obj) == JS_TAG_OBJECT && js_class_has_bytecode(JS_VALUE_GET_OBJ(m->func_obj)->class_id))
        b = JS_VALUE_GET_OBJ(m->func_obj)->u.func.function_bytecode;
    else if (JS_VALUE_GET_TAG(m->func_obj) == JS_TAG_FUNCTION_BYTECODE)
        b = JS_VALUE_GET_PTR(m->func_obj);
    start = text = b && b->code ? js_code_text(b->code, 0, 0) : NULL;
    end = text ? js_code_end(b->code) : NULL;
    if (text && pos <= end - text) {
        for (at = text; at < text + pos; at++) {
            if (*at == '\\n') {
                line++;
                col = 1;
                start = at + 1;
            } else {
                col += (*at & 0xC0) == 0x80 ? 0 : (uint8_t)*at >= 0xF0 ? 2 : 1;
            }
        }
    }
    file = JS_AtomToCString(ctx, m->module_name);
    build_backtrace(ctx, ctx->rt->current_exception, JS_UNDEFINED, file, line, col, 0);
    if (text)
        js_error_in_text(ctx, ctx->rt->current_exception, start, end);
    JS_FreeCString(ctx, file);
}

static void js_resolve_export_throw_error(JSContext *ctx,
'''),
('''                    JSModuleDef *m1 =
                        m->req_module_entries[me->u.req_module_idx].module;
                    js_resolve_export_throw_error(ctx, res, m1, me->local_name);
''','''                    js_throw_no_export(ctx, res, m, me->u.req_module_idx, me->local_name, me->pos);
'''),
('''                // the binding is missing from m1, report that one
                js_resolve_export_throw_error(ctx, ret, m1, me->local_name);
''','''                js_throw_no_export(ctx, ret, m, me->u.req_module_idx, me->local_name, me->pos);
'''),
('''                    js_resolve_export_throw_error(ctx, ret, m1, mi->import_name);
''','''                    js_throw_no_export(ctx, ret, m, mi->req_module_idx, mi->import_name, mi->pos);
'''))
sub(Q+'quickjs.c',('''        return js_parse_error(s, "expected 'of' or 'in' in for control expression");
''','''        return js_parse_unexpected(s);
'''),('''                return js_parse_error(s, "invalid use of 'import()'");
            if (js_parse_assign_expr(s))
''','''                return js_parse_error(s, "invalid use of 'import()'");
            if (s->token.val == ')')
                return js_parse_error(s, "import() requires a specifier");
            if (js_parse_assign_expr(s))
'''))
sub('src/internal_binding/binding_module_wrap.cc',('''  if (unofficial_napi_module_wrap_instantiate(env, instance->module_handle) != napi_ok) {
''','''  if (unofficial_napi_module_wrap_instantiate(env, instance->module_handle) != napi_ok) {
    EdgeDecorateErrorStack(env);
'''))
