// internalBinding('wasi'): what lib/wasi.js builds node:wasi from. What the calls do is Node's own code: node_wasi_calls.inc is cut from its
// src/node_wasi.cc (patches/node-wasi.py), over its uvwasi. Here is how scripts and modules reach them.
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

#include "internal_binding/binding_initializers.h"
#include "uvwasi.h"
#include "wasi_serdes.h"
#include "webassembly/edge_wasm.h"

namespace internal_binding {
namespace {

#define CHECK_BOUNDS_OR_RETURN(mem_size, offset, buf_size) \
  do { if (!uvwasi_serdes_check_bounds((offset), (mem_size), (buf_size))) return UVWASI_EOVERFLOW; } while (0)
#define Debug(...) ((void)0)

struct WasmMemory { char* data; size_t size; };
struct WASI { uvwasi_t uvw_{}; bool made = false; napi_ref memory = nullptr; void* handle = nullptr; };

#include "node_wasi_calls.inc"

// An argument as a module gives it: an i32 is a Number, an i64 a BigInt; anything else is EINVAL, as in Node
bool take(napi_env env, napi_value v, uint32_t* to) {
  double n = 0;
  if (napi_get_value_double(env, v, &n) != napi_ok || !(n >= -2147483648.0 && n <= 4294967295.0)) return false;
  *to = n < 0 ? static_cast<uint32_t>(static_cast<int32_t>(n)) : static_cast<uint32_t>(n);
  return static_cast<double>(static_cast<int64_t>(n)) == n;
}
bool take(napi_env env, napi_value v, uint64_t* to) { bool whole; return napi_get_value_bigint_uint64(env, v, to, &whole) == napi_ok; }
bool take(napi_env env, napi_value v, int64_t* to) { bool whole; return napi_get_value_bigint_int64(env, v, to, &whole) == napi_ok; }

napi_value number(napi_env env, uint32_t n) { napi_value v = nullptr; napi_create_uint32(env, n, &v); return v; }
napi_value failure(napi_env env, const char* code, const std::string& message, bool type, const char* syscall = nullptr) {
  napi_value c = nullptr, m = nullptr, e = nullptr, s = nullptr;
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &c);
  napi_create_string_utf8(env, message.c_str(), message.size(), &m);
  if ((type ? napi_create_type_error(env, c, m, &e) : napi_create_error(env, c, m, &e)) != napi_ok) return nullptr;
  if (syscall && napi_create_string_utf8(env, syscall, NAPI_AUTO_LENGTH, &s) == napi_ok) napi_set_named_property(env, e, "syscall", s);
  return e;
}

template <auto F> struct Call;
template <typename R, typename... Args, R (*F)(WASI&, WasmMemory, Args...)>
struct Call<F> {
  template <size_t... I>
  static napi_value run(napi_env env, WASI& wasi, WasmMemory memory, napi_value* argv, std::index_sequence<I...>) {
    std::tuple<Args...> args;
    if (!(take(env, argv[I], &std::get<I>(args)) && ...)) return number(env, UVWASI_EINVAL);
    if constexpr (std::is_void_v<R>) { F(wasi, memory, std::get<I>(args)...); return nullptr; }
    else return number(env, F(wasi, memory, std::get<I>(args)...));
  }
  static napi_value from(napi_env env, napi_callback_info info) {
    size_t argc = sizeof...(Args); napi_value argv[sizeof...(Args) + 1], self = nullptr; void* p = nullptr;
    if (napi_get_cb_info(env, info, &argc, argv, &self, nullptr) != napi_ok || argc != sizeof...(Args)) return number(env, UVWASI_EINVAL);
    if (napi_unwrap(env, self, &p) != napi_ok || p == nullptr) return number(env, UVWASI_EINVAL);
    WASI& wasi = *static_cast<WASI*>(p); WasmMemory memory;
    if (wasi.handle == nullptr) { napi_throw(env, failure(env, "ERR_WASI_NOT_STARTED", "wasi.start() has not been called", false)); return nullptr; }
    EdgeWebAssemblyMemoryBytes(wasi.handle, &memory.data, &memory.size); // it may have grown
    return run(env, wasi, memory, argv, std::index_sequence_for<Args...>{});
  }
};

std::vector<std::string> strings(napi_env env, napi_value list) {
  uint32_t n = 0; std::vector<std::string> all;
  if (napi_get_array_length(env, list, &n) != napi_ok) return all;
  for (uint32_t i = 0; i < n; i++) {
    napi_value v = nullptr; size_t size = 0; std::string s;
    if (napi_get_element(env, list, i, &v) == napi_ok && napi_get_value_string_utf8(env, v, nullptr, 0, &size) == napi_ok) {
      s.resize(size); napi_get_value_string_utf8(env, v, s.data(), size + 1, &size);
    }
    all.push_back(std::move(s));
  }
  return all;
}

void end(napi_env env, void* data, void*) {
  auto* wasi = static_cast<WASI*>(data);
  if (wasi->made) uvwasi_destroy(&wasi->uvw_);
  if (wasi->memory) napi_delete_reference(env, wasi->memory);
  delete wasi;
}

napi_value make(napi_env env, napi_callback_info info) { // (args, env, preopens, stdio)
  size_t argc = 4; napi_value argv[4] = {}, self = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, &self, nullptr) != napi_ok || argc != 4) return nullptr;
  const auto args = strings(env, argv[0]), pairs = strings(env, argv[1]), opens = strings(env, argv[2]);
  uvwasi_options_t options; uvwasi_options_init(&options);
  uvwasi_fd_t* const stdio[] = {&options.in, &options.out, &options.err};
  for (uint32_t i = 0; i < 3; i++) {
    napi_value v = nullptr; int32_t fd = 0;
    if (napi_get_element(env, argv[3], i, &v) != napi_ok || napi_get_value_int32(env, v, &fd) != napi_ok) return nullptr;
    *stdio[i] = static_cast<uvwasi_fd_t>(fd);
  }
  std::vector<const char*> a, e; std::vector<uvwasi_preopen_t> p;
  for (const auto& s : args) a.push_back(s.c_str());
  for (const auto& s : pairs) e.push_back(s.c_str());
  e.push_back(nullptr);
  for (size_t i = 0; i + 1 < opens.size(); i += 2) { uvwasi_preopen_t o{}; o.mapped_path = opens[i].c_str(); o.real_path = opens[i + 1].c_str(); p.push_back(o); }
  options.fd_table_size = 3;
  options.argc = a.size(); options.argv = a.empty() ? nullptr : a.data();
  options.envp = e.data();
  options.preopenc = p.size(); options.preopens = p.empty() ? nullptr : p.data();
  auto wasi = std::make_unique<WASI>();
  if (const uvwasi_errno_t err = uvwasi_init(&wasi->uvw_, &options); err != UVWASI_ESUCCESS) {
    const std::string name = uvwasi_embedder_err_code_to_string(err);
    napi_throw(env, failure(env, name.c_str(), name + ", uvwasi_init", false, "uvwasi_init"));
    return nullptr;
  }
  wasi->made = true;
  if (napi_wrap(env, self, wasi.get(), end, nullptr, nullptr) != napi_ok) { end(env, wasi.release(), nullptr); return nullptr; }
  wasi.release();
  return self;
}

napi_value set_memory(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value v = nullptr, self = nullptr; void* p = nullptr;
  if (napi_get_cb_info(env, info, &argc, &v, &self, nullptr) != napi_ok || napi_unwrap(env, self, &p) != napi_ok || p == nullptr) return nullptr;
  auto& wasi = *static_cast<WASI*>(p); void* const handle = argc == 1 ? EdgeWebAssemblyMemory(env, v) : nullptr;
  if (handle == nullptr) {
    napi_throw(env, failure(env, "ERR_INVALID_ARG_TYPE", "\"instance.exports.memory\" property must be a WebAssembly.Memory object", true));
    return nullptr;
  }
  if (wasi.memory) napi_delete_reference(env, wasi.memory);
  wasi.memory = nullptr;
  if (napi_create_reference(env, v, 1, &wasi.memory) == napi_ok) wasi.handle = handle; // it lives as long as its object
  return nullptr;
}

}  // namespace

napi_value InitWasi(napi_env env) {
  constexpr auto kKind = static_cast<napi_property_attributes>(napi_writable | napi_enumerable | napi_configurable);
#define V(F, name) {name, nullptr, Call<F>::from, nullptr, nullptr, nullptr, kKind, nullptr},
  const napi_property_descriptor calls[] = {
#include "node_wasi_names.inc"
      {"_setMemory", nullptr, set_memory, nullptr, nullptr, nullptr, kKind, nullptr}};
#undef V
  napi_value type = nullptr, binding = nullptr;
  if (napi_define_class(env, "WASI", NAPI_AUTO_LENGTH, make, nullptr, std::size(calls), calls, &type) != napi_ok ||
      napi_create_object(env, &binding) != napi_ok || napi_set_named_property(env, binding, "WASI", type) != napi_ok) return nullptr;
  return binding;
}

}  // namespace internal_binding
