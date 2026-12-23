"""What sitecustomize adapts when a program first imports it, so that a program which does not
pays nothing: pip, asyncio's event loop, and finding the commands the shell has built in.
"""
import os
import sys
from importlib.machinery import PathFinder


def find_spec(name, path, target):
    spec = PathFinder.find_spec(name, path)
    if spec is not None and spec.loader is not None:
        spec.loader = _Patched(spec.loader, name)
    return spec


class _Patched:
    def __init__(self, loader, name):
        self._loader, self._name = loader, name

    def __getattr__(self, attr):
        return getattr(self._loader, attr)

    def create_module(self, spec):
        return self._loader.create_module(spec)

    def exec_module(self, module):
        self._loader.exec_module(module)
        if self._name == 'asyncio.selector_events':
            _event_loop(module)
        elif self._name == 'asyncio.base_events':
            _executor(module)
        elif self._name == 'asyncio.unix_events':
            _child_watcher(module)
        elif self._name == 'subprocess':
            _subprocess(module)
        elif self._name == 'shutil':
            _which(module)
        else:
            import chronolog_pip
            chronolog_pip.patch(self._name, module)


def _event_loop(module):
    """An event loop wakes itself from other threads and signal handlers through a socket pair.
    There are neither sockets nor threads here, so it has none."""
    def none(self):
        self._ssock = self._csock = None
    module.BaseSelectorEventLoop._make_self_pipe = none
    module.BaseSelectorEventLoop._close_self_pipe = lambda self: None


def _executor(module):
    """There are no threads: what would run in one (to_thread, run_in_executor) runs at once."""
    def run_in_executor(self, executor, func, *args):
        future = self.create_future()
        try:
            future.set_result(func(*args))
        except Exception as error:
            future.set_exception(error)
        return future
    module.BaseEventLoop.run_in_executor = run_in_executor


def _child_watcher(module):
    """asyncio waits for each child in a thread; without threads, the loop polls for it."""
    def add_child_handler(self, pid, callback, transport):
        loop = module.events.get_running_loop()

        def poll():
            code = transport._proc.poll()
            if code is None:
                loop.call_later(0.001, poll)
            else:
                callback(pid, code, transport)
        loop.call_soon(poll)
    module.ThreadedChildWatcher.add_child_handler = add_child_handler

    class Os:
        """A pipe here takes no O_NONBLOCK: its writer has finished, so a read never waits."""

        def __getattr__(self, name):
            return getattr(os, name)

        def set_blocking(self, fd, blocking):
            try:
                os.set_blocking(fd, blocking)
            except OSError:
                pass
    module.os = Os()


# The commands the shell answers itself (chronolog-shell's `locate`). Known here, not asked of a
# shell: programs probe for tools that are absent, and a process for each probe costs a job.
_BUILTINS = frozenset("""echo printf pwd true false cat ls ll mkdir rm rmdir touch cp mv head tail wc grep
    awk xargs sort uniq tr cut paste tac nl expr tee find stat uname whoami id groups mktemp readlink env
    test [ cmp comm realpath diff patch sha256sum sha1sum base64 sleep basename dirname seq rev sed date
    tar gzip gunzip zcat zstd unzstd zstdcat which chronolog pkg git chmod ln file dd timeout""".split())


def _builtin(name):
    """Whether the shell has `name` built in: no program in /pkg to start."""
    return name in _BUILTINS and not os.path.exists('/pkg/' + name)


def _subprocess(module):
    start = module.Popen.__init__

    def __init__(self, args, *rest, **options):
        given = args
        if isinstance(args, (list, tuple)) and args and not options.get('shell') and not options.get('executable'):
            name = os.fsdecode(args[0]).removeprefix('/pkg/')
            if _builtin(name):
                args = ['/pkg/sh', '-c', '"$0" "$@"', name, *args[1:]]
        start(self, args, *rest, **options)
        self.args = given
    module.Popen.__init__ = __init__


def _which(module):
    """A command in /pkg is a directory, and a built-in no file: `which` still finds both."""
    find = module.which

    def which(cmd, mode=os.F_OK | os.X_OK, path=None):
        found = find(cmd, mode, path)
        if found is None and path is None:
            name = os.fsdecode(cmd)
            if '/' not in name and (os.path.exists('/pkg/' + name) or _builtin(name)):
                return type(cmd)('/pkg/' + name) if isinstance(cmd, str) else os.fsencode('/pkg/' + name)
        return found
    module.which = which
