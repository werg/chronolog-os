#!/bin/sh
# The sandbox's compiler with the flags a Nix build passes in its environment
flags=${NIX_CFLAGS_COMPILE-}
case " $* " in
  *" -c "*|*" -S "*|*" -E "*|*" -M "*|*" -MM "*|*" --version "*|*" -v "*) exec /bin/@PROGRAM@ $flags "$@" ;;
esac
exec /bin/@PROGRAM@ $flags "$@" ${NIX_CFLAGS_LINK-} ${NIX_LDFLAGS-}
