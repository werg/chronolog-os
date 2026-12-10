#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Cross-compile the pinned Graphviz and wasi-graphviz sources offline."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

GRAPHVIZ = "4e80e21cd5e7a5169b83bfcd27fe1ee6c3967e13faa24735ccbf8131bdd4a07b"
WRAPPER = "2e70e3856683d08e868c13f132eeb37d5f3c4def4da6f54daa98da1ca9e16f53"


def unpack(path, digest, dest, *, wrapper=False):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"Source digest mismatch for {path}")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as archive:
            files = archive.getmembers()
            if wrapper:
                # The archive includes a binary in its Python wheel. Only use
                # the C adapter, toolchain wrappers and Py build instructions.
                files = [item for item in files if item.name.startswith((
                    "wasi-graphviz-0.1.7/native/", "wasi-graphviz-0.1.7/scripts/",
                ))]
            archive.extractall(dest, members=files, filter="data")


def compile_module(graphviz, wrapper, work):
    if subprocess.check_output(["zig", "version"]).strip() != b"0.14.1":
        raise RuntimeError("Expected Zig 0.14.1")
    root = work / "wasi-graphviz-0.1.7"
    unpack(wrapper, WRAPPER, work, wrapper=True)
    unpack(graphviz, GRAPHVIZ, root / "build/src")
    # Nix sandboxes have no /bin/bash. Keep the upstream Zig arguments intact.
    bash = shutil.which("bash")
    if not bash:
        raise RuntimeError("Missing bash")
    for script in (root / "native").glob("zig-*"):
        script.write_text(script.read_text().replace("#!/bin/bash", "#!" + bash, 1))
        script.chmod(0o755)
    os.environ.update(SOURCE_DATE_EPOCH="1", LC_ALL="C", PKG_CONFIG_PATH="",
                      PKG_CONFIG_LIBDIR=str(work / "no-host-libraries"),
                      GIT_CEILING_DIRECTORIES=str(work))
    sys.path.insert(0, str(root / "scripts"))
    import build_wasm as gv
    # The upstream build uses Pixi to find binaries. Supply the same tools
    # from PATH, then restrict parallelism and normalize __FILE__ strings.
    gv.pixi = lambda *args: list(args)
    gv.pixi_which = shutil.which
    gv.CMAKE_FLAGS += [f"-DCMAKE_C_FLAGS=-ffile-prefix-map={root}=/graphviz",
                       "-DBUILD_TESTING=OFF", "-DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY"]
    src = gv.graphviz_srcdir(gv.GRAPHVIZ_VERSION)
    gv.prepare_source(src)
    gv.configure(src, force=True)
    gv.run(["cmake", "--build", str(gv.CMAKE_BUILD_DIR), "--parallel", "2"])
    gv.compile_wrapper(src)
    gv.link_wasm()
    shutil.copyfile(gv.WASM_PATH, work / "graphviz.wasm")


if __name__ == "__main__":
    compile_module(*(Path(arg).resolve() for arg in sys.argv[1:]))
