#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Keep third-party notices with the command in both Core and OCI."""
from pathlib import Path
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent / "packages" / "specialty"


def add_notices(archive, tool):
    data = (ROOT / "notices" / f"{tool}.txt").read_bytes()
    info = zipfile.ZipInfo("THIRD_PARTY_NOTICES.txt", (1980, 1, 1, 0, 0, 0))
    info.create_system = 3
    info.external_attr = 0o100644 << 16
    archive.writestr(info, data)


def write_notices(directory, tool):
    with zipfile.ZipFile(directory / f"{tool}.lib.zip", "w") as archive:
        add_notices(archive, tool)


if __name__ == "__main__":
    if sys.argv[1:] != ["dot"]:
        raise SystemExit("Usage: package_notices.py dot")
    write_notices(ROOT / "artifacts", "dot")
