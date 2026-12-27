# Native addons. Node-API's headers call the entry point napi_register_wasm_v1 for this target, and addons of the older kind register
# themselves from a constructor: only while dlopen runs, so what they said is kept for the next one who loads the same file.
sub('src/edge_process.cc',('''napi_addon_register_func GetNapiInitializerCallback(uv_lib_t* lib) {
  if (lib == nullptr) return nullptr;
  void* symbol = nullptr;
  if (uv_dlsym(lib, "napi_register_module_v1", &symbol) != 0 || symbol == nullptr) {
    return nullptr;
  }
  return reinterpret_cast<napi_addon_register_func>(symbol);
}
''','''thread_local napi_module* g_registering_module = nullptr;
std::map<void*, napi_module*> g_registered_modules;  // by dlopen's handle, under g_process_dlopen_mutex

napi_addon_register_func GetNapiInitializerCallback(uv_lib_t* lib) {
  if (lib == nullptr) return nullptr;
  for (const char* name : {"napi_register_module_v1", "napi_register_wasm_v1"}) {
    void* symbol = nullptr;
    if (uv_dlsym(lib, name, &symbol) == 0 && symbol != nullptr) return reinterpret_cast<napi_addon_register_func>(symbol);
  }
  std::lock_guard<std::mutex> lock(g_process_dlopen_mutex);
  napi_module* registered = std::exchange(g_registering_module, nullptr);
  if (registered != nullptr) g_registered_modules[lib->handle] = registered;
  const auto known = g_registered_modules.find(lib->handle);
  return known == g_registered_modules.end() ? nullptr : known->second->nm_register_func;
}
'''),('''napi_value ProcessMethodsDlopenCallback(napi_env env, napi_callback_info info) {''','''extern "C" __attribute__((visibility("default"))) void napi_module_register(napi_module* module) { g_registering_module = module; }

napi_value ProcessMethodsDlopenCallback(napi_env env, napi_callback_info info) {'''),
('''    newly_loaded = std::make_unique<uv_lib_t>();
''','''    newly_loaded = std::make_unique<uv_lib_t>();
    g_registering_module = nullptr;
'''))

# A throw that worked is napi_ok: the C++ wrapper takes any other answer for an error of its own, and throws again
P='napi/quickjs/src/js_native_api_quickjs.cc'; t=open(P).read(); n=0
for a in ('napi_util__::set_last_exception(env, error);\n    return napi_pending_exception;', 'napi_util__::set_last_exception(env, JS_DupValue(env->context(), napi_quickjs_value_inner(env, error)));\n    return napi_pending_exception;'):
    n+=t.count(a); t=t.replace(a,a.replace('return napi_pending_exception;','return napi_quickjs_clear_last_error(env);'))
assert n==4,n
open(P,'w').write(t)

# A value of a scope that has just closed can still be returned: addons do it (node-pty, `HandleScope scope(env); … return object;`), and V8 lets
# them. The last closed scope lives on until the next one opens or closes, or the callback has given its result.
sub('napi/quickjs/src/internal/napi_agent.h',('  void destroy_scope(napi_handle_scope scope);\n','  void destroy_scope(napi_handle_scope scope);\n  void retire_scope(napi_handle_scope scope);\n  void drop_retired_scope();\n'),
  ('  napi_handle_scope current_scope_ = nullptr;\n','  napi_handle_scope current_scope_ = nullptr;\n  napi_handle_scope retired_scope_ = nullptr;\n'))
sub('napi/quickjs/src/internal/napi_agent.cc',('void napi_agent__::destroy_scope(napi_handle_scope scope)\n','''void napi_agent__::retire_scope(napi_handle_scope scope)
{
  drop_retired_scope();
  retired_scope_ = scope;
}

void napi_agent__::drop_retired_scope()
{
  // Freeing its values can run finalizers, which open scopes of their own
  if (napi_handle_scope scope = std::exchange(retired_scope_, nullptr))
    destroy_scope(scope);
}

void napi_agent__::destroy_scope(napi_handle_scope scope)
'''),
  ('  auto *handle = scopes_.allocate(env, parent);\n','  drop_retired_scope();\n  auto *handle = scopes_.allocate(env, parent);\n'),
  ('void napi_agent__::close_scopes()\n{\n','void napi_agent__::close_scopes()\n{\n  retired_scope_ = nullptr;\n'),
  ('void napi_agent__::close_root_scope()\n{\n','void napi_agent__::close_root_scope()\n{\n  drop_retired_scope();\n'))
t=open('napi/quickjs/src/internal/napi_agent.cc').read()
if '#include <utility>' not in t: open('napi/quickjs/src/internal/napi_agent.cc','w').write('#include <utility>\n'+t)
sub('napi/quickjs/src/internal/napi_env.h',('  void destroy_scope(napi_handle_scope scope);\n','  void destroy_scope(napi_handle_scope scope);\n  void retire_scope(napi_handle_scope scope) { agent_->retire_scope(scope); }\n  void drop_retired_scope() { agent_->drop_retired_scope(); }\n'))
sub('napi/quickjs/src/js_native_api_quickjs.cc',('    env->destroy_scope(scope);\n    return napi_ok;','    env->retire_scope(scope);\n    return napi_ok;'),('    env->destroy_scope(handle);\n    return napi_ok;','    env->retire_scope(handle);\n    return napi_ok;'))
t=open('napi/quickjs/src/internal/napi_function.cc').read()
a='''  else if (result != nullptr)
  {
    returned = JS_DupValue(ctx, napi_quickjs_value_inner(env, result));
    env->delete_value_from_current_scope(result);
  }

  return returned;
'''
assert t.count(a)==1 and t.count('    env->delete_value_from_current_scope(result);\n')==2
t=t.replace(a,a.replace('  return returned;','  env->drop_retired_scope();\n  return returned;')); open('napi/quickjs/src/internal/napi_function.cc','w').write(t)

# Thread-safe functions: Edge's took every call and made none (src/threadsafe.inc)
P='src/node_api.cc'; t=open(P).read()
def cut(t,a,b):
    i=t.index(a); j=t.index(b,i); return t[:i]+t[j:]
t=cut(t,'struct napi_threadsafe_function__ {','struct napi_callback_scope__ {')
t=cut(t,'napi_status NAPI_CDECL napi_create_threadsafe_function(','napi_status NAPI_CDECL napi_add_async_cleanup_hook(')
shutil.copy2(os.path.join(HERE,'src/threadsafe.inc'),'src/edge_threadsafe.inc')
a='extern "C" {\n\nnapi_status NAPI_CDECL node_api_post_finalizer('; assert t.count(a)==1
t=t.replace(a,'#include "edge_threadsafe.inc"\n\n'+a).replace('#include <atomic>\n','#include <atomic>\n#include <condition_variable>\n#include <deque>\n#include <sched.h>\n',1)
open(P,'w').write(t)

# Every call leaves what it answered as the last error, with Node's words for it, and a call that worked leaves none. The C++ wrapper reads that.
import re
WORDS=['Invalid argument','An object was expected','A string was expected','A string or symbol was expected','A function was expected','A number was expected','A boolean was expected','An array was expected',
  'Unknown failure','An exception is pending','The async work item was cancelled','napi_escape_handle already called on scope','Invalid handle scope usage','Invalid callback scope usage',
  'Thread-safe function queue is full','Thread-safe function handle is closing','A bigint was expected','A date was expected','An arraybuffer was expected','A detachable arraybuffer was expected',
  'Main thread deadlock','External buffers are not allowed','Cannot run JavaScript']
P='napi/quickjs/src/internal/napi_env.h'; t=open(P).read(); a='napi_status napi_quickjs_clear_last_error(napi_env env);\n'; assert t.count(a)==1
open(P,'w').write(t.replace(a,a+'''
inline napi_status napi_quickjs_answer(node_api_basic_env basic_env, napi_status status)
{
  static const char *const words[] = {nullptr, '''+', '.join('"%s"'%w for w in WORDS)+'''};
  auto env = const_cast<napi_env>(basic_env);
  if (env == nullptr)
    return status;
  if (status == napi_ok)
    return env->clear_last_error();
  return env->set_last_answer(status, static_cast<size_t>(status) < sizeof(words) / sizeof(words[0]) ? words[status] : "Unknown failure");
}
'''))
P='napi/quickjs/src/js_native_api_quickjs.cc'; t=open(P).read()
sub_pairs=[('      return napi_quickjs_set_last_error(env, napi_function_expected, "A function was expected for the constructor");',
  '      if (!env->has_last_exception())\n        napi_throw_type_error(env, "ERR_NAPI_CONS_FUNCTION", "Constructor must be a function");\n      return napi_function_expected;')]
for a,b in sub_pairs: assert t.count(a)==1,a; t=t.replace(a,b)
# Who only takes the wrap away need not say where to: every ObjectWrap's end does that
a=t.index('  napi_status napi_remove_wrap('); b=t.index('\n  }\n',a); w=t[a:b]
w2=w.replace('!napi_util__::check_value(env, js_object) || result == nullptr','!napi_util__::check_value(env, js_object)').replace('    *result = wrap->external_data();','    if (result != nullptr)\n      *result = wrap->external_data();'); assert w2.count('result != nullptr')==1 and w2.count('result == nullptr')==0
t=t[:a]+w2+t[b:]
# Without characters there is a length: none
t,n=re.subn(r'if \(length != 0 && length != NAPI_AUTO_LENGTH\)','if (length != 0)',t); assert n>=1,n
out=[]; at=0; done=0
for m in re.finditer(r'^  napi_status (?:NAPI_CDECL )?(\w+)\(\s*((?:napi_env|node_api_basic_env) env\b[^{;]*)\)\n  \{\n(.*?)^  \}\n',t,re.M|re.S):
    if m[1]=='napi_get_last_error_info': continue
    body=re.sub(r'\breturn ([^;{}]+);',r'return napi_quickjs_answer(env, \1);',m[3])
    out.append(t[at:m.start(3)]); out.append(body); at=m.end(3); done+=1
out.append(t[at:]); assert done>90,done
open(P,'w').write(''.join(out))
for a in ('napi_create_int32','napi_create_uint32','napi_create_int64','napi_create_double'): assert a in t
# Who has read the words keeps them over the next call: they are no copy that it empties
sub('napi/lib/src/napi_error_state.h',('  napi_status clear();\n','  napi_status clear();\n  napi_status set_fixed(napi_status status, const char* message) {\n    info_.error_message = message;\n    info_.engine_reserved = nullptr;\n    info_.engine_error_code = 0;\n    info_.error_code = status;\n    return status;\n  }\n'))
sub('napi/quickjs/src/internal/napi_env.h',('  napi_status set_last_error(napi_status status, const char *message);\n','  napi_status set_last_error(napi_status status, const char *message);\n  napi_status set_last_answer(napi_status status, const char *message) { return error_state_.set_fixed(status, message); }\n'))
# A module that says it has no entry
sub('src/edge_process.cc',('return known == g_registered_modules.end() ? nullptr : known->second->nm_register_func;','if (known == g_registered_modules.end()) return nullptr;\n  g_module_without_entry = known->second->nm_register_func == nullptr;\n  return known->second->nm_register_func;'),
  ('thread_local napi_module* g_registering_module = nullptr;','thread_local bool g_module_without_entry = false;\nthread_local napi_module* g_registering_module = nullptr;'),
  ('const std::string message = "Module did not self-register: \'" + filename + "\'.";','const std::string message = std::exchange(g_module_without_entry, false) ? "Module has no declared entry point." : "Module did not self-register: \'" + filename + "\'.";'))

# An addon has an environment of its own, as in Node: its own instance data, last error and version. Two addons of one program wrote over each other's.
# Scopes, the pending exception and the engine are the agent's, so they are the program's own still.
E='napi/quickjs/src/internal/napi_env'
sub(E+'.h',('  bool is_principal() const;\n','  bool is_principal() const;\n  // The environment of an addon in this one. It lives as long as this does; its hooks and finalizers run when it is told to tear down.\n  napi_env create_module_env(int32_t module_api_version);\n'),
  ('  napi_agent__ *agent_;\n','  napi_agent__ *agent_;\n  napi_env host_ = nullptr;\n  std::vector<std::unique_ptr<napi_env__>> module_envs_;\n'))
sub(E+'.cc',('void napi_env__::request_termination()\n{\n','''napi_env napi_env__::create_module_env(int32_t module_api_version)
{
  if (host_ != nullptr)
    return host_->create_module_env(module_api_version);
  if (closing_ || context_ == nullptr)
    return nullptr;
  std::unique_ptr<napi_env__> made{new (std::nothrow) napi_env__{agent_, context_, module_api_version}};
  if (made == nullptr)
    return nullptr;
  made->host_ = this;
  // Scripts have run by now: what was read before them, not what they left
  auto take = [this](JSValue &to, JSValueConst from) { JS_FreeValue(context_, to); to = JS_DupValue(context_, from); };
  take(made->data_view_constructor_, data_view_constructor_);
  for (auto [to, from] : {std::pair{&made->typed_array_getters_, &typed_array_getters_}, std::pair{&made->data_view_getters_, &data_view_getters_}})
  {
    take(to->buffer, from->buffer);
    take(to->byte_offset, from->byte_offset);
    take(to->byte_length, from->byte_length);
  }
  module_envs_.push_back(std::move(made));
  return module_envs_.back().get();
}

void napi_env__::request_termination()
{
  if (host_ != nullptr)
    return host_->request_termination();
'''),('void napi_env__::cancel_termination()\n{\n','void napi_env__::cancel_termination()\n{\n  if (host_ != nullptr)\n    return host_->cancel_termination();\n'),
  ('bool napi_env__::termination_requested() const\n{\n','bool napi_env__::termination_requested() const\n{\n  if (host_ != nullptr)\n    return host_->termination_requested();\n'),
  ('  closing_ = true;\n  NAPI_QUICKJS_LIFETIME_DUMP(this, "napi_env__ teardown begin");\n','  closing_ = true;\n  for (auto made = module_envs_.rbegin(); made != module_envs_.rend(); ++made)\n    (*made)->prepare_teardown();\n  NAPI_QUICKJS_LIFETIME_DUMP(this, "napi_env__ teardown begin");\n'))
sub('napi/quickjs/src/internal/napi_function.cc',('  auto result = cb(env, reinterpret_cast<napi_callback_info>(&info));\n','  env->clear_last_error();\n  auto result = cb(env, reinterpret_cast<napi_callback_info>(&info));\n'))
P='napi/quickjs/src/unofficial_napi.cc'; t=open(P).read(); a='    napi_status NAPI_CDECL unofficial_napi_attach_env('; assert t.count(a)==1
open(P,'w').write(t.replace(a,'''    napi_env unofficial_napi_create_module_env(napi_env env, int32_t module_api_version)
    {
        return napi_util__::check_env(env) ? env->create_module_env(module_api_version) : nullptr;
    }

    void unofficial_napi_teardown_module_env(void *env)
    {
        static_cast<napi_env>(env)->prepare_teardown();
    }

    int32_t unofficial_napi_module_api_version(napi_env env)
    {
        return env->module_api_version();
    }

'''+a))
# References to what is no object came with version 10
P='napi/quickjs/src/js_native_api_quickjs.cc'; t=open(P).read()
a='    *result = env->wrap_ref_in_root_scope(napi_quickjs_value_inner(env, value), initial_ref_count);\n'; assert t.count(a)==1
t=t.replace(a,'''    JSValue referred = napi_quickjs_value_inner(env, value);
    if (!env->is_principal() && env->module_api_version() < 10 && !JS_IsObject(referred) && !JS_IsSymbol(referred))
      return napi_quickjs_answer(env, napi_invalid_arg);
'''+a); open(P,'w').write(t)
sub('src/edge_environment.h',('edge::Environment* EdgeEnvironmentGet(napi_env env);\n','''edge::Environment* EdgeEnvironmentGet(napi_env env);
// Makes the environment of an addon in `env`; its file is `url`.
napi_env EdgeCreateModuleEnv(napi_env env, int32_t module_api_version, std::string url);
// The file of the addon that `env` belongs to, or null.
const char* EdgeModuleEnvUrl(napi_env env);
'''))
sub('src/edge_environment.cc',('std::mutex g_environment_mu;\n','''extern "C" napi_env unofficial_napi_create_module_env(napi_env env, int32_t module_api_version);
extern "C" void unofficial_napi_teardown_module_env(void* env);

namespace {

std::mutex g_environment_mu;
struct ModuleEnv {
  napi_env host;
  std::string url;
};
std::unordered_map<napi_env, ModuleEnv> g_module_envs;
'''),
  ('  auto it = g_environments.find(env);\n  return it == g_environments.end() ? nullptr : it->second.get();\n','''  auto it = g_environments.find(env);
  if (it == g_environments.end()) {
    const auto module = g_module_envs.find(env);
    if (module != g_module_envs.end()) it = g_environments.find(module->second.host);
  }
  return it == g_environments.end() ? nullptr : it->second.get();
'''),
  ('edge::Environment* EdgeEnvironmentGet(napi_env env) {\n','''napi_env EdgeCreateModuleEnv(napi_env env, int32_t module_api_version, std::string url) {
  edge::Environment* environment = EdgeEnvironmentGet(env);
  if (environment == nullptr) return env;
  napi_env made = unofficial_napi_create_module_env(env, module_api_version);
  if (made == nullptr) return nullptr;
  {
    std::lock_guard<std::mutex> lock(g_environment_mu);
    g_module_envs[made] = {env, std::move(url)};
  }
  // Behind the hooks that the addon adds: they are run from the last
  environment->AddCleanupHook(
      [](void* data) {
        unofficial_napi_teardown_module_env(data);
        std::lock_guard<std::mutex> lock(g_environment_mu);
        g_module_envs.erase(static_cast<napi_env>(data));
      },
      made);
  return made;
}

const char* EdgeModuleEnvUrl(napi_env env) {
  std::lock_guard<std::mutex> lock(g_environment_mu);
  const auto module = g_module_envs.find(env);
  return module == g_module_envs.end() ? nullptr : module->second.url.c_str();
}

edge::Environment* EdgeEnvironmentGet(napi_env env) {
'''))
s=open('src/edge_environment.cc').read(); s=s.replace('namespace {\n\nextern "C" napi_env unofficial','extern "C" napi_env unofficial',1); open('src/edge_environment.cc','w').write(s)
sub('src/node_api.cc',('  *result = kModuleUrl;\n','  const char* url = EdgeModuleEnvUrl(napiEnv);\n  *result = url == nullptr ? kModuleUrl : url;\n'),('file:///napi-v8-addon.node',''))
sub('src/edge_process.cc',('  napi_value addon_exports = init(env, exports);\n','''  int32_t (*version)() = nullptr;
  void* version_symbol = nullptr;
  if (uv_dlsym(lib, "node_api_module_get_api_version_v1", &version_symbol) == 0) version = reinterpret_cast<int32_t (*)()>(version_symbol);
  napi_env module_env = EdgeCreateModuleEnv(env, version == nullptr ? 8 : version(), FileUrlOf(filename));
  if (module_env == nullptr) {
    ThrowErrorWithCode(env, "ERR_DLOPEN_FAILED", "No environment for the addon.");
    return nullptr;
  }
  napi_value addon_exports = init(module_env, exports);
'''),('thread_local bool g_module_without_entry = false;\n','''std::string FileUrlOf(const std::string& path) {
  static const char hex[] = "0123456789ABCDEF";
  if (path.rfind("file:", 0) == 0) return path;
  std::string url = "file://";
  for (const unsigned char c : path) {
    if (std::isalnum(c) || std::strchr("/-_.~!$&'()*+,;=:@", c) != nullptr) url += static_cast<char>(c);
    else (url += '%').append({hex[c >> 4], hex[c & 15]});
  }
  return url;
}

thread_local bool g_module_without_entry = false;
'''))
# The finalizers of addons run when every cleanup hook has, also those that take their time
sub('src/edge_environment.cc',('    if (!did_work) break;\n  }\n\n  ResetTrackedRefs();','    if (!did_work && !TeardownModuleEnvs(env_)) break;\n  }\n\n  ResetTrackedRefs();'),
  ('struct DetachedSlotState {\n','''// Ends the environments of the addons of `host`; false when there are none.
bool TeardownModuleEnvs(napi_env host) {
  std::vector<napi_env> ending;
  {
    std::lock_guard<std::mutex> lock(g_environment_mu);
    for (const auto& [env, module] : g_module_envs) if (module.host == host) ending.push_back(env);
  }
  for (napi_env env : ending) unofficial_napi_teardown_module_env(env);
  std::lock_guard<std::mutex> lock(g_environment_mu);
  for (napi_env env : ending) g_module_envs.erase(env);
  return !ending.empty();
}

struct DetachedSlotState {
'''),
  ('''  // Behind the hooks that the addon adds: they are run from the last
  environment->AddCleanupHook(
      [](void* data) {
        unofficial_napi_teardown_module_env(data);
        std::lock_guard<std::mutex> lock(g_environment_mu);
        g_module_envs.erase(static_cast<napi_env>(data));
      },
      made);
''',''))
# Bytes that an addon frees itself stay where they are: another thread cannot take them
sub('src/internal_binding/binding_messaging.cc',('bool TransferListContainsMarkedUntransferable(napi_env env,\n','}  // namespace\nvoid EdgeMarkUntransferable(napi_env env, napi_value value) {\n  napi_value marker = GetUntransferableObjectPrivateSymbol(env), yes = nullptr;\n  if (marker != nullptr && napi_get_boolean(env, true, &yes) == napi_ok) (void)napi_set_property(env, value, marker, yes);\n}\nnamespace {\n\nbool TransferListContainsMarkedUntransferable(napi_env env,\n'))
sub('src/node_api.cc',('  EdgeMakeBuffer(env, *result);\n  return napi_ok;\n}\n#endif  // NODE_API_NO_EXTERNAL','  EdgeMakeBuffer(env, *result);\n  internal_binding::EdgeMarkUntransferable(env, arraybuffer);\n  internal_binding::EdgeMarkUntransferable(env, *result);\n  return napi_ok;\n}\n#endif  // NODE_API_NO_EXTERNAL'),
  ('edge::Environment* GetAttachedEnvironment(napi_env env) {','}  // namespace\nnamespace internal_binding { void EdgeMarkUntransferable(napi_env env, napi_value value); }\nnamespace {\n\nedge::Environment* GetAttachedEnvironment(napi_env env) {'))
# and so with an ArrayBuffer that an addon makes of its own bytes: the engine's function has another name, which Node itself uses
DECL='extern "C" napi_status NAPI_CDECL napi_quickjs_create_external_arraybuffer(napi_env env, void *data, size_t length, node_api_basic_finalize finalize_cb, void *hint, napi_value *result);\n'
for path in ('napi/quickjs/src/js_native_api_quickjs.cc','napi/quickjs/src/unofficial_napi.cc'):
    s=open(path).read(); at=s.rindex('#include',0,s.index('napi_create_external_arraybuffer(')); at=s.index('\n',at)+1
    assert s[:at].count('#if')==s[:at].count('#endif'),path
    open(path,'w').write(s[:at]+DECL+s[at:].replace('napi_create_external_arraybuffer(','napi_quickjs_create_external_arraybuffer('))
sub('src/node_api.cc',('  napi_status status = napi_create_external_arraybuffer(\n','  napi_status status = napi_quickjs_create_external_arraybuffer(\n'),
('napi_status NAPI_CDECL napi_create_external_buffer(napi_env env,','''napi_status NAPI_CDECL napi_create_external_arraybuffer(napi_env env,
                                                        void* external_data,
                                                        size_t byte_length,
                                                        node_api_basic_finalize finalize_cb,
                                                        void* finalize_hint,
                                                        napi_value* result) {
  napi_status status = napi_quickjs_create_external_arraybuffer(env, external_data, byte_length, finalize_cb, finalize_hint, result);
  if (status == napi_ok && external_data != nullptr) internal_binding::EdgeMarkUntransferable(env, *result);
  return status;
}

napi_status NAPI_CDECL napi_create_external_buffer(napi_env env,'''))
s=open('src/node_api.cc').read(); at=s.index('#include'); open('src/node_api.cc','w').write(s[:at]+'#include "js_native_api.h"\n'+DECL+s[at:])
