# --- stat, lstat and fstat: the outer binding called an inner one as a JavaScript function, which made an array of eighteen numbers that was copied into
# the typed one. For a file that isn't there it made an error with its stack, took it apart, looked for links along the path and tried it all again; module
# lookup asks for such files all the time. As in Node: one call, and an error only for who gets to see it
F='src/internal_binding/binding_fs.cc'
s=open(F).read(); a=s.index('napi_value FsStatCommon('); b=s.index('napi_value FsStat(napi_env env',a)
s=s[:a]+'''template <typename T>
napi_value NewStats(napi_env env, napi_typedarray_type type, const uv_stat_t& st) {
  const T values[] = {
      static_cast<T>(st.st_dev), static_cast<T>(st.st_mode), static_cast<T>(st.st_nlink), static_cast<T>(st.st_uid),
      static_cast<T>(st.st_gid), static_cast<T>(st.st_rdev), static_cast<T>(st.st_blksize), static_cast<T>(st.st_ino),
      static_cast<T>(st.st_size), static_cast<T>(st.st_blocks),
      static_cast<T>(st.st_atim.tv_sec), static_cast<T>(st.st_atim.tv_nsec), static_cast<T>(st.st_mtim.tv_sec), static_cast<T>(st.st_mtim.tv_nsec),
      static_cast<T>(st.st_ctim.tv_sec), static_cast<T>(st.st_ctim.tv_nsec), static_cast<T>(st.st_birthtim.tv_sec), static_cast<T>(st.st_birthtim.tv_nsec)};
  static_assert(sizeof values / sizeof *values == kFsStatsLength);
  napi_value buffer = nullptr;
  napi_value out = nullptr;
  void* data = nullptr;
  if (napi_create_arraybuffer(env, sizeof values, &data, &buffer) != napi_ok || data == nullptr) return nullptr;
  std::memcpy(data, values, sizeof values);
  return napi_create_typedarray(env, type, kFsStatsLength, buffer, 0, &out) == napi_ok ? out : nullptr;
}

using StatCall = int (*)(uv_loop_t*, uv_fs_t*, const char*, uv_fs_cb);

// `call`: uv_fs_stat or uv_fs_lstat, or null for fstat, whose first argument is a descriptor
napi_value FsStatCommon(napi_env env, napi_callback_info info, const char* name, StatCall call) {
  size_t argc = 4;
  napi_value argv[4] = {nullptr, nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  bool use_bigint = false;
  if (argc >= 2) napi_get_value_bool(env, argv[1], &use_bigint);
  napi_value req = argc >= 3 ? argv[2] : nullptr;
  napi_value oncomplete = nullptr;
  const ReqKind req_kind = ParseReq(env, req, &oncomplete);
  bool must_exist = true;
  if (call != nullptr && req_kind == ReqKind::kNone && argc >= 4) napi_get_value_bool(env, argv[3], &must_exist);

  uv_fs_t uv_req;
  std::string path;
  int32_t fd = -1;
  int rc;
  if (call == nullptr) {
    napi_get_value_int32(env, argv[0], &fd);
    rc = uv_fs_fstat(nullptr, &uv_req, fd, nullptr);
  } else if (argc >= 1 && ValueToPathString(env, argv[0], &path)) {
    rc = call(nullptr, &uv_req, path.c_str(), nullptr);
  } else {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "The \\"path\\" argument must be of type string or an instance of Buffer or URL.");
    return nullptr;
  }
  const uv_stat_t st = uv_req.statbuf;
  uv_fs_req_cleanup(&uv_req);

  if (rc < 0) {
    if (!must_exist && (rc == UV_ENOENT || rc == UV_ENOTDIR)) return Undefined(env);
    napi_value error = call == nullptr ? CreateUvExceptionValue(env, rc, name) : CreateUvExceptionValue(env, rc, name, path.c_str());
    if (req_kind == ReqKind::kPromise) return MakeDeferredRejectedPromise(env, error);
    if (req_kind == ReqKind::kNone) {
      napi_throw(env, error);
      return nullptr;
    }
    CompleteReq(env, req_kind, req, oncomplete, error, Undefined(env));
    return Undefined(env);
  }
  napi_value stats = use_bigint ? NewStats<int64_t>(env, napi_bigint64_array, st) : NewStats<double>(env, napi_float64_array, st);
  if (req_kind == ReqKind::kPromise) return MakeDeferredResolvedPromise(env, stats);
  CompleteReq(env, req_kind, req, oncomplete, nullptr, stats);
  return stats;
}

'''+s[b:]
for old,new in (('FsStatCommon(env, info, "stat", true, kFsStatsLength)','FsStatCommon(env, info, "stat", uv_fs_stat)'),('FsStatCommon(env, info, "lstat", true, kFsStatsLength)','FsStatCommon(env, info, "lstat", uv_fs_lstat)'),('FsStatCommon(env, info, "fstat", false, kFsStatsLength)','FsStatCommon(env, info, "fstat", nullptr)')):
    assert s.count(old)==1,old; s=s.replace(old,new)
a=s.index('std::filesystem::path ResolveSymlinkComponentsForModuleResolution('); assert s.count('ResolveSymlinkComponentsForModuleResolution')==1
s=s[:a]+s[s.index('napi_value GetRefValue(',a):]
open(F,'w').write(s)

# --- a file's text: `text << in.rdbuf()` goes through the stream's iterators one character after the other, for each source and package.json that is read
same('src/edge_stream_text.h','''#ifndef EDGE_STREAM_TEXT_H_
#define EDGE_STREAM_TEXT_H_
#include <algorithm>
#include <istream>
#include <string>
// All that is left in the stream
inline std::string EdgeStreamText(std::istream& in) {
  std::string text;
  size_t length = 0;
  while (in) {
    text.resize(length + std::max<size_t>(8192, length));
    in.read(text.data() + length, static_cast<std::streamsize>(text.size() - length));
    length += static_cast<size_t>(in.gcount());
  }
  text.resize(length);
  return text;
}
#endif
''')
import re
READ=re.compile(r'std::ostringstream (\w+);\n\s*\1 << (\w+)\.rdbuf\(\);\n')
found=0
for F in ('edge_module_loader','edge_runtime','edge_precompile','edge_cli','edge_process'):
    F='src/%s.cc'%F; s=open(F).read()
    for m in reversed(list(READ.finditer(s))):
        name=m.group(1); at=s.index(name+'.str()',m.end()); assert '\n}' not in s[m.end():at],(F,name)
        s=s[:m.start()]+'const std::string %s = EdgeStreamText(%s);\n'%(name,m.group(2))+s[m.end():at]+name+s[at+len(name)+6:]; found+=1
    if 'edge_stream_text.h' not in s: s=s.replace('#include <','#include "edge_stream_text.h"\n#include <',1)
    open(F,'w').write(s)
assert found>=6,found
