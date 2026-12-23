"""Chronolog OS's site hook, which Python imports at start: what WASI leaves out that common
tools expect, where commands are, and pip's network. Kept small, since every Python process runs it.
"""
import os
import sys

# WASI has no users. Tools such as pip's platformdirs import getuid at module level; answer
# with the account's uid, which the OS puts in UID (65534, nobody, without one).
if not hasattr(os, 'getuid'):
    def _uid():
        uid = os.environ.get('UID', '')
        return int(uid) if uid.isdigit() else 65534
    os.getuid = os.geteuid = os.getgid = os.getegid = _uid
# Nor file modes to mask: umask keeps the value it is given, as pip's wheel installer expects.
if not hasattr(os, 'umask'):
    _mask = [0o022]

    def _umask(mask):
        old, _mask[0] = _mask[0], mask
        return old
    os.umask = _umask


def _mounted_libraries():
    """The libraries the environment mounts (CHRONOLOG_PYTHON_LIBDIRS, which its lock names: the
    /pkg/<name>/lib of each package without commands, such as a python-lib, a PyPI wheel or a Core
    library) go on the path after the standard library, the user site and the image's own
    libraries, so what pip installed wins over them. Nothing under /pkg is looked at: touching a
    package fetches it, and an image has about a hundred."""
    for path in os.environ.get('CHRONOLOG_PYTHON_LIBDIRS', '').split(':'):
        if path and path not in sys.path:
            sys.path.append(path)


_mounted_libraries()


def _find_commands(shutil):
    """A command is a directory here, /pkg/<name>, and starts by that path. shutil.which passes
    directories over; what it does not find is looked up there."""
    which = shutil.which

    def find(cmd, mode=os.F_OK | os.X_OK, path=None):
        found = which(cmd, mode, path)
        if found is None and isinstance(cmd, str):
            head, name = os.path.split(cmd)
            search = os.environ.get('PATH', '/pkg') if path is None else os.fspath(path)
            if name and (head == '/pkg' or not head and '/pkg' in search.split(':')) and os.path.isdir('/pkg/' + name + '/bin'):
                return '/pkg/' + name
        return found
    find.__doc__ = which.__doc__
    shutil.which = find


class _Hook:
    """When pip loads, chronolog_pip configures and adapts it (HTTP through /dev/chronolog); shutil
    learns where commands are."""
    names = frozenset(('shutil', 'pip', 'pip._internal.cli.index_command', 'pip._internal.commands.install',
                       'pip._internal.index.collector', 'pip._internal.index.package_finder',
                       'pip._internal.models.search_scope', 'pip._internal.network.session',
                       'pip._internal.operations.install.wheel'))

    @classmethod
    def find_spec(cls, name, path=None, target=None):
        if name not in cls.names:
            return None
        from importlib.machinery import PathFinder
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
        if self._name == 'shutil':
            return _find_commands(module)
        import chronolog_pip
        chronolog_pip.patch(self._name, module)


sys.meta_path.insert(0, _Hook)
