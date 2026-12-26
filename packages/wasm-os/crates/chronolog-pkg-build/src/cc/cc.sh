#!/bin/sh
# The sandbox's compiler with the flags a Nix build passes in its environment. A recipe is one for
# Linux, and much of its source asks only whether it is on a Unix before it includes <unistd.h>.
flags="-D__unix__=1 ${NIX_CFLAGS_COMPILE-}"
# gnulib stops with an error where it does not know how a locale tells its name; it is as in musl on Linux
case " $* " in *getlocalename_l-unsafe.c*) flags="$flags -D__linux__=1" ;; esac
case " $* " in
  *" -c "*|*" -S "*|*" -E "*|*" -M "*|*" -MM "*|*" --version "*|*" -v "*) exec /bin/@PROGRAM@ $flags "$@" ;;
esac
exec /bin/@PROGRAM@ $flags "$@" ${NIX_CFLAGS_LINK-} ${NIX_LDFLAGS-}
