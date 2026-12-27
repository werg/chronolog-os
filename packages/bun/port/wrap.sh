#!/bin/sh
# RUSTC_WRAPPER: Bun's own crates, built for the target, take their Unix paths. rustc does not support setting a
# built-in cfg (the toolchain is pinned); the standard library and the other crates see what rustc says.
rustc=$1; shift
case "$CARGO_MANIFEST_DIR" in
  "$BUN_PORT"/src/*) case " $* " in *" --target "*) exec "$rustc" "$@" --cfg unix --cfg 'target_family="unix"' -Aexplicit_builtin_cfgs_in_flags ;; esac ;;
esac
exec "$rustc" "$@"
