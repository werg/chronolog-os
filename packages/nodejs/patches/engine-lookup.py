# The commonest ways to reach and make a property don't take the general road.
# Methods of strings and arrays: such objects are "exotic" only for their elements, so for any other name the search goes on
# with the prototype instead of starting again in JS_GetPropertyInternal. Fields of object literals and `length` and `name` of
# a new function: the property is known to be new, so it is added without asking what defineProperty has to ask.
Q='napi/quickjs/deps/quickjs/quickjs.c'
PLAIN='''                        if (unlikely(p->is_exotic)) {
                            /* XXX: should avoid the slow path for arrays
                               and typed arrays by ensuring that 'prop' is
                               not numeric */
                            obj = JS_MKPTR(JS_TAG_OBJECT, p);
                            goto %s;
'''
START='''                obj = sp[-1];
                if (likely(JS_VALUE_GET_TAG(obj) == JS_TAG_OBJECT)) {
                    p = JS_VALUE_GET_OBJ(obj);
                    for(;;) {
                        prs = find_own_property(&pr, p, atom);
                        if (prs) {
                            /* found */
                            if (unlikely(prs->flags & JS_PROP_TMASK))
                                goto %s;
'''
def field(slow):
    a, b = START % slow, PLAIN % slow
    return [(a, a.replace('''JS_TAG_OBJECT)) {
                    p = JS_VALUE_GET_OBJ(obj);
''','''JS_TAG_OBJECT) || is_string_method(obj, atom)) {
                    p = JS_VALUE_GET_OBJ(JS_VALUE_GET_TAG(obj) == JS_TAG_OBJECT ? obj : ctx->class_proto[JS_CLASS_STRING]);
''')), (b, b.replace('p->is_exotic)','p->is_exotic && !is_exotic_for_elements(p, atom))').replace('''                            /* XXX: should avoid the slow path for arrays
                               and typed arrays by ensuring that 'prop' is
                               not numeric */
''',''))]
sub(Q,
('''static JSValue JS_GetPropertyInternal(JSContext *ctx, JSValueConst obj,
                                      JSAtom prop, JSValueConst this_obj,
                                      bool throw_ref_error)
{
''','''/* arrays and String objects treat only their elements and `length` in a way of their own */
static inline bool is_exotic_for_elements(JSObject *p, JSAtom prop)
{
    return (p->class_id == JS_CLASS_ARRAY || p->class_id == JS_CLASS_STRING) && !__JS_AtomIsTaggedInt(prop);
}

/* a property that a string has only through String.prototype */
static inline bool is_string_method(JSValueConst obj, JSAtom prop)
{
    return JS_VALUE_GET_TAG(obj) == JS_TAG_STRING && prop != JS_ATOM_length && !__JS_AtomIsTaggedInt(prop);
}

static JSValue JS_GetPropertyInternal(JSContext *ctx, JSValueConst obj,
                                      JSAtom prop, JSValueConst this_obj,
                                      bool throw_ref_error)
{
'''),
('''                } else {
                get_length_slow_path:
''','''                } else if (JS_VALUE_GET_TAG(obj) == JS_TAG_STRING) {
                    val = js_int32(JS_VALUE_GET_STRING(obj)->len);
                } else {
                get_length_slow_path:
'''),
*field('get_field_slow_path'), *field('get_field2_slow_path'),
('''                atom = get_u32(pc);
                pc += 4;

                ret = JS_DefinePropertyValue(ctx, sp[-2], atom, sp[-1],
                                             JS_PROP_C_W_E | JS_PROP_THROW);
''','''                atom = get_u32(pc);
                pc += 4;

                if (likely(JS_VALUE_GET_TAG(sp[-2]) == JS_TAG_OBJECT)) {
                    JSObject *p = JS_VALUE_GET_OBJ(sp[-2]);
                    JSProperty *pr;
                    if (likely(!p->is_exotic && p->extensible) && !find_own_property(&pr, p, atom)) {
                        pr = add_property(ctx, p, atom, JS_PROP_C_W_E);
                        if (unlikely(!pr))
                            goto exception;
                        pr->u.value = *--sp;
                        BREAK;
                    }
                }
                ret = JS_DefinePropertyValue(ctx, sp[-2], atom, sp[-1],
                                             JS_PROP_C_W_E | JS_PROP_THROW);
'''),
('''    js_function_set_properties(ctx, func_obj, name_atom,
                               b->defined_arg_count);

    if (b->func_kind & JS_FUNC_GENERATOR) {
''','''    {
        /* the function has no properties yet */
        JSValue name = JS_AtomToString(ctx, name_atom);
        JSProperty *pr;
        if (JS_IsException(name))
            goto fail;
        pr = add_property(ctx, JS_VALUE_GET_OBJ(func_obj), JS_ATOM_length, JS_PROP_CONFIGURABLE);
        if (pr) {
            pr->u.value = js_int32(b->defined_arg_count);
            pr = add_property(ctx, JS_VALUE_GET_OBJ(func_obj), JS_ATOM_name, JS_PROP_CONFIGURABLE);
        }
        if (!pr) {
            JS_FreeValue(ctx, name);
            goto fail;
        }
        pr->u.value = name;
    }

    if (b->func_kind & JS_FUNC_GENERATOR) {
'''),
# `NaN` is a number's name for a typed array too
('''        if (!is_num(c)) {
            if (!(c =='I' && (r_end - r) == 8 &&
                  !memcmp(r + 1, "nfinity", 7)))
''','''        if (!is_num(c)) {
            if (len == 3 && !memcmp(str8(p), "NaN", 3))
                return JS_NAN;
            if (!(c =='I' && (r_end - r) == 8 &&
                  !memcmp(r + 1, "nfinity", 7)))
'''))
