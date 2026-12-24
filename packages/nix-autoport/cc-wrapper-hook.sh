# SPDX-License-Identifier: MIT
# Sourced by the cross compiler's wrapper: edits `params`, the arguments of one compiler call.
# -pthread would ask for shared memory and atomics, which no runtime profile has. Without it the
# program links wasi-libc's single-threaded pthreads.
chronologParams=()
for p in "${params[@]}"; do
  case "$p" in
    -pthread | -pthreads | -mthreads) ;;
    *) chronologParams+=("$p") ;;
  esac
done
params=(${chronologParams[@]+"${chronologParams[@]}"})
# __FILE__ would name the directory of this build, which is /build only in Nix's sandbox
if [ -n "${NIX_BUILD_TOP-}" ]; then params+=("-ffile-prefix-map=$NIX_BUILD_TOP=/build"); fi
