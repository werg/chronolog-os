# --- sourceURL and sourceMapURL of scripts, functions and modules: Edge left them out, so no source map was ever found
Q='napi/quickjs/deps/quickjs/'
s=open(Q+'quickjs.c').read(); open(Q+'quickjs.c','w').write(s+open(os.path.join(HERE,'patches','text.c')).read())
sub('napi/include/unofficial_napi.h',('NAPI_EXTENSION_WASMER_EXTERN napi_status unofficial_napi_get_promise_details(','''// Sets `sourceURL` and `sourceMapURL` of `object` after the magic comments of `source`
NAPI_EXTENSION_WASMER_EXTERN napi_status unofficial_napi_set_source_magic(napi_env env, napi_value object, napi_value source);
NAPI_EXTENSION_WASMER_EXTERN napi_status unofficial_napi_get_promise_details('''))
sub('napi/quickjs/src/unofficial_napi.cc',('    napi_status NAPI_CDECL unofficial_napi_get_promise_details(','''    int JS_GetSourceMagic(JSContext *ctx, JSValueConst source, JSValue *url, JSValue *map_url);
    napi_status NAPI_CDECL unofficial_napi_set_source_magic(napi_env env, napi_value object, napi_value source)
    {
        if (!napi_util__::check_value(env, object) || !napi_util__::check_value(env, source))
            return napi_invalid_arg;
        JSContext *ctx = env->context();
        JSValue url, map_url, target = napi_quickjs_value_inner(env, object);
        if (JS_GetSourceMagic(ctx, napi_quickjs_value_inner(env, source), &url, &map_url) < 0)
            return napi_pending_exception;
        if (JS_SetPropertyStr(ctx, target, "sourceURL", url) < 0)
        {
            JS_FreeValue(ctx, map_url);
            return napi_pending_exception;
        }
        return JS_SetPropertyStr(ctx, target, "sourceMapURL", map_url) < 0 ? napi_pending_exception : napi_ok;
    }

    napi_status NAPI_CDECL unofficial_napi_get_promise_details('''))
sub('src/edge_module_loader.cc',
  ('  napi_set_named_property(env, this_arg, "sourceURL", filename);\n','  unofficial_napi_set_source_magic(env, this_arg, code);\n'),
  ('''  if (status == napi_ok && compile_result != nullptr) {
    return CreateContextifyCjsLoaderResult(''','''  if (status == napi_ok && compile_result != nullptr) {
    unofficial_napi_set_source_magic(env, compile_result, code);
    return CreateContextifyCjsLoaderResult('''),
  ('''  if (compile_status != napi_ok || out == nullptr) {
    return nullptr;
  }
''','''  if (compile_status != napi_ok || out == nullptr) {
    return nullptr;
  }
  unofficial_napi_set_source_magic(env, out, code);
'''))
sub('src/internal_binding/binding_module_wrap.cc',('''      int32_t line_offset = 0;
      int32_t column_offset = 0;
      if (argc >= 4 && argv[3]''','''      unofficial_napi_set_source_magic(env, this_arg, argv[2]);
      int32_t line_offset = 0;
      int32_t column_offset = 0;
      if (argc >= 4 && argv[3]'''))

# --- strings from native code took two bytes for each character, also those that need only one: the text of every file read
sub(Q+'quickjs.c',("""    str = js_alloc_string(ctx, len, 1);
    if (unlikely(!str))
        return JS_EXCEPTION;
    memcpy(str16(str), buf, len * sizeof(*buf));
    return JS_MKPTR(JS_TAG_STRING, str);
}
""","""    size_t narrow = 0;
    while (narrow < len && buf[narrow] < 256)
        narrow++;
    str = js_alloc_string(ctx, len, narrow < len);
    if (unlikely(!str))
        return JS_EXCEPTION;
    if (narrow < len) {
        memcpy(str16(str), buf, len * sizeof(*buf));
    } else {
        for (narrow = 0; narrow < len; narrow++)
            str8(str)[narrow] = buf[narrow];
        str8(str)[len] = '\\0';
    }
    return JS_MKPTR(JS_TAG_STRING, str);
}
"""))
sub(Q+'quickjs.h',('JS_EXTERN JSValue JS_NewStringUTF16(','JS_EXTERN JSValue JS_NewStringLatin1(JSContext *ctx, const char *buf, size_t len);\nJS_EXTERN JSValue JS_NewStringUTF16('))
F='napi/quickjs/src/js_native_api_quickjs.cc'
sub(F,("""  std::vector<uint16_t> utf16;
  utf16.reserve(length);
""","""  // The length of the run of ASCII from here, eight bytes at a time
  auto ascii = [&](size_t from) {
    size_t at = from;
    for (uint64_t eight; at + 8 <= length; at += 8)
    {
      std::memcpy(&eight, str + at, 8);
      if ((eight & 0x8080808080808080u) != 0) break;
    }
    while (at < length && static_cast<uint8_t>(str[at]) < 0x80) ++at;
    return at - from;
  };
  if (ascii(0) == length) return JS_NewStringLatin1(ctx, str, length);

  std::vector<uint16_t> utf16;
  utf16.reserve(length);
"""),("""      utf16.push_back(static_cast<uint16_t>(b0));
      ++i;
      continue;
""","""      const auto *from = reinterpret_cast<const uint8_t *>(str) + i;
      const size_t run = ascii(i);
      utf16.insert(utf16.end(), from, from + run);
      i += run;
      continue;
"""))
s=open(F).read(); a=s.index('    // Check if conversion to UTF-8 is needed\n'); b=s.index('    if (JS_IsException(out))',a)
s=s[:a]+'    JSValue out = JS_NewStringLatin1(env->context(), str, length);\n'+s[b:]; s=s.replace('    // QuickJS JS_NewStringLen handles UTF-8.\n    // For pure Latin-1 (ISO-8859-1), if the string contains characters > 0x7F,\n    // they need to be converted to UTF-8 for QuickJS.\n',''); open(F,'w').write(s)
s=open('src/edge_buffer.cc').read(); a=s.index('  if (enc == kEncLatin1) {\n    std::vector<char16_t> u16(n);'); b=s.index('  if (enc == kEncUtf16Le) {',a)
s=s[:a]+"""  if (enc == kEncLatin1) {
    napi_value out = nullptr;
    napi_create_string_latin1(env, reinterpret_cast<const char*>(p), n, &out);
    return out;
  }
"""+s[b:]; open('src/edge_buffer.cc','w').write(s)
