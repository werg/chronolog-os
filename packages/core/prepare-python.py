"""Build the pinned pure Python trees without executing setup.py or wheel code."""
import hashlib
import importlib.util as util
import io
import json
import marshal
from pathlib import Path
import struct
import sys
import tarfile
import zipfile


def members(name, pin, data):
    if hashlib.sha256(data).hexdigest() != pin["sha256"]:
        raise ValueError(f"incorrect SHA-256 for {name}")
    if pin["url"].endswith(".whl"):
        with zipfile.ZipFile(io.BytesIO(data)) as source:
            metadata = [f for f in source.namelist() if f.endswith(".dist-info/WHEEL")]
            if len(metadata) != 1 or b"Root-Is-Purelib: true" not in source.read(metadata[0]).splitlines():
                raise ValueError(f"expected a pure wheel for {name}")
            for f in source.infolist():
                if not f.is_dir():
                    yield f.filename, source.read(f)
        return
    # PyYAML and MarkupSafe publish platform-specific wheels. Select only their
    # pure fallback modules and licenses from the corresponding source releases.
    base = {"pyyaml": "lib/yaml/", "markupsafe": "src/markupsafe/"}[name]
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as source:
        for entry in source:
            if not entry.isfile():
                continue
            rel = entry.name.removeprefix(name + "-" + pin["version"] + "/")
            if rel.startswith(base) and rel.endswith(".py"):
                yield rel.split("/", 1)[1], source.extractfile(entry).read()
            elif rel in ("LICENSE", "LICENSE.txt"):
                yield rel, source.extractfile(entry).read()


def build(name, pin, data, dest):
    files = {}
    for path, content in members(name, pin, data):
        if (path in files or "\\" in path or any(p in ("", ".", "..") for p in path.split("/"))
                or path.lower().endswith((".so", ".dylib", ".dll", ".pyd", ".pyc"))):
            raise ValueError(f"unexpected wheel member {path}")
        if path == "sympy/external/gmpy.py":
            # CPython WASI omits _ctypes. SymPy only needs sizeof(long)
            # here, available through the standard native struct layout.
            if content.count(b"sizeof(c_long)") != 1:
                raise ValueError("review the pinned SymPy ABI probe")
            content = content.replace(b"from ctypes import c_long, sizeof", b"from struct import calcsize")
            content = content.replace(b"sizeof(c_long)", b"calcsize('@l')")
        files[path] = content
        if path.endswith(".py") and "tests" not in path.split("/") and not path.split("/")[-1].startswith("test_"):
            code = compile(content, f"/pkg/{name}/lib/{path}", "exec", dont_inherit=True)
            header = util.MAGIC_NUMBER + struct.pack("<I", 1) + util.source_hash(content)
            files[util.cache_from_source(path)] = header + marshal.dumps(code)
    if not any(f.endswith(".py") for f in files):
        raise ValueError(f"no Python libraries in {name}")
    with zipfile.ZipFile(dest, "w") as result:
        for path, content in sorted(files.items()):
            result.writestr(zipfile.ZipInfo(path), content, compress_type=zipfile.ZIP_DEFLATED)


if __name__ == "__main__":
    if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 13):
        raise SystemExit("Use CPython 3.13 to build stdlib-compatible bytecode")
    src, out = map(Path, sys.argv[1:])
    out.mkdir(parents=True, exist_ok=True)
    sources = json.loads(Path(__file__).with_name("python-sources.json").read_text())
    for name, pin in sources.items():
        archive = src / pin["url"].split("/")[-1]
        build(name, pin, archive.read_bytes(), out / f"{name}.lib.zip")
