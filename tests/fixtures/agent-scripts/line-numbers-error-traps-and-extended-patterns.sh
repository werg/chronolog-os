#!/usr/bin/env bash
# A build script's helpers: where it failed, what it logs, which files it takes
set -Eeuo pipefail
shopt -s extglob nullglob

on_error() {
  local status=$?
  echo "error: line ${BASH_LINENO[0]}: '$1' ended with $status" | tee -a log
}
trap 'on_error "$BASH_COMMAND_NAME"' ERR
trap 'echo "removed $(ls tmp.d | wc -l) files"; rm -rf tmp.d' EXIT

die() { echo "${BASH_SOURCE[1]##*/}:${BASH_LINENO[0]}: $*" >&2; return 1; }

mkdir -p tmp.d src
touch src/{main,util}.c src/util.h src/notes.txt src/old.bak
SECONDS=0

for file in src/!(*.bak|*.txt); do
  case ${file##*/} in
    @(main|test)*.c) echo "$LINENO: program $file" ;;
    *.@(c|h))        echo "$LINENO: part ${file%.@(c|h)}" ;;
  esac
done

BASH_COMMAND_NAME='nothing'
{ echo compiling; echo "warning: unused" >&2; } |& sed 's/^/[cc] /' | tee -a log
die "no such target" 2>&1 || echo "went on"

exec 3<> state
echo "step 1" >&3
exec 3>&-
source /dev/stdin <<< "$(sed 's/ /=/' state)"
[ -v step ] && echo "step is $step"

printf -v stamp '%(%Y-%m-%d)T' 0
echo "stamp $stamp, took $((SECONDS / 60)) minutes"
RANDOM=7; first=$RANDOM; RANDOM=7
[[ $first == "$RANDOM" && $first == +([0-9]) ]] && echo "same number"

if time -p grep -c cc log; then echo timed; fi 2> /dev/null
BASH_COMMAND_NAME='grep'
grep nothing log
echo "never here"
