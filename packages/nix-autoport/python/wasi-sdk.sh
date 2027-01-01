#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# wasi-sdk.sh <folder>: the wasi-sdk that wasi-sdk.json pins, for the builds without Nix. A folder that has one is left alone.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) to=$1
[ ! -e "$to" ] || exit 0
{ read -r url; read -r hash; } < <(python3 -Ic 'import json, sys; s = json.load(open(sys.argv[1])); p = s[sys.argv[2] + "-linux"]; print(s["url"] + p["name"], p["sha256"], sep="\n")' "$here/wasi-sdk.json" "$(uname -m)")
# It gets its name only when it is whole
part=$(mktemp -d "$to.XXXXXX"); trap 'rm -rf "$part"' EXIT
curl -fsSL -o "$part/archive" "$url"
echo "$hash  $part/archive" | sha256sum -c --quiet -
mkdir "$part/sdk"; tar xzf "$part/archive" -C "$part/sdk" --strip-components 1
mv "$part/sdk" "$to"
