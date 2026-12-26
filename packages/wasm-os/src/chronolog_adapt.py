"""What sitecustomize adapts when a program first imports it, so that a program which does not
pays nothing: pip, and finding commands.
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
        if self._name == 'shutil':
            _which(module)
        else:
            import chronolog_pip
            chronolog_pip.patch(self._name, module)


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
