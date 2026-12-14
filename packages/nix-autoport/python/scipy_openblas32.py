# SPDX-License-Identifier: MIT
"""OpenBLAS with LAPACK for numpy and scipy on wasm32-wasi (Chronolog OS).

The library is one side module, `_openblas`. Extension modules that call BLAS, CBLAS or LAPACK
import those functions by name, so it must be loaded first and globally: `load()` imports it with
RTLD_GLOBAL, which makes its functions visible to every module loaded after it. scipy and numpy
call `load()` before their own extension modules.

Built from OpenBLAS's generic C kernels and its C translation of LAPACK: no SIMD and no threads,
so results are the same on every machine.
"""
import os
import sys

__version__ = "@version@"


def get_include_dir():
    return os.path.join(os.path.dirname(__file__), "include")


def get_lib_dir():
    return os.path.join(os.path.dirname(__file__), "lib")


def get_pkg_config():
    with open(os.path.join(get_lib_dir(), "pkgconfig", "scipy-openblas.pc")) as f:
        return f.read()


def load():
    """Load the library with RTLD_GLOBAL, once."""
    if "scipy_openblas32._openblas" in sys.modules:
        return
    flags = sys.getdlopenflags()
    sys.setdlopenflags(flags | os.RTLD_GLOBAL)
    try:
        from . import _openblas  # noqa: F401
    finally:
        sys.setdlopenflags(flags)
