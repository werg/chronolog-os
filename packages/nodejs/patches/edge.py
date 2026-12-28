# Edge.js on this system: a Linux to its programs
# --- Edge.js: our system is Linux to a program, with real signals, process groups and inherited descriptors
sub('src/edge_process.cc',('#if defined(__wasi__)\n#include <wasi/api.h>\n#endif\n',''),('return "wasi";','return "linux";'),('return "/bin/edge";','return "/usr/bin/node";'),
    ('#if defined(__wasi__)\n  // Released WASIX','#if 0\n  // Released WASIX'))
sub('src/edge_process_wrap.cc',('#if defined(__wasi__)','#if 0'),('#if !defined(__wasi__)','#if 1'))
sub('src/edge_spawn_sync.cc',('#if !defined(__wasi__)','#if 1'))
sub('src/edge_cli.cc',('#if defined(__wasi__) || defined(__wasm32__)\n  return false;','#if 0\n  return false;'))
sub('src/edge_errors_binding.cc',('#include "edge_errors_binding.h"\n','#include "edge_errors_binding.h"\n#include <cstdlib>\n'))
# --- libuv: descriptors over sockets, SIGCHLD, sessions
U='deps/libuv-wasix/'
sub(U+'src/unix/core.c',('#if defined(__wasi__)','#if 0'),('#ifndef __wasi__\nssize_t uv__recvmsg','#if 1\nssize_t uv__recvmsg'),('    defined(__linux__)\n  ssize_t rc;','    defined(__linux__) || defined(__wasi__)\n  ssize_t rc;'))
sub(U+'src/unix/stream.c',('#ifndef __wasi__','#if 1'))
sub(U+'src/unix/fs.c',('#elif !defined(__wasi__)\n# include <sys/statfs.h>','#else\n# include <sys/statfs.h>'))
s=open(U+'src/unix/fs.c').read(); s=s.replace('#ifndef __wasi__','#if 1'); open(U+'src/unix/fs.c','w').write(s)
p=U+'src/unix/process.c'
s=open(p).read()
s=s.replace('''  if (options->flags & UV_PROCESS_DETACHED) {
    err = ENOSYS;
    goto error;
  }
''','''  if (options->flags & UV_PROCESS_DETACHED) {
    err = posix_spawnattr_setflags(attrs, POSIX_SPAWN_SETSID);
    if (err != 0)
      goto error;
  }
''')
# Plain pipes for one direction stay: cheaper here than sockets
open(p,'w').write(s)
# The library compiled ahead: read beside its sources; written only where EDGE_BUILTIN_CACHE names a file (how the package's own is made)
sub('src/edge_builtin_bytecode.cc',('  return EdgeGetProcessExecPath() + ".builtins" + edge_bytecode_cache::SidecarSuffix();','''  const char* named = std::getenv("EDGE_BUILTIN_CACHE");
  return named != nullptr ? named : "/pkg/node/lib/node-lib.qjsb";'''),
    ('  if (store.dirty.empty()) return;','  if (store.dirty.empty() || std::getenv("EDGE_BUILTIN_CACHE") == nullptr) return;'),
    ('#include "edge_builtin_bytecode.h"\n','#include "edge_builtin_bytecode.h"\n#include <cstdlib>\n'))
# Where our package holds the library and ICU's data
sub('src/edge_icu_data.cc',('"/usr/share/edge-icu"','"/pkg/node/lib/icu"'))
sub('src/builtin_catalog.cc',('kFileModeDefaultLibRoot[] = "/node-lib"','kFileModeDefaultLibRoot[] = "/pkg/node/lib/node-lib"'),('fs::path("/node-lib")','fs::path("/pkg/node/lib/node-lib")'))
# fs.watchFile without a clock: lib/stat-watcher.js
os.makedirs('lib/internal/chronolog',exist_ok=True); shutil.copy2(os.path.join(HERE,'lib/stat-watcher.js'),'lib/internal/chronolog/stat-watcher.js')
sub('lib/internal/fs/watchers.js',('  StatWatcher: _StatWatcher,\n',''),('new _StatWatcher(this[kUseBigint])',"new (require('internal/chronolog/stat-watcher').StatWatcher)(this[kUseBigint])"))
# Other hosts: lib/outside.js
shutil.copy2(os.path.join(HERE,'lib/outside.js'),'lib/internal/chronolog/outside.js')
sub('lib/net.js',('function lookupAndConnect(self, options) {\n','''function lookupAndConnect(self, options) {
  const outside = require('internal/chronolog/outside');
  if (outside.isOutside(options.host)) {
    self[outside.kOutside] = true;
    return outside.connect(self, options, (there) => lookupAndConnect(self, there));
  }
'''))
W='lib/internal/tls/wrap.js' if os.path.exists('lib/internal/tls/wrap.js') and 'exports.connect = function connect' in open('lib/internal/tls/wrap.js').read() else 'lib/_tls_wrap.js'
sub(W,('  const allowUnauthorized = getAllowUnauthorized();\n\n  options = {','''  const reached = require('internal/chronolog/outside').secure(options, cb);
  if (reached !== undefined) return reached;
  const allowUnauthorized = getAllowUnauthorized();

  options = {'''))
# Intl.Collator() without `new`, and String.prototype.localeCompare by it
sub('src/edge_intl.cc',('''  if (new_target == nullptr) return ThrowType(env, "Constructor Intl.Collator requires 'new'");
''','''  if (new_target == nullptr) {
    napi_value global = nullptr, intl = nullptr, made = nullptr, constructor = nullptr;
    if (napi_get_global(env, &global) != napi_ok || napi_get_named_property(env, global, "Intl", &intl) != napi_ok ||
        napi_get_named_property(env, intl, "Collator", &constructor) != napi_ok ||
        napi_new_instance(env, constructor, argc < 2 ? argc : 2, argv, &made) != napi_ok) return nullptr;
    return made;
  }
'''),('''  return InstallConstructor(env, intl, "Collator", CollatorConstructor, methods, 2,
                            "Intl.Collator", error_out);''','''  if (!InstallConstructor(env, intl, "Collator", CollatorConstructor, methods, 2,
                          "Intl.Collator", error_out)) return false;
  static const char kCompare[] = R"JS((function (Intl) {
    const { Collator } = Intl, plain = /^[\\x20-\\x7e]*$/;
    let usual;
    Object.defineProperty(String.prototype, 'localeCompare', { configurable: true, writable: true, enumerable: false, value: { localeCompare(that, locales = undefined, options = undefined) {
      if (this === undefined || this === null) throw new TypeError('String.prototype.localeCompare called on null or undefined');
      const a = String(this), b = String(that);
      if (a === b) return 0;
      return (locales === undefined && options === undefined ? usual ??= new Collator() : new Collator(locales, options)).compare(a, b);
    } }.localeCompare });
  }))JS";
  napi_value source = nullptr, install = nullptr, none = nullptr;
  napi_get_undefined(env, &none);
  return napi_create_string_utf8(env, kCompare, NAPI_AUTO_LENGTH, &source) == napi_ok && napi_run_script(env, source, &install) == napi_ok &&
         napi_call_function(env, none, install, 1, &intl, nullptr) == napi_ok;'''))
# import() in code made by eval or Function goes from the file of the code that made it
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,('''    filename = source_url ? source_url : "<input>";
    ret = JS_EvalInternal(ctx, this_obj, str, len, filename, 1, flags, scope_idx);
''','''    char made_in[1024];
    filename = source_url ? source_url : "<input>";
    if (!source_url) {
        for (JSStackFrame *sf = ctx->rt->current_stack_frame; sf; sf = sf->prev_frame) {
            if (JS_VALUE_GET_TAG(sf->cur_func) != JS_TAG_OBJECT || !js_class_has_bytecode(JS_VALUE_GET_OBJ(sf->cur_func)->class_id))
                continue;
            const char *from = JS_AtomToCString(ctx, JS_VALUE_GET_OBJ(sf->cur_func)->u.func.function_bytecode->filename);
            if (!from)
                break;
            snprintf(made_in, sizeof made_in, "%s%s", strncmp(from, JS_EVAL_AT, sizeof JS_EVAL_AT - 1) ? JS_EVAL_AT : "", from);
            JS_FreeCString(ctx, from);
            filename = made_in;
            break;
        }
    }
    ret = JS_EvalInternal(ctx, this_obj, str, len, filename, 1, flags, scope_idx);
'''),('''    b = p->u.func.function_bytecode;
    return JS_DupAtom(ctx, b->filename);
}
''','''    b = p->u.func.function_bytecode;
    const char *name = JS_AtomToCString(ctx, b->filename);
    if (name && !strncmp(name, JS_EVAL_AT, sizeof JS_EVAL_AT - 1)) {
        JSAtom made_in = JS_NewAtom(ctx, name + sizeof JS_EVAL_AT - 1);
        JS_FreeCString(ctx, name);
        return made_in;
    }
    JS_FreeCString(ctx, name);
    return JS_DupAtom(ctx, b->filename);
}
'''),('/* return JS_ATOM_NULL if the name cannot be found. Only works with\n','/* What the name of code made by eval or Function starts with; the file that made it follows. */\n/* return JS_ATOM_NULL if the name cannot be found. Only works with\n'),
('static JSValue js_dynamic_import(JSContext *ctx, JSValueConst specifier,\n                                 JSValueConst options);\n','static JSValue js_dynamic_import(JSContext *ctx, JSValueConst specifier,\n                                 JSValueConst options);\n#define JS_EVAL_AT "eval at "\n'))
# One entry of the compiled library is read when it is asked for, never the whole file
B='src/edge_builtin_bytecode.cc'
sub(B,('#include <cstring>\n','#include <cstring>\n#include <fcntl.h>\n#include <unistd.h>\n'),
('  size_t payload_size = 0;\n};\n\nstruct DirtyEntry','  size_t payload_size = 0;\n  std::vector<uint8_t> bytes;  // read when first asked for\n};\n\nstruct DirtyEntry'),
('  bool load_attempted = false;\n','  bool load_attempted = false;\n  int fd = -1;  // the package\'s own store, whose index (`<path>.index`) alone is read at the start\n'),
('''  const std::string path = BuiltinCacheFilePath();
  // Missing file''','''  const std::string path = BuiltinCacheFilePath();
  if (std::getenv("EDGE_BUILTIN_CACHE") == nullptr) {
    // u32 tag length, tag; then per entry: kind u8, u8, id length u16, payload length u32, source hash u64, offset u64, id
    std::vector<uint8_t> index;
    if (!edge_bytecode_cache::io::ReadFileFully(path + ".index", &index) || index.size() < 4) return;
    const std::string tag(edge_bytecode_cache::EngineCacheTag());
    const uint8_t* at = index.data();
    size_t offset = 4 + ReadU32(at, 0);
    if (offset != 4 + tag.size() || index.size() < offset || std::memcmp(at + 4, tag.data(), tag.size()) != 0) return;
    while (offset + 24 <= index.size()) {
      const uint16_t id_len = ReadU16(at, offset + 2);
      if (index.size() - offset - 24 < id_len || at[offset] > kMaxKind) { store.loaded.clear(); return; }
      LoadedEntry& entry = store.loaded[EntryKey(static_cast<Kind>(at[offset]), std::string_view(reinterpret_cast<const char*>(at + offset + 24), id_len))];
      entry.payload_size = ReadU32(at, offset + 4);
      entry.source_hash = ReadU64(at, offset + 8);
      entry.payload_offset = static_cast<size_t>(ReadU64(at, offset + 16));
      offset += 24 + id_len;
    }
    store.fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (store.fd < 0) store.loaded.clear();
    return;
  }
  // Missing file'''),
('''  out->data = store.file_bytes.data() + it->second.payload_offset;
''','''  if (store.fd >= 0) {
    std::vector<uint8_t>& bytes = it->second.bytes;
    if (bytes.empty()) {
      bytes.resize(it->second.payload_size);
      size_t have = 0;
      while (have < bytes.size()) {
        const ssize_t got = pread(store.fd, bytes.data() + have, bytes.size() - have, static_cast<off_t>(it->second.payload_offset + have));
        if (got <= 0) { bytes.clear(); return false; }
        have += static_cast<size_t>(got);
      }
    }
    out->data = bytes.data();
  } else {
    out->data = store.file_bytes.data() + it->second.payload_offset;
  }
'''),('LoadedEntry{source_hash, payload_offset, payload_size}','LoadedEntry{source_hash, payload_offset, payload_size, {}}'))
