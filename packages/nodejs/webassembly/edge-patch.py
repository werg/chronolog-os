# edge-patch.py: the global `WebAssembly` of Edge.js, with this library in place of Wasmer's. ../patch.py runs it as it does patches/*.py, with `sub` and HERE
# (packages/nodejs), in the root of Edge.js. Configure with -DEDGE_QUICKJS_WEBASSEMBLY=ON. The program needs what native addons need of it: dlopen, its
# table exported and free to grow, __stack_pointer, aligned_alloc and __cpp_exception exported (names.ts).
for name in ('parse.cc', 'translate.cc', 'translate.h', 'runtime.cc', 'cwasm.h', 'wasm.h', 'js/webassembly.cc', 'js/webassembly.js', 'js/engine.h', 'edge/engine.cc'):
    to = os.path.join('src/webassembly', name if '/' in name else 'library/' + name)
    os.makedirs(os.path.dirname(to), exist_ok=True)
    text = open(os.path.join(HERE, 'webassembly', name)).read()
    if name == 'js/engine.h': text = text.replace('#include "../cwasm.h"', '#include "../library/cwasm.h"')
    if not os.path.exists(to) or open(to).read() != text: open(to, 'w').write(text)
sub('cmake/EdgeWasmer.cmake', ('''  set(_edge_wasmer_version "${EDGE_QUICKJS_WASMER_VERSION}")
''', '''  set(EDGE_QUICKJS_WEBASSEMBLY_ENABLED ON PARENT_SCOPE)
  return()
  set(_edge_wasmer_version "${EDGE_QUICKJS_WASMER_VERSION}")
'''))
# Wasmer's functions were imports of the program. Now nothing is, and a name that is missing must stop the link
sub('cmake/EdgeNapiProvider.cmake', ('''  elseif(EDGE_IS_WASIX_TARGET AND
         EDGE_NAPI_PROVIDER STREQUAL "quickjs" AND
         EDGE_QUICKJS_WEBASSEMBLY)
    set(EDGE_ALLOW_UNDEFINED_IMPORTS ON CACHE BOOL "" FORCE)
''', ''))
sub('CMakeLists.txt', ('''    src/webassembly/edge_wasm.cc
  )
  target_link_libraries(edge_runtime PRIVATE edge_quickjs_wasmer_c_api)
''', '''    src/webassembly/edge/engine.cc
    src/webassembly/js/webassembly.cc
    src/webassembly/library/parse.cc
    src/webassembly/library/translate.cc
    src/webassembly/library/runtime.cc
  )
  set_source_files_properties(src/webassembly/js/webassembly.cc PROPERTIES OBJECT_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/webassembly/js/webassembly.js")
'''), ('''if(EDGE_QUICKJS_WEBASSEMBLY_ENABLED)
  target_sources(edge_runtime PRIVATE
''', '''if(EDGE_QUICKJS_WEBASSEMBLY_ENABLED)
  target_compile_definitions(edge_bindings PRIVATE EDGE_QUICKJS_WEBASSEMBLY=1) # binding_messaging.cc
  target_sources(edge_runtime PRIVATE
'''), ('''    EDGE_QUICKJS_WEBASSEMBLY=1
    $<$<BOOL:${EDGE_IS_WASIX_TARGET}>:EDGE_QUICKJS_WEBASSEMBLY_IMPORTS=1>
''', '''    EDGE_QUICKJS_WEBASSEMBLY=1
'''))
# The buffer of a shared memory: a SharedArrayBuffer over bytes that are there already, as the memory grows in place
sub('napi/quickjs/src/js_native_api_quickjs.cc', ('''  napi_status NAPI_CDECL napi_create_dataview(''', '''  void *unofficial_napi_shared_data_new(size_t size) { return napi_shared_array_buffer__::alloc_zero(size); }
  void unofficial_napi_shared_data_keep(void *data) { napi_shared_array_buffer__::dup_data(data); }
  size_t unofficial_napi_shared_data_room(void *data) { return napi_shared_array_buffer__::room(data); }

  void unofficial_napi_shared_data_release(void *data) { napi_shared_array_buffer__::free_data(data); }

  napi_status unofficial_napi_create_sharedarraybuffer_over(napi_env env, void *data, size_t byte_length, napi_value *result)
  {
    if (!napi_util__::check_env(env) || data == nullptr || result == nullptr)
      return napi_util__::invalid_arg(env);
    napi_shared_array_buffer__::dup_data(data);
    JSValue sab = JS_NewArrayBuffer(env->context(), static_cast<uint8_t *>(data), byte_length, 0, nullptr, nullptr, true);
    if (JS_IsException(sab))
    {
      napi_shared_array_buffer__::free_data(data);
      return napi_util__::return_pending_if_caught(env, "Failed to create SharedArrayBuffer");
    }
    *result = env->wrap_value_in_current_scope(sab, true);
    return (*result == nullptr) ? napi_generic_failure : napi_quickjs_clear_last_error(env);
  }

  napi_status NAPI_CDECL napi_create_dataview('''))
# How much such bytes are is written before them, where no script can write: only they become a memory again when they come in a message
sub('napi/quickjs/src/internal/napi_shared_array_buffer.h', ('        std::atomic<int> ref_count;\n', '''        std::atomic<int> ref_count;
        unsigned made = 0; // the size of bytes that alloc_zero gave
'''), ('        static void dup_data(void *ptr);\n', '''        static void dup_data(void *ptr);
        static void *alloc_zero(size_t size);
        static size_t room(void *ptr);
'''))
sub('napi/quickjs/src/internal/napi_shared_array_buffer.cc', ('new (std::nothrow) uint8_t[header_size() + size]();', 'static_cast<uint8_t *>(std::calloc(1, header_size() + size)); // which writes no zeros into fresh memory'),
    ('delete[] reinterpret_cast<uint8_t *>(header);', 'std::free(header);'), ('#include <cstdint>\n', '#include <cstdint>\n#include <cstdlib>\n'), ('    void napi_shared_array_buffer__::free(void *', '''    void *napi_shared_array_buffer__::alloc_zero(size_t size)
    {
        void *data = alloc(nullptr, size); // zeros
        if (data == nullptr)
            return nullptr;
        from_data(data)->made = static_cast<unsigned>(size);
        return data;
    }

    size_t napi_shared_array_buffer__::room(void *ptr) { return ptr == nullptr ? 0 : from_data(ptr)->made; }

    void napi_shared_array_buffer__::free(void *'''))
# Modules and shared memories in messages between threads
sub('src/internal_binding/binding_messaging.cc', ('''  if (IsCloneableTransferableValue(env, value)) {
    return PrepareJSTransferable(value);
  }
''', '''#ifdef EDGE_QUICKJS_WEBASSEMBLY
  if (napi_value data = EdgeWebAssemblyToMessage(env, value); data != nullptr) {
    napi_value marker = nullptr, yes = nullptr, info = nullptr;
    if (napi_create_object(env, &marker) != napi_ok || napi_get_boolean(env, true, &yes) != napi_ok ||
        napi_create_string_utf8(env, "WebAssembly", NAPI_AUTO_LENGTH, &info) != napi_ok ||
        napi_set_named_property(env, marker, "__ubiJSTransferableCloneMarker", yes) != napi_ok ||
        napi_set_named_property(env, marker, "data", data) != napi_ok ||
        napi_set_named_property(env, marker, "deserializeInfo", info) != napi_ok) return nullptr;
    return Remember(value, marker);
  }
#endif
  if (IsCloneableTransferableValue(env, value)) {
    return PrepareJSTransferable(value);
  }
'''), ('''  if (data == nullptr || deserialize_info == nullptr) return nullptr;

  napi_value deserializer_factory''', '''  if (data == nullptr || deserialize_info == nullptr) return nullptr;

#ifdef EDGE_QUICKJS_WEBASSEMBLY
  char kind[13] = "";
  size_t kind_length = 0;
  if (napi_get_value_string_utf8(env, deserialize_info, kind, sizeof kind, &kind_length) == napi_ok &&
      std::string(kind) == "WebAssembly") {
    napi_value made = EdgeWebAssemblyFromMessage(env, data);
    return made == nullptr ? nullptr : Remember(marker, made);
  }
#endif
  napi_value deserializer_factory'''), ('''#include "edge_worker_env.h"
''', '''#include "edge_worker_env.h"
#ifdef EDGE_QUICKJS_WEBASSEMBLY
#include "webassembly/edge_wasm.h"
#endif
'''))
sub('src/webassembly/edge_wasm.h', ('#endif // EDGE_WEBASSEMBLY', '''napi_value EdgeWebAssemblyToMessage(napi_env env, napi_value value);
napi_value EdgeWebAssemblyFromMessage(napi_env env, napi_value data);
void *EdgeWebAssemblyMemory(napi_env env, napi_value value);
void EdgeWebAssemblyMemoryBytes(void *memory, char **data, size_t *size);

#endif // EDGE_WEBASSEMBLY'''))

# A context of node:vm has WebAssembly too: the one of the program, whose memories and tables these are
sub('napi/quickjs/src/internal/napi_contextify.cc', ('''        // Not the language's, so not in a new context
''', '''        JSValue own_global = JS_GetGlobalObject(ctx_);
        JSValue wasm = JS_GetPropertyStr(ctx_, own_global, "WebAssembly");
        JS_FreeValue(ctx_, own_global);
        if (JS_IsObject(wasm))
            JS_DefinePropertyValueStr(child_ctx, child_global, "WebAssembly", wasm, JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
        else
            JS_FreeValue(ctx_, JS_IsException(wasm) ? JS_GetException(ctx_) : wasm);
        // Not the language's, so not in a new context
'''))
