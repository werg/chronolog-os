/* The end of quickjs.c: what the value serializer asks beyond the public API (quickjs-clone.h) */
#include "quickjs-clone.h"

JSCloneClass JS_CloneClass(JSValueConst obj)
{
    if (JS_VALUE_GET_TAG(obj) != JS_TAG_OBJECT)
        return JSC_OTHER;
    int id = JS_VALUE_GET_OBJ(obj)->class_id;
    if (id >= JS_CLASS_UINT8C_ARRAY && id <= JS_CLASS_DATAVIEW)
        return JSC_VIEW;
    switch (id) {
    case JS_CLASS_OBJECT: return JSC_OBJECT;
    case JS_CLASS_ARRAY: return JSC_ARRAY;
    case JS_CLASS_DATE: return JSC_DATE;
    case JS_CLASS_NUMBER: return JSC_NUMBER;
    case JS_CLASS_STRING: return JSC_STRING;
    case JS_CLASS_BOOLEAN: return JSC_BOOLEAN;
    case JS_CLASS_BIG_INT: return JSC_BIGINT;
    case JS_CLASS_SYMBOL: return JSC_SYMBOL;
    case JS_CLASS_REGEXP: return JSC_REGEXP;
    case JS_CLASS_MAP: return JSC_MAP;
    case JS_CLASS_SET: return JSC_SET;
    case JS_CLASS_ARRAY_BUFFER: return JSC_BUFFER;
    case JS_CLASS_SHARED_ARRAY_BUFFER: return JSC_SHARED_BUFFER;
    case JS_CLASS_ERROR: return JSC_ERROR;
    default: return JSC_OTHER;
    }
}

bool JS_CloneStackFull(JSContext *ctx)
{
    return js_check_stack_overflow(ctx->rt, 16384);
}

bool JS_CloneIsPlain(JSContext *ctx, JSValueConst obj)
{
    JSObject *p = JS_VALUE_GET_OBJ(obj);
    JSShape *sh = p->shape;
    JSShapeProperty *prs = get_shape_prop(sh);
    int i;
    if (p->class_id != JS_CLASS_OBJECT ||
        (sh->proto && sh->proto != JS_VALUE_GET_OBJ(ctx->class_proto[JS_CLASS_OBJECT])))
        return false;
    for (i = 0; i < sh->prop_count; i++, prs++)
        if (prs->atom != JS_ATOM_NULL && JS_AtomGetKind(ctx, prs->atom) == JS_ATOM_KIND_PRIVATE)
            return false;
    return true;
}

int JS_CloneKey(JSContext *ctx, JSAtom atom, uint32_t *index, const uint8_t **p8, const uint16_t **p16, uint32_t *len)
{
    JSString *p;
    if (JS_AtomIsArrayIndex(ctx, index, atom))
        return 1;
    p = ctx->rt->atom_array[atom];
    *len = p->len;
    *p8 = p->is_wide_char ? NULL : str8(p);
    *p16 = p->is_wide_char ? str16(p) : NULL;
    return 0;
}

int JS_ClonePlainKeys(JSContext *ctx, JSValueConst obj, JSAtom *atoms, int max)
{
    JSShape *sh = JS_VALUE_GET_OBJ(obj)->shape;
    JSShapeProperty *prs = get_shape_prop(sh);
    uint32_t index;
    int i, n = 0;
    for (i = 0; i < sh->prop_count; i++, prs++) {
        if (prs->atom == JS_ATOM_NULL || !(prs->flags & JS_PROP_ENUMERABLE) || JS_AtomGetKind(ctx, prs->atom) != JS_ATOM_KIND_STRING)
            continue;
        if (n == max || JS_AtomIsArrayIndex(ctx, &index, prs->atom))
            goto other;
        atoms[n++] = JS_DupAtom(ctx, prs->atom);
    }
    return n;
other:
    while (n)
        JS_FreeAtom(ctx, atoms[--n]);
    return -1;
}

int JS_CloneOwnData(JSContext *ctx, JSValueConst obj, JSAtom atom, JSValue *value)
{
    JSProperty *pr;
    JSShapeProperty *prs = find_own_property(&pr, JS_VALUE_GET_OBJ(obj), atom);
    if (!prs || (prs->flags & JS_PROP_TMASK) || !(prs->flags & JS_PROP_ENUMERABLE))
        return 0;
    *value = js_dup(pr->u.value);
    return 1;
}

JSValue JS_CloneData(JSValueConst obj)
{
    return js_dup(JS_VALUE_GET_OBJ(obj)->u.object_data);
}

int JS_CloneString(JSContext *ctx, JSValueConst val, const uint8_t **p8, const uint16_t **p16, uint32_t *len, JSValue *keep)
{
    JSString *p;
    *keep = JS_VALUE_GET_TAG(val) == JS_TAG_STRING_ROPE ? js_linearize_string_rope(ctx, val) : js_dup(val);
    if (JS_IsException(*keep))
        return -1;
    p = JS_VALUE_GET_STRING(*keep);
    *len = p->len;
    *p8 = p->is_wide_char ? NULL : str8(p);
    *p16 = p->is_wide_char ? str16(p) : NULL;
    return 0;
}

JSValue JS_CloneNewString8(JSContext *ctx, const uint8_t *buf, uint32_t len)
{
    if (len > JS_STRING_LEN_MAX)
        return JS_ThrowRangeError(ctx, "invalid string length");
    return len ? js_new_string8_len(ctx, (const char *)buf, len) : js_empty_string(ctx->rt);
}

int JS_CloneBigInt(JSContext *ctx, JSValueConst val, int *sign, uint32_t **words, uint32_t *count)
{
    uint32_t small, n, i, *out;
    const uint32_t *tab;
    if (JS_VALUE_GET_TAG(val) == JS_TAG_SHORT_BIG_INT) {
        small = JS_VALUE_GET_SHORT_BIG_INT(val);
        tab = &small;
        n = 1;
    } else {
        JSBigInt *p = JS_VALUE_GET_PTR(val);
        tab = p->tab;
        n = p->len;
    }
    out = js_malloc(ctx, n * sizeof(*out));
    if (!out)
        return -1;
    *sign = tab[n - 1] >> 31;
    uint64_t carry = *sign;
    for (i = 0; i < n; i++) {
        carry += *sign ? (uint32_t)~tab[i] : tab[i];
        out[i] = (uint32_t)carry;
        carry >>= 32;
    }
    while (n > 0 && out[n - 1] == 0)
        n--;
    *words = out;
    *count = n;
    return 0;
}

JSValue JS_CloneNewBigInt(JSContext *ctx, int sign, const uint8_t *bytes, size_t len)
{
    size_t i, n = len / 4 + 2;
    JSBigInt *p;
    if (n > JS_BIGINT_MAX_SIZE)
        return JS_ThrowRangeError(ctx, "BigInt is too large to allocate");
    p = js_bigint_new(ctx, n);
    if (!p)
        return JS_EXCEPTION;
    for (i = 0; i < n; i++)
        p->tab[i] = 0;
    for (i = 0; i < len; i++)
        p->tab[i / 4] |= (uint32_t)bytes[i] << (i % 4 * 8);
    if (sign) {
        uint64_t carry = 1;
        for (i = 0; i < n; i++) {
            carry += (uint32_t)~p->tab[i];
            p->tab[i] = (uint32_t)carry;
            carry >>= 32;
        }
    }
    while (p->len > 1 && p->tab[p->len - 1] == (uint32_t)((int32_t)p->tab[p->len - 2] >> 31))
        p->len--;
    return JS_CompactBigInt(ctx, p);
}

bool JS_ClonePacked(JSValueConst obj, uint32_t *len)
{
    JSObject *p = JS_VALUE_GET_OBJ(obj);
    JSValue length;
    if (p->class_id != JS_CLASS_ARRAY || !p->fast_array)
        return false;
    length = p->prop[0].u.value;
    if (JS_VALUE_GET_TAG(length) != JS_TAG_INT || (uint32_t)JS_VALUE_GET_INT(length) != p->u.array.count)
        return false;
    *len = p->u.array.count;
    return true;
}

bool JS_ClonePackedAt(JSValueConst obj, uint32_t i, JSValue *out)
{
    JSObject *p = JS_VALUE_GET_OBJ(obj);
    if (!p->fast_array || i >= p->u.array.count)
        return false;
    *out = js_dup(p->u.array.u.values[i]);
    return true;
}

int JS_CloneNamedKeys(JSContext *ctx, JSValueConst obj, JSAtom **atoms, uint32_t *count)
{
    JSShape *sh = JS_VALUE_GET_OBJ(obj)->shape;
    JSShapeProperty *prs = get_shape_prop(sh);
    uint32_t n = 0, index;
    int i;
    JSAtom *out = js_malloc(ctx, (sh->prop_count + 1) * sizeof(*out));
    if (!out)
        return -1;
    for (i = 0; i < sh->prop_count; i++, prs++) {
        if (prs->atom != JS_ATOM_NULL && (prs->flags & JS_PROP_ENUMERABLE) &&
            JS_AtomGetKind(ctx, prs->atom) == JS_ATOM_KIND_STRING && !JS_AtomIsArrayIndex(ctx, &index, prs->atom))
            out[n++] = JS_DupAtom(ctx, prs->atom);
    }
    *atoms = out;
    *count = n;
    return 0;
}

/* V8's bits for the flags, in the order global, ignoreCase, multiline, sticky, unicode, dotAll, linear, hasIndices, unicodeSets */
static const int js_clone_re_flags[9] = {
    LRE_FLAG_GLOBAL, LRE_FLAG_IGNORECASE, LRE_FLAG_MULTILINE, LRE_FLAG_STICKY, LRE_FLAG_UNICODE, LRE_FLAG_DOTALL, 0,
    LRE_FLAG_INDICES, LRE_FLAG_UNICODE_SETS
};

int JS_CloneRegExp(JSContext *ctx, JSValueConst obj, JSValue *source)
{
    JSRegExp *re = &JS_VALUE_GET_OBJ(obj)->u.regexp;
    int flags = lre_get_flags(str8(re->bytecode)), v8 = 0, i;
    for (i = 0; i < 9; i++)
        if (flags & js_clone_re_flags[i])
            v8 |= 1 << i;
    *source = js_regexp_get_source(ctx, obj);
    return JS_IsException(*source) ? -1 : v8;
}

JSValue JS_CloneNewRegExp(JSContext *ctx, JSValueConst source, uint32_t flags)
{
    static const char letters[9] = "gimyus\0dv";
    char text[10];
    int i, n = 0;
    JSValue f, bc;
    if (flags >= 1u << 9 || (flags & 1 << 6))
        return JS_ThrowSyntaxError(ctx, "invalid regular expression flags");
    for (i = 0; i < 9; i++)
        if (flags & 1u << i)
            text[n++] = letters[i];
    f = JS_NewStringLen(ctx, text, n);
    if (JS_IsException(f))
        return f;
    bc = js_compile_regexp(ctx, source, f);
    JS_FreeValue(ctx, f);
    if (JS_IsException(bc))
        return bc;
    return js_regexp_constructor_internal(ctx, JS_UNDEFINED, js_dup(source), bc);
}

int JS_CloneEntries(JSContext *ctx, JSValueConst obj, JSValue **tab, uint32_t *count)
{
    JSObject *p = JS_VALUE_GET_OBJ(obj);
    JSMapState *s = p->u.map_state;
    bool set = p->class_id == JS_CLASS_SET;
    struct list_head *el;
    uint32_t n = 0;
    JSValue *out = js_malloc(ctx, (s->record_count * 2 + 1) * sizeof(*out));
    if (!out)
        return -1;
    list_for_each(el, &s->records) {
        JSMapRecord *mr = list_entry(el, JSMapRecord, link);
        if (mr->empty)
            continue;
        out[n++] = js_dup(mr->key);
        if (!set)
            out[n++] = js_dup(mr->value);
    }
    *tab = out;
    *count = n;
    return 0;
}

JSValue JS_CloneNewCollection(JSContext *ctx, bool set)
{
    return js_map_constructor(ctx, JS_UNDEFINED, 0, NULL, set ? MAGIC_SET : 0);
}

int JS_CloneAdd(JSContext *ctx, JSValueConst coll, JSValueConst key, JSValueConst value, bool set)
{
    JSValueConst argv[2] = { key, value };
    JSValue r = js_map_set(ctx, coll, 2, argv, set ? MAGIC_SET : 0);
    if (JS_IsException(r))
        return -1;
    JS_FreeValue(ctx, r);
    return 0;
}

void JS_CloneBufferInfo(JSValueConst obj, JSCloneBuffer *out)
{
    JSArrayBuffer *b = JS_VALUE_GET_OBJ(obj)->u.array_buffer;
    out->data = b->data;
    out->len = b->byte_length;
    out->max = array_buffer_is_resizable(b) ? b->max_byte_length : -1;
    out->detached = b->detached;
}

JSValue JS_CloneNewBuffer(JSContext *ctx, const uint8_t *data, size_t len, int64_t max)
{
    uint64_t m = max;
    JSValue obj = js_array_buffer_constructor3(ctx, JS_UNDEFINED, len, max < 0 ? NULL : &m, JS_CLASS_ARRAY_BUFFER,
                                               NULL, js_array_buffer_realloc, NULL, true);
    if (!JS_IsException(obj) && len)
        memcpy(JS_VALUE_GET_OBJ(obj)->u.array_buffer->data, data, len);
    return obj;
}

JSValue JS_CloneNewSharedBuffer(JSContext *ctx, uint8_t *data, size_t len, int64_t max)
{
    uint64_t m = max;
    return js_array_buffer_constructor3(ctx, JS_UNDEFINED, len, max < 0 ? NULL : &m, JS_CLASS_SHARED_ARRAY_BUFFER,
                                        data, NULL, NULL, false);
}

JSValue JS_CloneViewInfo(JSContext *ctx, JSValueConst obj, JSCloneView *out)
{
    JSObject *p = JS_VALUE_GET_OBJ(obj);
    JSTypedArray *ta = p->u.typed_array;
    bool view = p->class_id == JS_CLASS_DATAVIEW;
    out->type = view ? -1 : p->class_id - JS_CLASS_UINT8C_ARRAY;
    out->outside = view ? dataview_is_oob(p) : typed_array_is_oob(p);
    out->tracking = ta->track_rab;
    out->offset = ta->offset;
    out->length = ta->length;
    if (ta->track_rab && !out->outside) {
        out->length = ta->buffer->u.array_buffer->byte_length - ta->offset;
        if (!view)
            out->length &= ~((1u << typed_array_size_log2(p->class_id)) - 1);
    }
    return js_dup(JS_MKPTR(JS_TAG_OBJECT, ta->buffer));
}

JSValue JS_CloneNewView(JSContext *ctx, JSValueConst buffer, int type, uint32_t offset, int64_t length)
{
    JSValue a = js_uint32(offset), b = js_int64(length), r;
    JSValueConst argv[3] = { buffer, a, b };
    int argc = length < 0 ? 2 : 3;
    r = type < 0 ? js_dataview_constructor(ctx, JS_UNDEFINED, argc, argv)
                 : JS_NewTypedArray(ctx, argc, argv, (JSTypedArrayEnum)type);
    JS_FreeValue(ctx, b);
    return r;
}

JSValue JS_CloneNewError(JSContext *ctx, int kind)
{
    static const int errors[6] = { JS_EVAL_ERROR, JS_RANGE_ERROR, JS_REFERENCE_ERROR, JS_SYNTAX_ERROR, JS_TYPE_ERROR, JS_URI_ERROR };
    return JS_NewObjectProtoClass(ctx, kind < 1 || kind > 6 ? ctx->class_proto[JS_CLASS_ERROR] : ctx->native_error_proto[errors[kind - 1]],
                                  JS_CLASS_ERROR);
}
