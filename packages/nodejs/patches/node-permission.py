# --- `--permission` was taken with a warning and then ignored: src/edge_permission.cc has the rules and lays them around the bindings
for name in ('edge_permission.h','edge_permission.cc'): same('src/'+name,open(os.path.join(HERE,'src',name)).read())
sub('src/CMakeLists.txt',('  "${CMAKE_CURRENT_LIST_DIR}/edge_compile_cache.cc"\n','  "${CMAKE_CURRENT_LIST_DIR}/edge_compile_cache.cc"\n  "${CMAKE_CURRENT_LIST_DIR}/edge_permission.cc"\n'))
sub('src/binding_registry/binding_registry.cc',('#include "edge_os.h"\n','#include "edge_os.h"\n#include "edge_permission.h"\n'),
  ('  TraceResolved(env, name, resolved);\n','  edge_permission::Guard(env, name, resolved);\n  TraceResolved(env, name, resolved);\n'))
P='src/edge_cli.cc'; s=open(P).read()
a=s.index('bool IsPermissionFlagToken('); b=s.index('bool AreProcessWarningsSuppressed('); s=s[:a]+s[b:]
a=s.index('void WarnUnsupportedPermissionsIfNeeded('); b=s.index('bool StringEqualsPathVariableName('); s=s[:a]+s[b:]
open(P,'w').write(s)
sub(P,('    WarnUnsupportedPermissionsIfNeeded(*out_state);\n',''),('#include "edge_option_helpers.h"\n','#include "edge_option_helpers.h"\n#include "edge_permission.h"\n'),
('''  EdgeSetExecArgv(raw_exec_argv);
''','''  EdgeSetExecArgv(raw_exec_argv);
  {
    int entry = script_index;
    if (entry < argc && argv[entry] != nullptr && std::strcmp(argv[entry], "--") == 0) entry++;
    const bool from_file = !has_eval_string && !force_repl && entry < argc && argv[entry] != nullptr;
    edge_permission::Configure(effective_state.effective_tokens, from_file ? argv[entry] : "");
  }
'''))
sub('src/edge_module_loader.cc',('''    if (current_path.filename() == "node_modules") {
      return false;
    }

    const fs::path package_json = current_path / "package.json";
''','''    // The search ends where the process may not look
    if (!edge_permission::Granted(edge_permission::Scope::kFileSystemRead, current_path.string())) {
      return false;
    }
    if (current_path.filename() == "node_modules") {
      return false;
    }

    const fs::path package_json = current_path / "package.json";
'''),('#include "edge_compile_cache.h"\n','#include "edge_compile_cache.h"\n#include "edge_permission.h"\n'))
sub('src/edge_compile_cache.cc',('#include "edge_compile_cache.h"\n','#include "edge_compile_cache.h"\n#include "edge_permission.h"\n'),
('''  std::error_code ec;
  std::filesystem::create_directories(tagged_directory, ec);
''','''  for (const auto& [scope, what] : {std::pair{edge_permission::Scope::kFileSystemWrite, "write"}, std::pair{edge_permission::Scope::kFileSystemRead, "read"}}) {
    if (edge_permission::Granted(scope, tagged_directory)) continue;
    result.status = EnableStatus::kFailed;
    result.message = std::string("Skipping compile cache because ") + what + " permission for " + tagged_directory + " is not granted";
    Debug("[compile cache] %s\\n", result.message.c_str());
    return result;
  }

  std::error_code ec;
  std::filesystem::create_directories(tagged_directory, ec);
'''))
sub('src/internal_binding/binding_permission.cc',('#include "edge_environment.h"\n','#include "edge_environment.h"\n#include "edge_permission.h"\n#include <string>\n'),
('napi_value HasPermissionCallback(napi_env env, napi_callback_info /*info*/) {\n  napi_value out = nullptr;\n  napi_get_boolean(env, false, &out);\n','''napi_value HasPermissionCallback(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (argc > 1) napi_typeof(env, argv[1], &type);
  auto text = [env](napi_value value) {
    napi_value string = nullptr;
    size_t length = 0;
    std::string out;
    if (value == nullptr || napi_coerce_to_string(env, value, &string) != napi_ok || napi_get_value_string_utf8(env, string, nullptr, 0, &length) != napi_ok) return out;
    out.resize(length);
    napi_get_value_string_utf8(env, string, out.data(), length + 1, &length);
    return out;
  };
  napi_value out = nullptr;
  napi_get_boolean(env, edge_permission::Has(text(argv[0]), type == napi_undefined ? "" : text(argv[1]), type != napi_undefined), &out);
'''))
# (A method that can be replaced)
import re
for name in ('binding_fs.cc','binding_fs_event_wrap.cc'):
    P='src/internal_binding/'+name; s=open(P).read(); s,n=re.subn(r'(\{"start",[^}]*?)napi_default,',r'\1napi_default_method,',s); assert n==1,(name,n); open(P,'w').write(s)
# Without --allow-addons there are none, and a package's `node-addons` condition does not hold
sub('src/edge_option_helpers.h',('''  if (tokens == nullptr) return;
  bool has_transform_types = false;
''','''  if (tokens == nullptr) return;
  auto given = [tokens](const char* name) { return std::find(tokens->begin(), tokens->end(), name) != tokens->end(); };
  if (given("--permission") && !given("--allow-addons") && !given("--no-addons")) tokens->push_back("--no-addons");
  bool has_transform_types = false;
'''))
sub('src/edge_cli.cc',('''script_index >= argc || argv[script_index] == nullptr || std::strcmp(argv[script_index], "-") == 0;
  if (use_stdin_entry) {
    if (script_index < argc && argv[script_index] != nullptr && std::strcmp(argv[script_index], "-") == 0) {''','''script_index >= argc || argv[script_index] == nullptr || argv[script_index][0] == 0 || std::strcmp(argv[script_index], "-") == 0;
  if (use_stdin_entry) {
    if (script_index < argc && argv[script_index] != nullptr) {'''))
