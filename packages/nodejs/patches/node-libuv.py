# libuv over our system: handles go over IPC channels (SCM_RIGHTS), and a spawn may name the user it already is
U='deps/libuv-wasix/src/unix/'
sub(U+'stream.c',('''#if defined(__wasi__)
    /* WASI has no msghdr/SCM_RIGHTS''','''#if 0
    /* WASI has no msghdr/SCM_RIGHTS'''))
sub(U+'process.c',('''  if (options->flags & (UV_PROCESS_SETUID | UV_PROCESS_SETGID)) {
    err = ENOSYS;
    goto error;
  }''','''  /* A child cannot be given another user */
  if (((options->flags & UV_PROCESS_SETUID) && options->uid != getuid()) ||
      ((options->flags & UV_PROCESS_SETGID) && options->gid != getgid())) {
    err = EPERM;
    goto error;
  }'''))

# fs.cpSync over files that are there: std::filesystem cannot replace one here (ENOSYS), libuv can
sub('src/internal_binding/binding_fs.cc',('''        std::filesystem::copy_file(entry.path(), dest_file_path, file_copy_opts, iter_error);
''','''          if (file_copy_opts == std::filesystem::copy_options::overwrite_existing || !std::filesystem::exists(dest_file_path)) {
            uv_fs_t copy_req;
            const int copied = uv_fs_copyfile(nullptr, &copy_req, entry.path().c_str(), dest_file_path.c_str(), 0, nullptr);
            uv_fs_req_cleanup(&copy_req);
            if (copied < 0) iter_error = std::error_code(-copied, std::generic_category());
          } else if (error_on_exist) {
            iter_error = std::make_error_code(std::errc::file_exists);
          }
'''))
