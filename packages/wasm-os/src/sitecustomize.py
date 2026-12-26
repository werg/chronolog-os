"""Chronolog OS's site hook, which Python imports at start: what WASI leaves out that common
tools expect, pip's network, and lazy PEP 669 auto-JIT tier-up. Kept small, since every Python
process runs it.
"""
import os
import sys

# Started by name, as the shell starts `python3`, getpath finds no file of that name: say where the
# interpreter is, so that `subprocess` can start it again.
if not sys.executable.endswith('python3.wasm') and sys.prefix == '/pkg/python3':
    sys.executable = sys._base_executable = '/pkg/python3/bin/python3.wasm'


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

class _Hook:
    """What chronolog_adapt changes as it loads."""
    names = frozenset(('pip', 'pip._internal.cli.index_command', 'pip._internal.commands.install',
                       'pip._internal.index.collector', 'pip._internal.index.package_finder',
                       'pip._internal.models.search_scope', 'pip._internal.network.download', 'pip._internal.network.session',
                       'pip._internal.operations.install.wheel', 'pip._internal.resolution.resolvelib.resolver', 'shutil'))

    @classmethod
    def find_spec(cls, name, path=None, target=None):
        if name not in cls.names:
            return None
        import chronolog_adapt
        return chronolog_adapt.find_spec(name, path, target)


sys.meta_path.insert(0, _Hook)

# Functions and hot loops are compiled to WebAssembly once they are hot;
# CHRONOLOG_JIT=0 or CHRONOLOG_PROVING=1 leaves everything to the interpreter without dlopen.
_proving = os.environ.get('CHRONOLOG_PROVING', '').lower() in ('1', 'true', 'on', 'yes')
if not _proving and os.environ.get('CHRONOLOG_JIT', '').lower() not in ('0', 'false', 'off', 'no'):
    import chronolog_hot
    chronolog_hot.enable()
