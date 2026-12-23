#!/usr/bin/env bash
# Word splitting as a list variable
list="alpha beta
gamma"
opts="-n 2"
empty=
for w in $list $empty; do echo "[$w]"; done
printf '%s\n' $list | head $opts
count() { echo $#; }
count $list; count "$list"; count $empty; count "$empty"; count "$@" $(echo 1 2 3)
IFS=:; for dir in /bin:/usr/bin::/sbin; do echo "$dir"; done
p="/bin:/usr/bin::/sbin"; for dir in $p; do echo "<$dir>"; done
unset IFS
star='*.none'; echo $star
eval "set -- 'x y' z"; count "$@"; echo "$*"; echo "${@: -1}"
