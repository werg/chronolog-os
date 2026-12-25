"""Chronolog OS's site hook, which Python imports at start: what WASI leaves out that common
tools expect, and pip's network. Kept small, since every Python process runs it.
"""
import os
import sys

# Started by name, as the shell starts `python3`, getpath finds no file of that name: say where the
# interpreter is, so that `subprocess` can start it again.
if not sys.executable.endswith('python3.wasm') and sys.prefix == '/pkg/python3':
    sys.executable = sys._base_executable = '/pkg/python3/bin/python3.wasm'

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

class _Hook:
    """What chronolog_adapt changes as it loads."""
    names = frozenset(('pip', 'pip._internal.cli.index_command', 'pip._internal.commands.install',
                       'pip._internal.index.collector', 'pip._internal.index.package_finder',
                       'pip._internal.models.search_scope', 'pip._internal.network.download', 'pip._internal.network.session',
                       'pip._internal.operations.install.wheel', 'pip._internal.resolution.resolvelib.resolver', 'asyncio.base_events', 'asyncio.selector_events', 'asyncio.unix_events',
                       'multiprocessing.queues', 'shutil'))

    @classmethod
    def find_spec(cls, name, path=None, target=None):
        if name not in cls.names:
            return None
        import chronolog_adapt
        return chronolog_adapt.find_spec(name, path, target)


sys.meta_path.insert(0, _Hook)
