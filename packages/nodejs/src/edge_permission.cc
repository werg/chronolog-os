#include "edge_permission.h"

#include <fcntl.h>
#include <sys/stat.h>

#include <algorithm>
#include <array>

#include "edge_path.h"

namespace edge_permission {
namespace {

struct Paths {
  bool all = false;
  std::vector<std::string> prefixes, files;

  void Allow(const std::string& given) {
    if (given == "*") {
      all = true;
      return;
    }
    std::string path = edge_path::PathResolve({given});
    struct stat about;
    if (path.find('*') == std::string::npos && stat(path.c_str(), &about) == 0 && S_ISDIR(about.st_mode)) path += path.back() == '/' ? "*" : "/*";
    // What stands behind the first star counts for nothing
    const size_t star = path.find('*');
    if (star == std::string::npos) files.push_back(path);
    else prefixes.push_back(path.substr(0, star));
  }

  bool Has(std::string_view given) const {
    if (all) return true;
    if (files.empty() && prefixes.empty()) return false;
    const std::string path = edge_path::PathResolve({given});
    if (std::find(files.begin(), files.end(), path) != files.end()) return true;
    for (const std::string& prefix : prefixes) {
      if (path.starts_with(prefix)) return true;
      // The folder itself
      if (prefix.ends_with('/') && path.size() + 1 == prefix.size() && prefix.starts_with(path)) return true;
    }
    return false;
  }
};

struct Rules {
  bool enabled = false, addons = true;
  bool child = false, worker = false, wasi = false, inspector = false;
  Paths read, write;
} rules;

struct Kind {
  Scope scope;
  const char *label, *name, *hint;
};
constexpr Kind kKinds[] = {
    {Scope::kFileSystem, "fs", "FileSystem", ""},
    {Scope::kFileSystemRead, "fs.read", "FileSystemRead", "Use --allow-fs-read to manage permissions."},
    {Scope::kFileSystemWrite, "fs.write", "FileSystemWrite", "Use --allow-fs-write to manage permissions."},
    {Scope::kChildProcess, "child", "ChildProcess", "Use --allow-child-process to manage permissions."},
    {Scope::kWorkerThreads, "worker", "WorkerThreads", "Use --allow-worker to manage permissions."},
    {Scope::kWASI, "wasi", "WASI", "Use --allow-wasi to manage permissions."},
    {Scope::kInspector, "inspector", "Inspector", "Use --allow-inspector to manage permissions."},
    {Scope::kAddon, "addon", "Addon", "Use --allow-addons to manage permissions."},
};

// What a call needs: `r0` reads its first argument, `w1` writes its second.
// A failure of one with a request goes to the request, unless `at_once`.
enum class Special { kNone, kOpen, kReadFile, kWriteFile, kLegacyMain, kReport, kSnapshot, kSpawn, kExec, kEnvFile, kAddon, kTemporary };
struct Rule {
  const char *binding, *type, *function, *needs;
  Special special = Special::kNone;
  Scope scope = Scope::kNone;
  bool at_once = false;
  bool is_class = false;
};
constexpr Rule kRules[] = {
    {"fs", nullptr, "access", "r0"},
    {"fs", nullptr, "accessSync", "r0"},
    {"fs", nullptr, "existsSync", "r0"},
    {"fs", nullptr, "stat", "r0"},
    {"fs", nullptr, "statfs", "r0"},
    {"fs", nullptr, "readdir", "r0"},
    {"fs", nullptr, "readlink", "r0", Special::kNone, Scope::kNone, true},
    {"fs", nullptr, "getFormatOfExtensionlessFile", "r0"},
    {"fs", nullptr, "legacyMainResolve", "", Special::kLegacyMain},
    {"fs", nullptr, "open", "", Special::kOpen},
    {"fs", nullptr, "openFileHandle", "", Special::kOpen},
    {"fs", nullptr, "readFileUtf8", "", Special::kReadFile},
    {"fs", nullptr, "writeFileUtf8", "", Special::kWriteFile},
    {"fs", nullptr, "copyFile", "r0w1"},
    {"fs", nullptr, "cpSyncCheckPaths", "r0w1"},
    {"fs", nullptr, "cpSyncOverrideFile", "r0w1"},
    {"fs", nullptr, "link", "r0w0w1"},
    {"fs", nullptr, "rename", "r0w0w1"},
    // The target too, so that a link opens no way around the rules
    {"fs", nullptr, "symlink", "r0w0w1", Special::kNone, Scope::kNone, true},
    {"fs", nullptr, "unlink", "w0"},
    {"fs", nullptr, "rmdir", "w0", Special::kNone, Scope::kNone, true},
    {"fs", nullptr, "rmSync", "w0"},
    {"fs", nullptr, "mkdir", "w0", Special::kNone, Scope::kNone, true},
    {"fs", nullptr, "mkdtemp", "", Special::kTemporary},
    {"fs", nullptr, "chmod", "w0", Special::kNone, Scope::kNone, true},
    {"fs", nullptr, "chown", "w0"},
    {"fs", nullptr, "lchown", "w0"},
    {"fs", nullptr, "utimes", "w0", Special::kNone, Scope::kNone, true},
    {"fs", nullptr, "lutimes", "w0", Special::kNone, Scope::kNone, true},
    {"fs", "StatWatcher", "start", "r0"},
    {"fs_dir", nullptr, "opendir", "r0"},
    {"fs_dir", nullptr, "opendirSync", "r0"},
    {"fs_event_wrap", "FSEvent", "start", "r0"},
    {"blob", nullptr, "createBlobFromFilePath", "r0"},
    {"modules", nullptr, "readPackageJSON", "r0"},
    {"heap_utils", nullptr, "triggerHeapSnapshot", "", Special::kSnapshot},
    {"report", nullptr, "writeReport", "", Special::kReport},
    {"process_methods", nullptr, "chdir", "r0"},
    {"process_methods", nullptr, "loadEnvFile", "", Special::kEnvFile},
    {"process_methods", nullptr, "execve", "", Special::kExec},
    {"process_methods", nullptr, "dlopen", "", Special::kAddon},
    {"spawn_sync", nullptr, "spawn", "", Special::kSpawn},
    {"process_wrap", "Process", "spawn", "", Special::kSpawn},
    {"worker", nullptr, "Worker", "", Special::kNone, Scope::kWorkerThreads, true, true},
    {"wasi", nullptr, "WASI", "", Special::kNone, Scope::kWASI, true, true},
};

struct Guarded {
  const Rule* rule;
  napi_ref original = nullptr;
};

napi_valuetype TypeOf(napi_env env, napi_value value) {
  napi_valuetype type = napi_undefined;
  if (value != nullptr) napi_typeof(env, value, &type);
  return type;
}

// A path as it was given: a text or bytes
bool PathOf(napi_env env, napi_value value, std::string* out) {
  if (TypeOf(env, value) == napi_string) {
    size_t length = 0;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return false;
    out->resize(length);
    return napi_get_value_string_utf8(env, value, out->data(), length + 1, &length) == napi_ok;
  }
  bool bytes = false;
  if (value == nullptr || napi_is_typedarray(env, value, &bytes) != napi_ok || !bytes) return false;
  napi_typedarray_type type;
  size_t length = 0;
  void* data = nullptr;
  if (napi_get_typedarray_info(env, value, &type, &length, &data, nullptr, nullptr) != napi_ok || type != napi_uint8_array) return false;
  out->assign(static_cast<const char*>(data), length);
  return true;
}

napi_value Text(napi_env env, std::string_view text) {
  napi_value value = nullptr;
  napi_create_string_utf8(env, text.data(), text.size(), &value);
  return value;
}

napi_value Error(napi_env env, const char* code, const std::string& message) {
  napi_value error = nullptr;
  napi_create_error(env, Text(env, code), Text(env, message), &error);
  return error;
}

napi_value Denied(napi_env env, Scope scope, std::string_view resource) {
  const auto* kind = std::find_if(std::begin(kKinds), std::end(kKinds), [&](const Kind& one) { return one.scope == scope; });
  napi_value error = Error(env, "ERR_ACCESS_DENIED", std::string("Access to this API has been restricted. ") + kind->hint);
  if (error == nullptr) return nullptr;
  napi_set_named_property(env, error, "permission", Text(env, kind->name));
  napi_set_named_property(env, error, "resource", Text(env, resource));
  return error;
}

// The first thing the call may not do, as its error; null if all is allowed
napi_value Check(napi_env env, const Rule& rule, size_t argc, napi_value* argv) {
  auto need = [&](Scope scope, std::string_view resource) { return Granted(scope, resource) ? nullptr : Denied(env, scope, resource); };
  auto text = [&](size_t at) {
    std::string path;
    if (at < argc) PathOf(env, argv[at], &path);
    return path;
  };
  auto open = [&](const std::string& path, int32_t flags) -> napi_value {
    const int way = flags & O_ACCMODE;
    if (way != O_WRONLY)
      if (napi_value error = need(Scope::kFileSystemRead, path)) return error;
    if (way != O_RDONLY || (flags & (O_APPEND | O_CREAT | O_TRUNC)) != 0) return need(Scope::kFileSystemWrite, path);
    return nullptr;
  };
  auto number = [&](size_t at) {
    int32_t value = 0;
    if (at < argc) napi_get_value_int32(env, argv[at], &value);
    return value;
  };
  if (rule.scope != Scope::kNone) return need(rule.scope, "");
  for (const char* at = rule.needs; *at != 0; at += 2) {
    const size_t which = static_cast<size_t>(at[1] - '0');
    // A wrong argument is for the function itself to refuse
    std::string path;
    if (which >= argc || !PathOf(env, argv[which], &path)) continue;
    if (napi_value error = need(at[0] == 'r' ? Scope::kFileSystemRead : Scope::kFileSystemWrite, path)) return error;
  }
  std::string path;
  switch (rule.special) {
    case Special::kNone:
      return nullptr;
    case Special::kOpen:
      return argc > 1 && PathOf(env, argv[0], &path) ? open(path, number(1)) : nullptr;
    // These take a descriptor too
    case Special::kReadFile:
      return argc > 1 && PathOf(env, argv[0], &path) ? open(path, number(1)) : nullptr;
    case Special::kWriteFile:
      return argc > 2 && PathOf(env, argv[0], &path) ? open(path, number(2)) : nullptr;
    case Special::kLegacyMain: {
      // Each file it would look at, up to the first that is there
      const std::string folder = text(0), main = text(1);
      std::vector<std::string> names;
      if (!main.empty())
        for (const char* end : {"", ".js", ".json", ".node", "/index.js", "/index.json", "/index.node"}) names.push_back(main + end);
      for (const char* name : {"index.js", "index.json", "index.node"}) names.push_back(name);
      for (const std::string& name : names) {
        path = edge_path::PathResolve({folder, name});
        if (napi_value error = need(Scope::kFileSystemRead, path)) return error;
        struct stat about;
        if (stat(path.c_str(), &about) == 0 && !S_ISDIR(about.st_mode)) return nullptr;
      }
      return nullptr;
    }
    case Special::kSnapshot:
      path = text(0);
      return need(Scope::kFileSystemWrite, path.empty() ? edge_path::GetCurrentWorkingDirectory() : path);
    case Special::kReport:
      path = text(2);
      return need(Scope::kFileSystemWrite, path.empty() ? edge_path::GetCurrentWorkingDirectory() : path);
    case Special::kEnvFile:
      path = text(0);
      return need(Scope::kFileSystemRead, path.empty() ? ".env" : path);
    case Special::kExec:
      return need(Scope::kChildProcess, text(0));
    case Special::kSpawn: {
      napi_value file = nullptr;
      if (argc > 0 && TypeOf(env, argv[0]) == napi_object && napi_get_named_property(env, argv[0], "file", &file) == napi_ok) PathOf(env, file, &path);
      return need(Scope::kChildProcess, path);
    }
    case Special::kAddon:
      return rules.addons ? nullptr : Error(env, "ERR_DLOPEN_DISABLED", "Cannot load native addon because loading addons is disabled.");
    case Special::kTemporary:
      return need(Scope::kFileSystemWrite, text(0) + "XXXXXX");
  }
  return nullptr;
}

// Gives an error to who asked: the request's `oncomplete`, a promise, or the caller
napi_value Refuse(napi_env env, const Rule& rule, size_t argc, napi_value* argv, napi_value error) {
  if (!rule.at_once && argc > 0) {
    napi_value last = argv[argc - 1], done = nullptr;
    const napi_valuetype type = TypeOf(env, last);
    if (type == napi_symbol) {
      napi_deferred deferred = nullptr;
      napi_value promise = nullptr;
      if (napi_create_promise(env, &deferred, &promise) == napi_ok && napi_reject_deferred(env, deferred, error) == napi_ok) return promise;
    } else if (type == napi_object && napi_get_named_property(env, last, "oncomplete", &done) == napi_ok && TypeOf(env, done) == napi_function) {
      napi_value ignored = nullptr;
      napi_call_function(env, last, done, 1, &error, &ignored);
      return nullptr;
    }
  }
  napi_throw(env, error);
  return nullptr;
}

napi_value Call(napi_env env, napi_callback_info info) {
  size_t argc = 0;
  void* data = nullptr;
  napi_value self = nullptr, original = nullptr, result = nullptr;
  napi_get_cb_info(env, info, &argc, nullptr, &self, &data);
  std::vector<napi_value> argv(argc);
  napi_get_cb_info(env, info, &argc, argv.data(), nullptr, nullptr);
  const auto* guarded = static_cast<Guarded*>(data);
  if (napi_value error = Check(env, *guarded->rule, argc, argv.data())) return Refuse(env, *guarded->rule, argc, argv.data(), error);
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending) return nullptr;
  if (napi_get_reference_value(env, guarded->original, &original) != napi_ok || original == nullptr) return nullptr;
  napi_call_function(env, self, original, argc, argv.data(), &result);
  return result;
}

// The `construct` trap of a guarded class: (class, arguments, new.target)
napi_value Construct(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  uint32_t count = 0;
  void* data = nullptr;
  napi_value argv[3], construct = nullptr, undefined = nullptr, result = nullptr;
  napi_get_cb_info(env, info, &argc, argv, nullptr, &data);
  if (napi_get_array_length(env, argv[1], &count) != napi_ok) return nullptr;
  std::vector<napi_value> given(count);
  for (uint32_t i = 0; i < count; ++i) napi_get_element(env, argv[1], i, &given[i]);
  const auto* guarded = static_cast<Guarded*>(data);
  if (napi_value error = Check(env, *guarded->rule, count, given.data())) {
    napi_throw(env, error);
    return nullptr;
  }
  napi_get_undefined(env, &undefined);
  if (napi_get_reference_value(env, guarded->original, &construct) == napi_ok) napi_call_function(env, undefined, construct, 3, argv, &result);
  return result;
}

// Puts the guarded function, or class, in the place of the original
bool Replace(napi_env env, const Rule& rule, napi_value holder, napi_value original) {
  // Kept as long as the environment, as the binding is
  auto* guarded = new Guarded{&rule};
  napi_value checked = nullptr;
  if (!rule.is_class)
    return napi_create_reference(env, original, 1, &guarded->original) == napi_ok &&
           napi_create_function(env, rule.function, NAPI_AUTO_LENGTH, Call, guarded, &checked) == napi_ok &&
           napi_set_named_property(env, holder, rule.function, checked) == napi_ok;
  napi_value global = nullptr, reflect = nullptr, construct = nullptr, proxy = nullptr, trap = nullptr, handler = nullptr;
  if (napi_get_global(env, &global) != napi_ok || napi_get_named_property(env, global, "Reflect", &reflect) != napi_ok ||
      napi_get_named_property(env, reflect, "construct", &construct) != napi_ok || napi_create_reference(env, construct, 1, &guarded->original) != napi_ok ||
      napi_get_named_property(env, global, "Proxy", &proxy) != napi_ok ||
      napi_create_function(env, "construct", NAPI_AUTO_LENGTH, Construct, guarded, &trap) != napi_ok || napi_create_object(env, &handler) != napi_ok ||
      napi_set_named_property(env, handler, "construct", trap) != napi_ok)
    return false;
  napi_value of[] = {original, handler};
  return napi_new_instance(env, proxy, 2, of, &checked) == napi_ok && napi_set_named_property(env, holder, rule.function, checked) == napi_ok;
}

std::string Value(const std::vector<std::string>& options, size_t* at, std::string_view name) {
  const std::string& option = options[*at];
  if (option.size() > name.size()) return option.substr(name.size() + 1);
  return *at + 1 < options.size() ? options[++*at] : "";
}

}  // namespace

void Configure(const std::vector<std::string>& options, const std::string& entry) {
  bool addons = false;
  std::vector<std::string> read;
  for (size_t i = 0; i < options.size(); ++i) {
    const std::string name = options[i].substr(0, options[i].find('='));
    if (name == "--permission" || name == "--experimental-permission") rules.enabled = true;
    else if (name == "--no-permission") rules.enabled = false;
    else if (name == "--allow-addons") addons = true;
    else if (name == "--no-addons") rules.addons = false;
    else if (name == "--addons") rules.addons = true;
    else if (name == "--allow-child-process") rules.child = true;
    else if (name == "--allow-worker") rules.worker = true;
    else if (name == "--allow-wasi") rules.wasi = true;
    else if (name == "--allow-inspector") rules.inspector = true;
    else if (name == "--allow-fs-read" || name == "--require" || name == "-r") read.push_back(Value(options, &i, name));
    else if (name == "--allow-fs-write") rules.write.Allow(Value(options, &i, name));
  }
  if (!rules.enabled) return;
  if (!addons) rules.addons = false;
  if (!entry.empty() && entry != "inspect") read.push_back(entry);
  for (const std::string& path : read)
    if (!path.empty()) rules.read.Allow(path);
}

bool Enabled() { return rules.enabled; }

bool Granted(Scope scope, std::string_view resource) {
  if (!rules.enabled) return true;
  switch (scope) {
    case Scope::kFileSystem: return rules.read.all && rules.write.all;
    case Scope::kFileSystemRead: return rules.read.Has(resource);
    case Scope::kFileSystemWrite: return rules.write.Has(resource);
    case Scope::kChildProcess: return rules.child;
    case Scope::kWorkerThreads: return rules.worker;
    case Scope::kWASI: return rules.wasi;
    case Scope::kInspector: return rules.inspector;
    case Scope::kAddon: return rules.addons;
    case Scope::kNone: return true;
  }
  return false;
}

bool Has(std::string_view scope, std::string_view resource, bool with_resource) {
  for (const Kind& kind : kKinds)
    if (scope == kind.label) {
      // Without a resource the question is about all of them
      if (!with_resource && kind.scope == Scope::kFileSystemRead) return !rules.enabled || rules.read.all;
      if (!with_resource && kind.scope == Scope::kFileSystemWrite) return !rules.enabled || rules.write.all;
      return !(with_resource && resource.empty()) && Granted(kind.scope, resource);
    }
  return false;
}

void Guard(napi_env env, std::string_view binding, napi_value object) {
  if (!rules.enabled && rules.addons) return;
  for (const Rule& rule : kRules) {
    if (binding != rule.binding || (!rules.enabled && rule.special != Special::kAddon)) continue;
    napi_value holder = object, type = nullptr, original = nullptr;
    if (rule.type != nullptr && (napi_get_named_property(env, object, rule.type, &type) != napi_ok || TypeOf(env, type) != napi_function ||
                                 napi_get_named_property(env, type, "prototype", &holder) != napi_ok))
      continue;
    if (napi_get_named_property(env, holder, rule.function, &original) != napi_ok || TypeOf(env, original) != napi_function) continue;
    if (!Replace(env, rule, holder, original))
      napi_fatal_error(rule.function, NAPI_AUTO_LENGTH, "cannot be put under the permission model", NAPI_AUTO_LENGTH);
  }
}

}  // namespace edge_permission
