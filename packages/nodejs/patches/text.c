
/* `//# sourceURL=…` and `//# sourceMappingURL=…` (also `//@`), the last of each, as V8 reads them: up to the
   next white space, and nothing if a quote stands in it or more follows on the line. undefined where there is none. */
int JS_GetSourceMagic(JSContext *ctx, JSValueConst source, JSValue *url, JSValue *map_url)
{
    static const char *const kNames[] = {"sourceURL=", "sourceMappingURL="};
    JSValue *out[] = {url, map_url};
    bool seen[] = {false, false};
    JSValue text;
    JSString *p;
    int64_t at;

    *url = *map_url = JS_UNDEFINED;
    text = JS_ToString(ctx, source); /* a rope becomes one string */
    if (JS_VALUE_GET_TAG(text) == JS_TAG_STRING_ROPE) {
        JSValue whole = js_linearize_string_rope(ctx, text);
        JS_FreeValue(ctx, text);
        text = whole;
    }
    if (JS_IsException(text))
        return -1;
    p = JS_VALUE_GET_STRING(text);
    for (at = (int64_t)p->len - 4; at >= 0 && !(seen[0] && seen[1]); at--) {
        uint32_t mark = string_get(p, at + 2);
        int64_t from, to, end;
        int which;
        if ((mark != '#' && mark != '@') || string_get(p, at) != '/' || string_get(p, at + 1) != '/')
            continue;
        from = at + 3;
        if (!lre_is_space(string_get(p, from)))
            continue;
        while (from < p->len && lre_is_space(string_get(p, from)) && string_get(p, from) != '\n')
            from++;
        for (which = 0; which < 2; which++) {
            size_t i = 0, n = strlen(kNames[which]);
            while (i < n && from + (int64_t)i < p->len && string_get(p, from + i) == (uint8_t)kNames[which][i])
                i++;
            if (i == n)
                break;
        }
        if (which == 2 || seen[which])
            continue;
        seen[which] = true;
        from += strlen(kNames[which]);
        while (from < p->len && lre_is_space(string_get(p, from)) && string_get(p, from) != '\n')
            from++;
        for (to = from; to < p->len && !lre_is_space(string_get(p, to)); to++)
            if (string_get(p, to) == '"' || string_get(p, to) == '\'')
                break;
        for (end = to; end < p->len && string_get(p, end) != '\n' && string_get(p, end) != '\r'; end++)
            if (!lre_is_space(string_get(p, end)))
                break;
        if (to == from || (end < p->len && string_get(p, end) != '\n' && string_get(p, end) != '\r'))
            continue;
        *out[which] = js_sub_string(ctx, p, from, to);
        if (JS_IsException(*out[which]))
            break;
    }
    JS_FreeValue(ctx, text);
    if (!JS_IsException(*url) && !JS_IsException(*map_url))
        return 0;
    JS_FreeValue(ctx, *url);
    JS_FreeValue(ctx, *map_url);
    return -1;
}

/* A string of Latin-1 characters, one byte each */
JSValue JS_NewStringLatin1(JSContext *ctx, const char *buf, size_t len)
{
    JSString *str;
    if (len == 0)
        return js_empty_string(ctx->rt);
    if (len > JS_STRING_LEN_MAX)
        return JS_ThrowRangeError(ctx, "Invalid string length");
    str = js_alloc_string(ctx, len, 0);
    if (!str)
        return JS_EXCEPTION;
    memcpy(str8(str), buf, len);
    str8(str)[len] = '\0';
    return JS_MKPTR(JS_TAG_STRING, str);
}

/* The units of a string, one byte each or two (`wide`), as long as the value it gives isn't freed. */
JSValue JS_GetStringUnits(JSContext *ctx, JSValueConst value, const void **at, size_t *length, bool *wide)
{
    JSValue text = js_force_tostring(ctx, value); /* a rope becomes one string */
    JSString *p;

    if (JS_IsException(text))
        return text;
    p = JS_VALUE_GET_STRING(text);
    *wide = p->is_wide_char;
    *at = p->is_wide_char ? (const void *)str16(p) : (const void *)str8(p);
    *length = p->len;
    return text;
}
