#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Build the guest compiler driver and extract pinned YoWASP clang/LLD + sysroot."""
import argparse
import hashlib
import io
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

from package_notices import add_notices, write_notices

ROOT = Path(__file__).resolve().parent.parent
PACKAGE = ROOT / "packages" / "specialty"
URL = "https://registry.npmjs.org/@yowasp/clang/-/clang-22.0.0-git20695-13.tgz"
SHA256 = "1fb5582be2ef27b0d2452ea5972b59bbc64b6cbbf99c33c4ac3510c60f3f56d6"


def sysroot(archive: bytes, dest: Path):
    # No host paths, permissions, timestamps or platform-specific resource files.
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as resources, \
            zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as output:
        add_notices(output, "llvm")
        names = set()
        for item in sorted(resources, key=lambda entry: entry.name):
            if item.isdir():
                continue
            if not item.isfile() or item.name in names or item.name.startswith("/") or \
                    ".." in item.name.split("/") or "\\" in item.name:
                raise ValueError(f"Invalid sysroot file {item.name}")
            names.add(item.name)
            if not item.name.startswith(("include/", "lib/")):
                continue
            info = zipfile.ZipInfo(item.name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            output.writestr(info, resources.extractfile(item).read(), zipfile.ZIP_DEFLATED, 9)


def build():
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, help="Local copy of the pinned YoWASP npm archive")
    parser.add_argument("--output", type=Path, default=PACKAGE / "artifacts")
    args = parser.parse_args()
    zig = os.environ.get("ZIG", "zig")
    if subprocess.check_output([zig, "version"]).strip() != b"0.14.1":
        raise RuntimeError("Expected Zig 0.14.1")
    if args.archive:
        archive = args.archive.read_bytes()
    else:
        with urllib.request.urlopen(URL, timeout=120) as response:
            archive = response.read(32 * 1024 * 1024)
    if hashlib.sha256(archive).hexdigest() != SHA256:
        raise ValueError("YoWASP archive digest mismatch")
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output) as scratch:
        work = Path(scratch)
        subprocess.run([zig, "build-exe", "-target", "wasm32-wasi", "-O", "ReleaseSmall",
                        "-fstrip", f"-femit-bin={work / 'cc.wasm'}", PACKAGE / "cc/main.zig"],
                       check=True, env={**os.environ, "SOURCE_DATE_EPOCH": "1"})
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as package:
            # Only the WASI preview 1 executable. The JS bundle and component
            # wrappers would create a second host environment in the guest.
            (work / "llvm.wasm").write_bytes(package.extractfile("package/gen/llvm.core.wasm").read())
            sysroot(package.extractfile("package/gen/llvm-resources.tar").read(), work / "cc.lib.zip")
        write_notices(work, "llvm")
        for file in ("cc.wasm", "llvm.wasm", "cc.lib.zip", "llvm.lib.zip"):
            (work / file).replace(args.output / file)
            print(hashlib.sha256((args.output / file).read_bytes()).hexdigest(), file, sep="  ")


if __name__ == "__main__":
    build()
