#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# check.sh <nodejs> <engine>: whether a build does as Node.js does, and whether its engine counts references right.
# <nodejs> has build/edge and data, <engine> is the patched QuickJS: `nix build .#nodejs` and `.#nodejs.program`, there engine/.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd) built=$1 engine=$2 out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
ours() { node "$here/../run.mts" "$built/build/edge" -m 2048 -f 300000000000 -p "node=$built/data" -p "t=$here" -- "/pkg/t/lib/$1.cjs" "${@:2}"; }
for test in lexical lookup detected-modules syntax-errors text stat; do ours "$test"; done
for seed in 1 2 3; do
  node "$here/random-programs.cjs" "$seed" 4000 > "$out/node.txt"
  ours random-programs "$seed" 4000 > "$out/ours.txt"
  diff "$out/node.txt" "$out/ours.txt"
done
"$here/memory/check.sh" "$engine" "$out/memory" 4 60
