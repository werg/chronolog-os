"""What sitecustomize adapts when a program first imports it, so that a program which does not
pays nothing: pip, asyncio's event loop, multiprocessing's queue, and finding commands.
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
        elif self._name == 'multiprocessing.queues':
            _queue(module)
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


def _queue(module):
    """A queue sends in a thread, so that put() never waits for a reader. Without threads put() sends itself, and waits
    where the pipe is full."""
    def put(self, obj, block=True, timeout=None):
        if self._closed:
            raise ValueError(f'Queue {self!r} is closed')
        if not self._sem.acquire(block, timeout):
            raise module.Full
        try:
            data = module._ForkingPickler.dumps(obj)
            with self._wlock:
                self._send_bytes(data)
        except BaseException:
            self._sem.release()
            raise
    module.Queue.put = put


def _which(module):
    """A command is a directory here, /pkg/<name>, and starts by that path. shutil.which passes
    directories over; what it does not find is looked up there."""
    find = module.which

    def which(cmd, mode=os.F_OK | os.X_OK, path=None):
        found = find(cmd, mode, path)
        if found is None and isinstance(cmd, str):
            head, name = os.path.split(cmd)
            search = os.environ.get('PATH', '/pkg') if path is None else os.fspath(path)
            if name and (head == '/pkg' or not head and '/pkg' in search.split(':')) and os.path.isdir('/pkg/' + name + '/bin'):
                return '/pkg/' + name
        return found
    which.__doc__ = find.__doc__
    module.which = which
