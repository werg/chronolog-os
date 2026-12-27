# fs.watch: libuv's own inotify code, beside the poll() loop that this system has. The system has inotify, which also tells what others change on the drive.
def between(text,a,b):
    at=text.index(a); return text[at:text.index(b,at)]
U='deps/libuv-wasix/'
linux=open(U+'src/unix/linux.c').read()
head=between(linux,'struct watcher_list {','static void uv__epoll_ctl_flush(')
tree=between(linux,'RB_GENERATE_STATIC(watcher_root,','\n\n\nstatic ')
root=between(linux,'static struct watcher_root* uv__inotify_watchers(','\n}\n')+'\n}\n'
code=linux[linux.index('static int compare_watchers(const struct watcher_list* a,\n                            const struct watcher_list* b) {'):]
open(U+'src/unix/inotify.c','w').write('''/* Made from linux.c: its inotify part, for a loop of poll(). */
#include "uv.h"
#include "internal.h"
#include "uv/tree.h"

#include <assert.h>
#include <errno.h>
#include <poll.h>
#include <string.h>
#include <sys/inotify.h>
#include <unistd.h>

'''+head+'\n'+tree+'\n\n'+root+'\n'+code+'''

int uv__inotify_loop_fork(uv_loop_t* loop) {
  struct watcher_list* root;
  int err;

  root = uv__inotify_watchers(loop)->rbh_root;
  uv__platform_loop_delete(loop);
  err = uv__platform_loop_init(loop);
  if (err)
    return err;

  return uv__inotify_fork(loop, root);
}
''')
s=open(U+'CMakeLists.txt').read(); a=s.index('if (CMAKE_SYSTEM_NAME STREQUAL "WASI")'); b=s.index('endif()',a)
assert s[a:b].count('src/unix/no-fsevents.c')==1
open(U+'CMakeLists.txt','w').write(s[:a]+s[a:b].replace('src/unix/no-fsevents.c','src/unix/inotify.c')+s[b:])
sub(U+'include/uv/posix.h',('  unsigned char poll_fds_iterating;                                           \\\n','''  unsigned char poll_fds_iterating;                                           \\
  uv__io_t inotify_read_watcher;                                              \\
  void* inotify_watchers;                                                     \\
  int inotify_fd;                                                             \\

#define UV_PLATFORM_FS_EVENT_FIELDS                                           \\
  struct uv__queue watchers;                                                  \\
  int wd;                                                                     \\
'''))
sub(U+'src/unix/posix-poll.c',('int uv__platform_loop_init(uv_loop_t* loop) {\n','int uv__inotify_loop_fork(uv_loop_t* loop);\n\nint uv__platform_loop_init(uv_loop_t* loop) {\n  loop->inotify_watchers = NULL;\n  loop->inotify_fd = -1;\n'),
  ('void uv__platform_loop_delete(uv_loop_t* loop) {\n','void uv__platform_loop_delete(uv_loop_t* loop) {\n  if (loop->inotify_fd != -1) {\n    uv__io_stop(loop, &loop->inotify_read_watcher, POLLIN);\n    uv__close(loop->inotify_fd);\n    loop->inotify_fd = -1;\n  }\n'),
  ('  uv__platform_loop_delete(loop);\n  return uv__platform_loop_init(loop);\n','  return uv__inotify_loop_fork(loop);\n'))
