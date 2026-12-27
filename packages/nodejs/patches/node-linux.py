# A program sees a Linux: uname (os.type/release/version), process.title, statfs
U='deps/libuv-wasix/'
sub(U+'src/unix/core.c',('''  r = uv__strscpy(buffer->sysname, buf.sysname, sizeof(buffer->sysname));''','''  /* The system is Linux to its programs; the C library's words are for those it was not built for */
  snprintf(buf.sysname, sizeof(buf.sysname), "%s", "Linux");
  snprintf(buf.release, sizeof(buf.release), "%s", "6.8.0-chronolog");
  snprintf(buf.version, sizeof(buf.version), "%s", "#1 SMP PREEMPT_DYNAMIC Chronolog OS");
  r = uv__strscpy(buffer->sysname, buf.sysname, sizeof(buffer->sysname));'''))
# The title is what was set, and before that how the program was started
sub(U+'src/unix/no-proctitle.c',('''char** uv_setup_args(int argc, char** argv) {
  return argv;
}''','''static char process_title[512];

char** uv_setup_args(int argc, char** argv) {
  if (argc > 0)
    snprintf(process_title, sizeof(process_title), "%s", argv[0]);
  return argv;
}'''),('''int uv_set_process_title(const char* title) {
  return 0;''','''int uv_set_process_title(const char* title) {
  snprintf(process_title, sizeof(process_title), "%s", title);
  return 0;'''),('''  if (buffer == NULL || size == 0)
    return UV_EINVAL;

  buffer[0] = '\\0';''','''  if (buffer == NULL || size == 0)
    return UV_EINVAL;

  if (strlen(process_title) >= size)
    return UV_ENOBUFS;
  strcpy(buffer, process_title);'''),('#include <stddef.h>','#include <stddef.h>\n#include <stdio.h>\n#include <string.h>'))
# statfs: a drive has no size of its own, so a large one in memory is reported (tmpfs); a missing path is an error
sub(U+'src/unix/fs.c',('''  if (0 != statfs(req->path, &buf))
#endif /* defined(__sun) */
    return -1;''','''  if (0 != statfs(req->path, &buf))
#endif /* defined(__sun) */
  {
#if defined(__wasi__)
    struct stat there;
    if (errno != ENOSYS || stat(req->path, &there) != 0)
      return -1;
    memset(&buf, 0, sizeof(buf));
    buf.f_type = 0x01021994;
    buf.f_bsize = 4096;
    buf.f_blocks = buf.f_files = 1 << 20;
    buf.f_bfree = buf.f_bavail = buf.f_ffree = 1 << 19;
#else
    return -1;
#endif
  }'''))
# (Edge asked a method that its raw binding never had, and reported zeros.)
F='src/internal_binding/binding_fs.cc'
s=open(F).read()
a=s.index('  napi_value call_argv[1]',s.index('napi_value FsStatfs(napi_env env'))
z=s.index('napi_value FsReaddir(napi_env env',a)
s=s[:a]+'''  std::string path;
  if (!ValueToPathString(env, argc >= 1 ? argv[0] : nullptr, &path)) return Undefined(env);
  uv_fs_t uv_req;
  const int rc = uv_fs_statfs(nullptr, &uv_req, path.c_str(), nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&uv_req);
    napi_value error = CreateUvExceptionValue(env, rc, "statfs", path.c_str());
    if (req_kind == ReqKind::kPromise) return MakeRejectedPromise(env, error);
    if (req_kind == ReqKind::kNone) { napi_throw(env, error); return nullptr; }
    CompleteReq(env, req_kind, req, oncomplete, error, Undefined(env));
    return Undefined(env);
  }
  const uv_statfs_t* st = static_cast<const uv_statfs_t*>(uv_req.ptr);
  const uint64_t fields[] = {st->f_type, st->f_bsize, st->f_blocks, st->f_bfree, st->f_bavail, st->f_files, st->f_ffree};
  napi_value raw = nullptr;
  napi_create_array_with_length(env, 7, &raw);
  for (uint32_t i = 0; i < 7; ++i) {
    napi_value n = nullptr;
    napi_create_double(env, static_cast<double>(fields[i]), &n);
    napi_set_element(env, raw, i, n);
  }
  uv_fs_req_cleanup(&uv_req);
  napi_value typed = CreateTypedStatsArray(env, kFsStatFsLength, use_bigint, raw);
  if (req_kind == ReqKind::kPromise) return MakeResolvedPromise(env, typed);
  CompleteReq(env, req_kind, req, oncomplete, nullptr, typed);
  return typed;
}

'''+s[z:]
open(F,'w').write(s)
