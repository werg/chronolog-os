# SPDX-License-Identifier: MIT
"""OpenBLAS with LAPACK for numpy and scipy on wasm32-wasi (Chronolog OS).

The library is one side module, `_openblas`. Extension modules that call BLAS, CBLAS or LAPACK
import those functions by name, so it must be loaded first and globally: `load()` imports it with
RTLD_GLOBAL, which makes its functions visible to every module loaded after it. scipy and numpy
call `load()` before their own extension modules.

Built from OpenBLAS's Wasm SIMD kernels and its C translation of LAPACK, without threads,
so results are the same on every machine. A large product goes in parts to a few processes of
`openblas-part`, which compute at the same time where the device can; OPENBLAS_NUM_THREADS=1 keeps
it in this one. The result is the same either way.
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
        from . import _openblas
    finally:
        sys.setdlopenflags(flags)
    if os.environ.get("OPENBLAS_NUM_THREADS", os.environ.get("OMP_NUM_THREADS")) != "1":
        _openblas.set_helper(os.path.join(os.path.dirname(os.path.abspath(__file__)), "openblas-part"))
