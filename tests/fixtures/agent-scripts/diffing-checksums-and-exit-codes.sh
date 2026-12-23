#!/usr/bin/env bash
# Diffing, checksums and exit codes
printf 'a\nb\nc\n' > old; printf 'a\nB\nc\nd\n' > new
if diff -q old new >/dev/null; then echo same; else echo "differ ($?)"; fi
cmp -s old old && echo identical
diff -u old new | grep '^[+-][^+-]'
sha256sum old | cut -c1-12
[ "$(sha256sum < old | cut -d' ' -f1)" = "$(sha256sum old | awk '{print $1}')" ] && echo "same sum"
comm -12 <(sort old) <(sort new) | xargs echo common:
wc -l old new | awk 'END {print $1}'
test -f nothere; echo $?
seq 1 100 | xargs -n 25 echo | wc -l | tr -d ' '
echo "$(date -u -d @86400 +%F) $(basename "$(pwd)" | wc -l | tr -d ' ')"
