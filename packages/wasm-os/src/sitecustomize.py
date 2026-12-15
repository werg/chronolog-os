"""Chronolog OS's site hook, which Python imports at start: what WASI leaves out that common
tools expect, and pip's network. Kept small, since every Python process runs it.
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
    """Every mounted library (/pkg/<name>/lib of a package without commands: a python-lib, a
    PyPI wheel or a Core library) goes on the path after the standard library, the user site and
    the image's own libraries, so a run sees the libraries its environment mounts and what pip
    installed wins over them."""
    try:
        names = sorted(os.listdir('/pkg'))
    except OSError:
        return
    for name in names:
        path = '/pkg/' + name + '/lib'
        if path not in sys.path and os.path.isdir(path) and not os.path.isdir('/pkg/' + name + '/bin'):
            sys.path.append(path)


_mounted_libraries()

class _PipHook:
    """When pip loads, chronolog_pip configures and adapts it (HTTP through /dev/chronolog)."""
    names = frozenset(('pip', 'pip._internal.cli.index_command', 'pip._internal.commands.install',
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
        import chronolog_pip
        chronolog_pip.patch(self._name, module)


sys.meta_path.insert(0, _PipHook)
