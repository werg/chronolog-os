#!/bin/bash
# check.sh <quickjs, patched> <work folder> <seeds> <programs of each>: the engine built for this machine with gcc's memory checker, over random programs. It collects
# garbage at every allocation, and its own assertions find a reference counted wrong. Needs gcc and Node. Ends with 1 if a program ends badly.
set -eu; HERE=$(cd "$(dirname "$0")" && pwd); Q=$1; rm -rf "$2"; mkdir -p "$2"; cp "$Q"/*.[ch] "$HERE/main.c" "$2/"; cd "$2"
sed 's/^    force_gc = true;/    force_gc = want_gc;/' quickjs.c > engine.c; grep -q want_gc engine.c
gcc -g -O1 -fsanitize=address -fno-omit-frame-pointer -w -D_GNU_SOURCE '-DENGINE="engine.c"' -o run main.c libregexp.c libunicode.c dtoa.c -lm -lpthread
export ASAN_OPTIONS=detect_leaks=0; ulimit -c 0
for seed in $(seq "$3"); do node "$HERE/programs.cjs" "$seed" "$4" "p.$seed"; done
seq "$3" | xargs -P "${J:-4}" -I{} sh -c './run p.{} > out.{} 2>&1'
cat out.* | awk '/programs/ { all += $1; bad += $3 } END { print all, "programs,", bad, "ended badly"; exit all == 0 || bad > 0 }' || { ls err.* 2> /dev/null | head -300 | while read -r f; do grep -h -m1 'Assertion\|SUMMARY\|throws' "$f"; done | sort | uniq -c | sort -rn | head -8; exit 1; }
