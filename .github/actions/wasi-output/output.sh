#!/usr/bin/env bash
# Keep the two independent builders separate. Never import cached data into the Nix store.
set -euo pipefail
shopt -s inherit_errexit
pkg=$2
case "$pkg" in
  wasm-tools|c-tools|specialty|dot|cc|wcc|autoport.python.image.dynamic|autoport.python.wheelhouse|extension) ;;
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
  if [[ $pkg == extension ]]; then
    drv autoport.python.sideToolchain
    drv autoport.python.cpython
    sha256sum tests/fixtures/python-extension/{build.sh,hello.c}
  else
    drv "$pkg"
  fi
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
  if [[ $pkg == extension ]]; then
    pyext=$(build autoport.python.sideToolchain)
    cpython=$(build autoport.python.cpython)
    PYEXT="$pyext" CPYTHON="$cpython" tests/fixtures/python-extension/build.sh
    cp tests/fixtures/python-extension/hello.cpython-313-wasm32-wasi-threads.so "$out/"
  else
    src=$(build "$pkg")
    cp -RL "$src/." "$out/"
  fi
  echo "${KEY:?}" > "$dir/key"
  nix hash path "$out" > "$dir/hash"
fi
case "$pkg" in
  extension) cp "$out/hello.cpython-313-wasm32-wasi-threads.so" tests/fixtures/python-extension/ ;;
  autoport.python.image.dynamic) echo "PYTHON_DYNAMIC_IMAGE=$out" >> "$GITHUB_ENV" ;;
  autoport.python.wheelhouse) echo "PYTHON_WHEELHOUSE=$out" >> "$GITHUB_ENV" ;;
  *)
    (cd "$out" && sha256sum --check SHA256SUMS)
    if [[ $pkg == wasm-tools ]]; then cp -R "$out/interactive" interactive; fi
    mkdir -p commands
    shopt -s nullglob
    for file in "$out"/*.wasm "$out"/*.lib.zip; do
      test ! -e "commands/${file##*/}"
      cp "$file" commands/
    done
    ;;
esac
