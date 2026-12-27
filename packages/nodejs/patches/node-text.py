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

# --- strings between JavaScript and native code (js-text.h): from native code they took two bytes for each character, also those that need only one;
# to native code each was converted twice, once to learn its length. One character that isn't ASCII made all of the text slow
same(Q+'js-text.h',open(os.path.join(HERE,'patches','js-text.h')).read())
sub(Q+'quickjs.c',('#include "cutils.h"\n','#include "cutils.h"\n#include "js-text.h"\n'),("""    str = js_alloc_string(ctx, len, 1);
    if (unlikely(!str))
        return JS_EXCEPTION;
    memcpy(str16(str), buf, len * sizeof(*buf));
    return JS_MKPTR(JS_TAG_STRING, str);
}
""","""    const bool narrow = js_text_narrow(buf, len);
    str = js_alloc_string(ctx, len, !narrow);
    if (unlikely(!str))
        return JS_EXCEPTION;
    if (narrow) {
        js_text_cut(buf, len, str8(str));
        str8(str)[len] = '\\0';
    } else {
        memcpy(str16(str), buf, len * sizeof(*buf));
    }
    return JS_MKPTR(JS_TAG_STRING, str);
}
"""),("""        count = 0;
        for (pos = 0; pos < len; pos++) {
            count += src[pos] >> 7;
        }
        if (count == 0 && str->kind""","""        count = (int)js_text_high(src, len);
        if (count == 0 && str->kind"""),("""        q = str8(str_new);
        for (pos = 0; pos < len; pos++) {
            c = src[pos];
            if (c < 0x80) {
                *q++ = c;
            } else {
                *q++ = (c >> 6) | 0xc0;
                *q++ = (c & 0x3f) | 0x80;
            }
        }
""","""        q = str8(str_new);
        q += js_text_to_utf8(src, len, false, q, (size_t)len + count);
"""),("""        str_new = js_alloc_string(ctx, len * 3, 0);
        if (!str_new)
            goto fail;
        q = str8(str_new);
        pos = 0;
""","""        size_t bytes = cesu8 ? (size_t)len * 3 : js_text_utf8_length(src, len, true);
        str_new = js_alloc_string(ctx, bytes, 0);
        if (!str_new)
            goto fail;
        q = str8(str_new);
        pos = 0;
        if (!cesu8) {
            q += js_text_to_utf8(src, len, true, q, bytes);
            pos = len;
        }
"""))
sub(Q+'quickjs.h',('JS_EXTERN JSValue JS_NewStringUTF16(','JS_EXTERN JSValue JS_NewStringLatin1(JSContext *ctx, const char *buf, size_t len);\nJS_EXTERN JSValue JS_GetStringUnits(JSContext *ctx, JSValueConst value, const void **at, size_t *length, bool *wide);\nJS_EXTERN JSValue JS_NewStringUTF16('))
F='napi/quickjs/src/js_native_api_quickjs.cc'
s=open(F).read(); a=s.index('JSValue JS_NewStringLenNodeUtf8('); b=s.index('  return JS_NewStringUTF16(ctx, utf16.data(), utf16.size());\n}',a)
s=s[:a].replace('using namespace quickjs::detail;','#include "js-text.h"\n\nusing namespace quickjs::detail;',1)+"""JSValue JS_NewStringLenNodeUtf8(JSContext *ctx, const char *str, size_t length)
{
  const auto *text = reinterpret_cast<const uint8_t *>(str);
  if (js_text_ascii(text, length) == length) return JS_NewStringLatin1(ctx, str, length);
  auto *units = static_cast<uint16_t *>(js_malloc(ctx, length * 2));
  if (units == nullptr) return JS_EXCEPTION;
  JSValue out = JS_NewStringUTF16(ctx, units, js_text_from_utf8(text, length, units));
  js_free(ctx, units);
  return out;
}"""+s[b:].split('\n}',1)[1]
# The three ways to read a string: how long it is, or as much of it as the buffer takes
for name, char, size, copy in (
    ('utf8', 'char', 'js_text_utf8_length(text, length, wide)', 'copied = js_text_to_utf8(text, length, wide, reinterpret_cast<uint8_t *>(buf), bufsize - 1);'),
    ('latin1', 'char', 'length', 'copied = std::min(bufsize - 1, length);\n      if (wide) js_text_cut(static_cast<const uint16_t *>(text), copied, reinterpret_cast<uint8_t *>(buf));\n      else std::memcpy(buf, text, copied);'),
    ('utf16', 'char16_t', 'length', 'copied = std::min(bufsize - 1, length);\n      if (wide) std::memcpy(buf, text, copied * 2);\n      else js_text_widen(static_cast<const uint8_t *>(text), copied, reinterpret_cast<uint16_t *>(buf));')):
    a=s.index('  napi_status NAPI_CDECL napi_get_value_string_%s('%name); b=s.index('\n  }\n',a)+5
    s=s[:a]+"""  napi_status NAPI_CDECL napi_get_value_string_%s(napi_env env, napi_value value, %s *buf, size_t bufsize, size_t *result)
  {
    if (!napi_util__::check_value(env, value))
      return napi_quickjs_answer(env, napi_quickjs_set_last_error(env, napi_invalid_arg, "Invalid argument"));
    JSValue local = napi_quickjs_value_inner(env, value);
    if (!JS_IsString(local))
      return napi_quickjs_answer(env, napi_quickjs_set_last_error(env, napi_string_expected, "A string was expected"));
    if (buf == nullptr && result == nullptr)
      return napi_quickjs_answer(env, napi_util__::invalid_arg(env));

    const void *text;
    size_t length, copied = 0;
    bool wide;
    JSValue held = JS_GetStringUnits(env->context(), local, &text, &length, &wide);
    if (JS_IsException(held))
      return napi_quickjs_answer(env, napi_util__::return_pending_if_caught(env, "Cannot get string value"));
    if (buf == nullptr)
      copied = %s;
    else if (bufsize != 0)
    {
      %s
      buf[copied] = 0;
    }
    if (result != nullptr)
      *result = copied;
    JS_FreeValue(env->context(), held);
    return napi_quickjs_answer(env, napi_quickjs_clear_last_error(env));
  }
"""%(name,char,size,copy)+s[b:]
open(F,'w').write(s)
s=open(F).read(); a=s.index('    // Check if conversion to UTF-8 is needed\n'); b=s.index('    if (JS_IsException(out))',a)
s=s[:a]+'    JSValue out = JS_NewStringLatin1(env->context(), str, length);\n'+s[b:]; s=s.replace('    // QuickJS JS_NewStringLen handles UTF-8.\n    // For pure Latin-1 (ISO-8859-1), if the string contains characters > 0x7F,\n    // they need to be converted to UTF-8 for QuickJS.\n',''); open(F,'w').write(s)
s=open('src/edge_buffer.cc').read(); a=s.index('  if (enc == kEncLatin1) {\n    std::vector<char16_t> u16(n);'); b=s.index('  if (enc == kEncUtf16Le) {',a)
s=s[:a]+"""  if (enc == kEncLatin1) {
    napi_value out = nullptr;
    napi_create_string_latin1(env, reinterpret_cast<const char*>(p), n, &out);
    return out;
  }
"""+s[b:]; open('src/edge_buffer.cc','w').write(s)
# --- and those who read them
s=open('src/edge_buffer.cc').read(); a=s.index('  if (enc == kEncAscii || enc == kEncLatin1) {\n    size_t utf16_len = 0;'); b=s.index('  // utf8 default\n  const std::string utf8 = GetUtf8String(env, str_value);',a); c=s.index('  return true;\n',b)
s=s[:a]+"""  // One more than the text has: a zero is written after it
  size_t length = 0;
  if (enc == kEncAscii || enc == kEncLatin1) {
    if (napi_get_value_string_latin1(env, str_value, nullptr, 0, &length) != napi_ok) return false;
    out->resize(length + 1);
    if (napi_get_value_string_latin1(env, str_value, reinterpret_cast<char*>(out->data()), length + 1, &length) != napi_ok) return false;
    out->resize(length);
    return true;
  }
  if (enc == kEncUtf16Le) {
    if (napi_get_value_string_utf16(env, str_value, nullptr, 0, &length) != napi_ok) return false;
    out->resize((length + 1) * 2);
    if (napi_get_value_string_utf16(env, str_value, reinterpret_cast<char16_t*>(out->data()), length + 1, &length) != napi_ok) return false;
    out->resize(length * 2);
    return true;
  }

  // utf8 default
  if (napi_get_value_string_utf8(env, str_value, nullptr, 0, &length) != napi_ok) return true;
  out->resize(length + 1);
  if (napi_get_value_string_utf8(env, str_value, reinterpret_cast<char*>(out->data()), length + 1, &length) != napi_ok) length = 0;
  out->resize(length);
"""+s[c:]
s=s.replace("""  const std::string utf8 = GetUtf8String(env, argv[0]);
  const size_t out_len = utf8.size();
""","""  size_t out_len = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &out_len) != napi_ok) out_len = 0;
""",1); open('src/edge_buffer.cc','w').write(s)
s=open('src/edge_encoding.cc').read(); a=s.index('  size_t utf16_len = 0;',s.index('napi_value BindingEncodeUtf8String(')); b=s.index('  return MakeUint8Array(env, out.data(), out.size());',a)
s=s[:a]+"""  size_t length = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &length) != napi_ok) return GetUndefined(env);
  std::vector<char> out(length + 1);
  if (napi_get_value_string_utf8(env, argv[0], out.data(), out.size(), &length) != napi_ok) return GetUndefined(env);
  out.resize(length);
"""+s[b:]; open('src/edge_encoding.cc','w').write(s)
# A file is read into the text itself, in few calls
sub('src/edge_fs.cc',("""  char buffer[8192];
  uv_buf_t buf = uv_buf_init(buffer, sizeof(buffer));
  while (true) {
    uv_fs_read""","""  size_t used = 0;
  while (true) {
    if (result.size() - used < 4096) result.resize(used + std::max<size_t>(16384, used));
    uv_buf_t buf = uv_buf_init(result.data() + used, static_cast<unsigned int>(result.size() - used));
    uv_fs_read"""),("""    if (r <= 0) break;
    result.append(buf.base, static_cast<size_t>(r));
  }

  uv_fs_close""","""    if (r <= 0) break;
    used += static_cast<size_t>(r);
  }
  result.resize(used);

  uv_fs_close"""))
