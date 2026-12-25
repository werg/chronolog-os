# SPDX-License-Identifier: MIT
"""Pack a directory into a wheel (PEP 427), byte for byte the same on every build.

    python3 -I pywheel.py --name NAME --version V --tag TAG --root DIR --out DIR [--summary S]

DIR holds what installs into site-packages. Writes NAME-V.dist-info (METADATA, WHEEL, RECORD) into the
archive, with entries sorted and fixed timestamps and modes. For wheels no PEP 517 backend builds,
such as a C library shipped as a side module (scipy-openblas32).
"""
import argparse
import base64
import hashlib
import os
import re
import zipfile

EPOCH = (1980, 1, 1, 0, 0, 0)


def record_hash(data):
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()


def pack(name, version, tag, root, out, summary=""):
    dist = re.sub(r"[-_.]+", "_", name).lower()
    info = f"{dist}-{version}.dist-info"
    files, programs = [], set()
    for top, dirs, names in os.walk(root):
        dirs.sort()
        for n in sorted(names):
            path = os.path.join(top, n)
            files.append((os.path.relpath(path, root).replace(os.sep, "/"), open(path, "rb").read()))
            if os.access(path, os.X_OK):
                programs.add(files[-1][0])
    if any(rel.startswith(info + "/") for rel, _ in files):
        raise SystemExit(f"PYWHEEL_DIST_INFO:{info} is written here")
    metadata = f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\nSummary: {summary}\n".encode()
    pure = "true" if tag.endswith("-none-any") else "false"
    wheel = f"Wheel-Version: 1.0\nGenerator: chronolog-pywheel\nRoot-Is-Purelib: {pure}\nTag: {tag}\n".encode()
    files += [(f"{info}/METADATA", metadata), (f"{info}/WHEEL", wheel)]
    record = "".join(f"{rel},{record_hash(data)},{len(data)}\n" for rel, data in files) + f"{info}/RECORD,,\n"
    files.append((f"{info}/RECORD", record.encode()))
    os.makedirs(out, exist_ok=True)
    target = os.path.join(out, f"{dist}-{version}-{tag}.whl")
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for rel, data in files:
            entry = zipfile.ZipInfo(rel, EPOCH)
            entry.external_attr = (0o755 if rel in programs else 0o644) << 16
            entry.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(entry, data)
    return target


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    for opt in ("name", "version", "tag", "root", "out"):
        ap.add_argument("--" + opt, required=True)
    ap.add_argument("--summary", default="")
    a = ap.parse_args()
    print(pack(a.name, a.version, a.tag, a.root, a.out, a.summary))
