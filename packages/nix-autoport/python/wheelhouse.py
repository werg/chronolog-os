# SPDX-License-Identifier: MIT
"""The preinstalled wheelhouse: every wheel pip may install offline on our CPython, with a flat
directory for --find-links and a PEP 503 index (with PEP 658 metadata files) for --index-url.

    python3 -I wheelhouse.py --out DIR WHEEL_OR_DIR ...

Writes DIR/<wheel files>, DIR/<wheel>.metadata, DIR/simple/index.html,
DIR/simple/<project>/index.html and DIR/wheelhouse.json. A wheel must install on the guest (its
tags are among the guest's: cp313, wasi_0_0_0_wasm32) and every requirement it declares for the
guest must be met by another wheel here, so a resolve needs nothing else. Output bytes depend only
on the input wheels.
"""
import argparse
import hashlib
import html
import json
import os
import shutil
import sys
import zipfile
from email.parser import Parser

from packaging.requirements import Requirement
from packaging.tags import compatible_tags, cpython_tags
from packaging.utils import canonicalize_name, parse_wheel_filename

FORMAT = "chronolog-wheelhouse/v1"
PLATFORM = "wasi_0_0_0_wasm32"
# packaging.markers.default_environment() on the guest (checked on the WASI build).
GUEST = {
    "implementation_name": "cpython", "implementation_version": "3.13.18", "os_name": "posix",
    "platform_machine": "wasm32", "platform_release": "0.0.0", "platform_system": "wasi",
    "platform_version": "0.0.0", "python_full_version": "3.13.18", "platform_python_implementation": "CPython",
    "python_version": "3.13", "sys_platform": "wasi",
}
GUEST_TAGS = set(cpython_tags((3, 13), abis=["cp313"], platforms=[PLATFORM])) | set(
    compatible_tags((3, 13), interpreter="cp313", platforms=[PLATFORM]))


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def metadata(path):
    """The METADATA bytes of a wheel."""
    with zipfile.ZipFile(path) as z:
        names = [n for n in z.namelist() if n.count("/") == 1 and n.endswith(".dist-info/METADATA")]
        if len(names) != 1:
            raise SystemExit(f"WHEELHOUSE_METADATA:{os.path.basename(path)}")
        return z.read(names[0])


def requirements(meta_bytes):
    """Requirements that apply on the guest, with no extra selected."""
    meta = Parser().parsestr(meta_bytes.decode("utf-8"))
    out = []
    for line in meta.get_all("Requires-Dist") or []:
        req = Requirement(line)
        if req.marker is not None and not req.marker.evaluate({**GUEST, "extra": ""}):
            continue
        out.append(req)
    return meta, out


def build(inputs, out):
    files = []
    for item in inputs:
        if os.path.isdir(item):
            files += [os.path.join(item, n) for n in sorted(os.listdir(item)) if n.endswith(".whl")]
        else:
            files.append(item)
    wheels = {}
    for path in files:
        name, version, _build, tags = parse_wheel_filename(os.path.basename(path))
        if not tags & GUEST_TAGS:
            raise SystemExit(f"WHEELHOUSE_TAG:{os.path.basename(path)} does not install on cp313 {PLATFORM}")
        if name in wheels:
            raise SystemExit(f"WHEELHOUSE_DUPLICATE:{name}")
        meta_bytes = metadata(path)
        meta, reqs = requirements(meta_bytes)
        wheels[name] = {"path": path, "name": name, "version": version, "tags": sorted(str(t) for t in tags),
                        "meta": meta, "metaBytes": meta_bytes, "requires": reqs}
    missing = []
    for w in wheels.values():
        for req in w["requires"]:
            dep = wheels.get(canonicalize_name(req.name))
            if dep is None or not req.specifier.contains(dep["version"], prereleases=True):
                missing.append(f"{w['name']} needs {req}")
    if missing:
        raise SystemExit("WHEELHOUSE_UNMET:\n  " + "\n  ".join(missing))

    os.makedirs(os.path.join(out, "simple"), exist_ok=True)
    manifest = []
    for name in sorted(wheels):
        w = wheels[name]
        file = os.path.basename(w["path"])
        shutil.copyfile(w["path"], os.path.join(out, file))
        with open(os.path.join(out, file + ".metadata"), "wb") as f:
            f.write(w["metaBytes"])
        digest, meta_digest = sha256(w["path"]), hashlib.sha256(w["metaBytes"]).hexdigest()
        requires_python = w["meta"].get("Requires-Python")
        entry = {"name": str(name), "version": str(w["version"]), "file": file, "sha256": digest,
                 "bytes": os.path.getsize(w["path"]), "tags": w["tags"],
                 "requires": [str(r) for r in w["requires"]], "metadataSha256": meta_digest}
        if requires_python:
            entry["requiresPython"] = requires_python
        manifest.append(entry)
        attrs = f' data-dist-info-metadata="sha256={meta_digest}" data-core-metadata="sha256={meta_digest}"'
        if requires_python:
            attrs += f' data-requires-python="{html.escape(requires_python)}"'
        project = os.path.join(out, "simple", str(name))
        os.makedirs(project, exist_ok=True)
        with open(os.path.join(project, "index.html"), "w") as f:
            f.write(f"<!DOCTYPE html>\n<html><body>\n<a href=\"../../{file}#sha256={digest}\"{attrs}>{file}</a>\n</body></html>\n")
    with open(os.path.join(out, "simple", "index.html"), "w") as f:
        f.write("<!DOCTYPE html>\n<html><body>\n" + "".join(f'<a href="{n}/">{n}</a>\n' for n in sorted(wheels)) + "</body></html>\n")
    doc = {"format": FORMAT, "python": "3.13", "platform": PLATFORM, "wheels": manifest,
           "bytes": sum(w["bytes"] for w in manifest)}
    with open(os.path.join(out, "wheelhouse.json"), "w") as f:
        f.write(json.dumps(doc, indent=1, sort_keys=True) + "\n")
    return doc


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("inputs", nargs="+")
    a = ap.parse_args()
    doc = build(a.inputs, a.out)
    for w in doc["wheels"]:
        print(f"{w['file']}: {w['bytes']} bytes")
    print(f"wheelhouse: {len(doc['wheels'])} wheels, {doc['bytes']} bytes", file=sys.stderr)
