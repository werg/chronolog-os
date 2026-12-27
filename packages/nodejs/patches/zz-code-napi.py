# --- compiled forms, between Node and QuickJS (zz-code.py): the text of a script is known by a hash of the string as it is, and made UTF-8 only
# to compile it or when somebody asks for a function's text
N='napi/quickjs/src/internal/'
sub(N+'napi_bytecode.h',('#include <cstring>\n#include <string>\n','#include <cstring>\n#include <memory>\n#include <string>\n'),
('        std::vector<uint8_t> bytes;\n        std::string source_utf8;\n','''        std::shared_ptr<const std::vector<uint8_t>> bytes;
        JSValue source = JS_UNDEFINED; // one flat string
        uint64_t source_hash = 0;
'''),
('''    // Backing store for an unofficial_napi bytecode handle''','''    inline uint64_t napi_bytecode_source_hash(JSValueConst flat)
    {
        size_t size = 0;
        bool wide = false;
        const void *data = JS_FlatStringData(flat, &size, &wide);
        if (wide)
        {
            // The same text may be kept in one byte a character or in two
            const uint16_t *p = static_cast<const uint16_t *>(data);
            const size_t n = size / 2;
            size_t i = 0;
            while (i < n && p[i] < 256) ++i;
            if (i == n) return XXH3_64bits_withSeed(std::vector<uint8_t>(p, p + n).data(), n, 0);
        }
        return XXH3_64bits_withSeed(data, size, wide ? 1 : 0);
    }

    // As JS_ToCString() writes it, without a context
    inline std::string napi_flat_string_utf8(JSValueConst flat)
    {
        size_t size = 0;
        bool wide = false;
        const void *data = JS_FlatStringData(flat, &size, &wide);
        std::string out;
        out.reserve(size + size / 8);
        auto put = [&out](uint32_t c) {
            if (c < 0x80) { out.push_back(static_cast<char>(c)); return; }
            if (c < 0x800) out.push_back(static_cast<char>(0xc0 | c >> 6));
            else {
                if (c < 0x10000) out.push_back(static_cast<char>(0xe0 | c >> 12));
                else {
                    out.push_back(static_cast<char>(0xf0 | c >> 18));
                    out.push_back(static_cast<char>(0x80 | (c >> 12 & 63)));
                }
                out.push_back(static_cast<char>(0x80 | (c >> 6 & 63)));
            }
            out.push_back(static_cast<char>(0x80 | (c & 63)));
        };
        if (!wide)
        {
            const uint8_t *p = static_cast<const uint8_t *>(data);
            for (size_t i = 0; i < size; ++i) put(p[i]);
            return out;
        }
        const uint16_t *p = static_cast<const uint16_t *>(data);
        for (size_t i = 0, n = size / 2; i < n; ++i)
        {
            uint32_t c = p[i];
            if ((c & 0xfc00) == 0xd800 && i + 1 < n && (p[i + 1] & 0xfc00) == 0xdc00)
                c = 0x10000 + ((c & 0x3ff) << 10) + (p[++i] & 0x3ff);
            put(c);
        }
        return out;
    }

    // What a CommonJS module is compiled as. V8 accepts a hashbang there and QuickJS only at the start of a script: its text is blanked.
    // (Changing this changes where a compiled form has its functions' texts: edge_bytecode_cache::kFormatVersion.)
    inline std::string napi_cjs_wrapper_text(const std::string &source, const std::string &source_url, const std::vector<std::string> &params)
    {
        std::string text = "(function (";
        for (size_t i = 0; i < params.size(); ++i)
        {
            if (i != 0) text += ',';
            text += params[i];
        }
        text += "\\n) {\\n";
        const size_t start = text.size();
        text += source;
        if (source.size() >= 2 && source[0] == '#' && source[1] == '!')
            for (size_t i = start; i < text.size() && text[i] != '\\n' && text[i] != '\\r'; ++i) text[i] = ' ';
        if (!source.empty() && !source_url.empty())
        {
            text += "\\n//# sourceURL=";
            text += source_url;
        }
        text += "\\n})";
        return text;
    }

    // Backing store for an unofficial_napi bytecode handle'''),
('''        JSValue artifact = JS_UNDEFINED;
    };
''','''        JSValue artifact = JS_UNDEFINED;

        std::string source_utf8() const { return napi_flat_string_utf8(source); }
        bool set_source(JSContext *from, JSValueConst value)
        {
            source = JS_FlatString(from, value);
            if (JS_IsException(source)) { source = JS_UNDEFINED; return false; }
            source_hash = napi_bytecode_source_hash(source);
            return true;
        }
    };

    // Reads a handle's compiled form. What is read keeps the bytes and the source for as long as it needs them
    inline JSValue napi_bytecode_read(JSContext *ctx, const napi_bytecode_record__ &record)
    {
        struct held
        {
            JSRuntime *rt;
            std::shared_ptr<const std::vector<uint8_t>> bytes;
            JSValue source;
            std::string filename;
            bool cjs;
            std::vector<std::string> params;
        };
        auto *mine = new held{JS_GetRuntime(ctx), record.bytes, JS_DupValue(ctx, record.source), record.filename_utf8,
                              record.shape == unofficial_napi_bytecode_shape_cjs_function, record.params};
        JSCodeOwner owner{};
        owner.opaque = mine;
        owner.text = [](void *opaque, size_t *length) -> char * {
            const held *h = static_cast<held *>(opaque);
            std::string text = napi_flat_string_utf8(h->source);
            if (h->cjs) text = napi_cjs_wrapper_text(text, h->filename, h->params);
            char *out = static_cast<char *>(js_malloc_rt(h->rt, text.size() + 1));
            if (out == nullptr) return nullptr;
            std::memcpy(out, text.c_str(), text.size() + 1);
            *length = text.size();
            return out;
        };
        owner.release = [](void *opaque) {
            held *h = static_cast<held *>(opaque);
            JS_FreeValueRT(h->rt, h->source);
            delete h;
        };
        return JS_ReadCode(ctx, record.bytes->data(), record.bytes->size(), &owner);
    }
'''))
C=N+'napi_contextify.cc'
s=open(C).read()
# compile_cjs_function only compiles
a=s.index('        if (cached_data != nullptr && cached_data_size > 0)\n'); b=s.index('        // NOTE: this wrapper text, the parameter list',a); s=s[:a]+s[b:]
a=s.index('        // NOTE: this wrapper text, the parameter list'); b=s.index('        std::string diagnostic_source = source;\n',a); s=s[:a]+s[b:]
a=s.index('            function_body += "\\n//# sourceURL=";\n'); b=s.index('            diagnostic_source += "\\n//# sourceURL=";\n',a); s=s[:a]+s[b:]
a=s.index('        std::string compile_source = "(function (";\n'); b=s.index('        JSEvalOptions options = {',a); s=s[:a]+'        const std::string compile_source = napi_cjs_wrapper_text(source, source_url, params);\n\n'+s[b:]
a=s.index('    std::string napi_contextify__::prepare_function_body_source('); b=s.index('    JSValue napi_contextify__::compile_cjs_function(',a); s=s[:a]+s[b:]
a=s.index('            const uint8_t *cached_bytes = nullptr;\n'); b=s.index('            if (JS_IsException(fn))',a)
s=s[:a]+'''            std::string diagnostic_source;
            fn = compile_cjs_function(compile_ctx, source_text(), source_url, params, &diagnostic_source, false, nullptr, nullptr);
'''+s[b:]
open(C,'w').write(s)
sub(C,('''                                                    const uint8_t *cached_data,
                                                    size_t cached_data_size,
''',''),
('''        std::string source_text = bytecode_record != nullptr ? bytecode_record->source_utf8
                                                             : napi_util__::to_utf8(env_, source->text);
''','''        auto source_text = [&] { return bytecode_record != nullptr ? bytecode_record->source_utf8() : napi_util__::to_utf8(env_, source->text); };
'''),
('''        std::string src = bytecode_record != nullptr ? bytecode_record->source_utf8
                                                     : napi_util__::to_utf8(env_, source->text);
''','''        // (Not needed for a compiled form of this realm)
        const bool compiled = bytecode_record != nullptr && !JS_IsUndefined(bytecode_record->artifact) &&
                              bytecode_record->ctx == (record != nullptr ? record->ctx : ctx_);
        std::string src = compiled ? std::string() : bytecode_record != nullptr ? bytecode_record->source_utf8() : napi_util__::to_utf8(env_, source->text);
'''),
('        record->source_utf8 = napi_util__::to_utf8(env_, source_text);\n','''        if (!record->set_source(ctx_, napi_quickjs_value_inner(env_, source_text)))
            return napi_pending_exception;
'''),
('            JSValue fn = compile_cjs_function(target, record->source_utf8, record->filename_utf8,\n                                              record->params, nullptr, nullptr, 0, true, &produced, nullptr);',
 '            JSValue fn = compile_cjs_function(target, source_utf8, record->filename_utf8,\n                                              record->params, nullptr, true, &produced, nullptr);'),
('can_parse_as_module(record->source_utf8, record->filename_utf8)','can_parse_as_module(source_utf8, record->filename_utf8)'),
('JS_Eval2(target, record->source_utf8.c_str(), record->source_utf8.size(), &options)','JS_Eval2(target, source_utf8.c_str(), source_utf8.size(), &options)'),
('            record->bytes = std::move(produced);\n','            record->bytes = std::make_shared<const std::vector<uint8_t>>(std::move(produced));\n'),
('                record->bytes.assign(serialized, serialized + serialized_size);\n','                record->bytes = std::make_shared<const std::vector<uint8_t>>(serialized, serialized + serialized_size);\n'),
('            const int write_flags = is_module ? (JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_REFERENCE)\n                                              : JS_WRITE_OBJ_BYTECODE;\n','            const int write_flags = JS_WRITE_OBJ_BYTECODE;\n'),
('        expect.source_hash = napi_bytecode_hash64(record->source_utf8.data(), record->source_utf8.size());\n','        expect.source_hash = record->source_hash;\n'),
('            id.source_hash = napi_bytecode_hash64(record->source_utf8.data(), record->source_utf8.size());\n','            id.source_hash = record->source_hash;\n'),
('        record->bytes.assign(payload, payload + payload_length);\n','        record->bytes = std::make_shared<const std::vector<uint8_t>>(payload, payload + payload_length);\n'),
('''            const int read_flags = is_module ? (JS_READ_OBJ_BYTECODE | JS_READ_OBJ_REFERENCE)
                                             : JS_READ_OBJ_BYTECODE;
            restored = JS_ReadObject(target, record->bytes.data(), record->bytes.size(), read_flags);
''','''            restored = napi_bytecode_read(target, *record);
'''),
('        if (!record->bytes.empty())\n','        if (record->bytes != nullptr && !record->bytes->empty())\n'),
('napi_bytecode_serialize_payload(id, record->bytes.data(), record->bytes.size())','napi_bytecode_serialize_payload(id, record->bytes->data(), record->bytes->size())'),
('            JS_FreeValueRT(JS_GetRuntime(record->ctx), record->artifact);\n','            JS_FreeValueRT(JS_GetRuntime(record->ctx), record->artifact);\n            JS_FreeValueRT(JS_GetRuntime(record->ctx), record->source);\n'))
s=open(C).read()
a=s.index('napi_contextify__::bytecode_compile('); b=s.index('        if (shape == unofficial_napi_bytecode_shape_cjs_function)\n',a); s=s[:b]+'        const std::string source_utf8 = record->source_utf8();\n'+s[b:]
# A handle that is given up before it is handed out frees its source
s=s.replace('auto record = std::make_unique<napi_bytecode_record__>();','''struct dropped { JSContext *ctx; void operator()(napi_bytecode_record__ *r) const { JS_FreeValue(ctx, r->source); JS_FreeValue(ctx, r->artifact); delete r; } };
        std::unique_ptr<napi_bytecode_record__, dropped> record(new napi_bytecode_record__(), dropped{ctx_});''')
open(C,'w').write(s)
sub(N+'napi_contextify.h',('        std::string prepare_function_body_source(const std::string &source) const;\n',''),('''                                     const uint8_t *cached_data = nullptr,
                                     size_t cached_data_size = 0,
''',''))
M=N+'napi_module_wrap.cc'
sub(M,('''  std::string source_string = bytecode_record != nullptr
                                  ? bytecode_record->source_utf8
                                  : napi_util__::to_utf8(env_, source->text);
''','''  uint64_t source_hash = 0;
  if (bytecode_record != nullptr)
    source_hash = bytecode_record->source_hash;
  else
  {
    JSValue flat = JS_FlatString(ctx_, napi_quickjs_value_inner(env_, source->text));
    if (JS_IsException(flat))
      return return_pending_exception("Failed to read module source");
    source_hash = quickjs::detail::napi_bytecode_source_hash(flat);
    JS_FreeValue(ctx_, flat);
  }
'''),('''    module_value = JS_Eval2(ctx, source_string.c_str(),
''','''    const std::string source_string = bytecode_record != nullptr ? bytecode_record->source_utf8() : napi_util__::to_utf8(env_, source->text);
    module_value = JS_Eval2(ctx, source_string.c_str(),
'''),('''  entry->source_hash =
      quickjs::detail::napi_bytecode_hash64(source_string.data(), source_string.size());
''','  entry->source_hash = source_hash;\n'),('''                                         JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_REFERENCE);''','''                                         JS_WRITE_OBJ_BYTECODE);'''))
# Node's compile cache knows a file's source by the same hash
sub('napi/include/unofficial_napi.h',('NAPI_EXTENSION_WASMER_EXTERN napi_status unofficial_napi_bytecode_release(\n','''// A hash of a string's characters as the engine has them, and their size in bytes
NAPI_EXTENSION_WASMER_EXTERN napi_status unofficial_napi_string_hash(
    napi_env env,
    napi_value string,
    uint64_t* hash,
    size_t* size);

NAPI_EXTENSION_WASMER_EXTERN napi_status unofficial_napi_bytecode_release(
'''))
sub('napi/quickjs/src/unofficial_napi.cc',('    napi_status NAPI_CDECL unofficial_napi_bytecode_release(\n','''    napi_status NAPI_CDECL unofficial_napi_string_hash(napi_env env, napi_value string, uint64_t *hash, size_t *size)
    {
        if (!napi_util__::check_env(env) || string == nullptr || hash == nullptr || size == nullptr)
            return napi_invalid_arg;
        JSContext *ctx = napi_util__::context(env);
        JSValue flat = JS_FlatString(ctx, napi_quickjs_value_inner(env, string));
        if (JS_IsException(flat))
            return napi_pending_exception;
        bool wide = false;
        (void)JS_FlatStringData(flat, size, &wide);
        *hash = quickjs::detail::napi_bytecode_source_hash(flat);
        JS_FreeValue(ctx, flat);
        return napi_ok;
    }

    napi_status NAPI_CDECL unofficial_napi_bytecode_release(
'''))
s=open('napi/quickjs/src/unofficial_napi.cc').read()
if 'internal/napi_bytecode.h' not in s:
    a=s.index('#include "internal/'); s=s[:a]+'#include "internal/napi_bytecode.h"\n'+s[a:]; open('napi/quickjs/src/unofficial_napi.cc','w').write(s)
sub('src/edge_compile_cache.h',('  bool Open(std::string_view filename, CodeType type, std::string_view source_utf8);','  bool Open(napi_env env, std::string_view filename, CodeType type, napi_value source);'))
sub('src/edge_compile_cache.cc',('bool Entry::Open(std::string_view filename, CodeType type, std::string_view source_utf8) {','bool Entry::Open(napi_env env, std::string_view filename, CodeType type, napi_value source) {'),
('''  source_size_ = static_cast<uint32_t>(source_utf8.size());
  source_hash_ = XXH3_64bits(source_utf8.data(), source_utf8.size());
''','''  size_t source_size = 0;
  if (unofficial_napi_string_hash(env, source, &source_hash_, &source_size) != napi_ok) return false;
  source_size_ = static_cast<uint32_t>(source_size);
'''),
# A compiled form has a hash of its own, which is checked when it is read
('  } else if (XXH3_64bits(data + kHeaderSize, stored_payload_size) != stored_payload_hash) {','  } else if (IsTranspileType(type) && XXH3_64bits(data + kHeaderSize, stored_payload_size) != stored_payload_hash) {'))
sub('src/edge_module_loader.cc',('''compile_cache.Open(ValueToUtf8(env, filename),
                                      edge_compile_cache::CodeType::kCommonJS,
                                      ValueToUtf8(env, code));''','''compile_cache.Open(env, ValueToUtf8(env, filename),
                                      edge_compile_cache::CodeType::kCommonJS, code);'''),
('''entry->Open(ValueToUtf8(env, argv[1]),
                   static_cast<edge_compile_cache::CodeType>(type),
                   ValueToUtf8(env, argv[0]))''','''entry->Open(env, ValueToUtf8(env, argv[1]),
                   static_cast<edge_compile_cache::CodeType>(type), argv[0])'''))
sub('src/internal_binding/binding_module_wrap.cc',('''compile_cache.Open(
                url_utf8, edge_compile_cache::CodeType::kESM, ValueToUtf8(env, argv[2]));''','''compile_cache.Open(env,
                url_utf8, edge_compile_cache::CodeType::kESM, argv[2]);'''))
