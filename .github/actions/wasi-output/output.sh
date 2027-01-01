#!/usr/bin/env bash
# Keep the two independent builders separate. Never import cached data into the Nix store.
set -euo pipefail
shopt -s inherit_errexit
pkg=$2
case "$pkg" in
  wasm-tools|c-tools|specialty|dot|wcc) ;;
  *) exit 2 ;;
esac
drv() {
  local path
  path=$(nix eval --raw --no-write-lock-file ".#$1.drvPath")
  [[ $path == /nix/store/*.drv ]]
  echo "$path"
}
build() {
  nix build --no-write-lock-file --print-out-paths --no-link --max-jobs 1 --cores 2 --print-build-logs ".#$1"
}
inputs() {
  sha256sum .github/actions/wasi-output/output.sh
  drv "$pkg"
}
if [[ $1 == key ]]; then
  digest=$(inputs | sha256sum)
  echo "wasi-${WASI_RUNNER:?}-$pkg-${digest%% *}"
  exit
fi
[[ $1 == prepare ]]
dir="${RUNNER_TEMP:?}/wasi/$pkg"
out=$dir/output
if [[ ${HIT:-} == true ]]; then
  test "$(cat "$dir/key")" = "${KEY:?}"
  actual=$(nix hash path "$out")
  test "$actual" = "$(cat "$dir/hash")"
  echo "Reusing $KEY"
else
  # A non-exact cache restore must never contribute any files to a build.
  rm -rf "$dir"
  mkdir -p "$out"
  src=$(build "$pkg")
  cp -RL "$src/." "$out/"
  echo "${KEY:?}" > "$dir/key"
  nix hash path "$out" > "$dir/hash"
fi
(cd "$out" && sha256sum --check SHA256SUMS)
if [[ $pkg == wasm-tools ]]; then cp -R "$out/interactive" interactive; fi
mkdir -p commands
shopt -s nullglob
for file in "$out"/*.wasm "$out"/*.lib.zip; do
  test ! -e "commands/${file##*/}"
  cp "$file" commands/
done
