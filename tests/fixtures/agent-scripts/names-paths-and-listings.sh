#!/usr/bin/env bash
# Names, paths and listings
basename /a/b/c.txt .txt; basename -s .c a.c b.c; basename -a /x/y /z/w; basename /; basename .txt .txt; dirname /a/b /c d/e/ / a//b
f=$(mktemp ./foo.XXXXXX); echo "${f%.*}"; test -f "$f" && echo file; rm "$f"; mktemp aX 2>/dev/null; echo $?
t=$(mktemp -d -t abc.XXXX); echo "${t%.*}"; rmdir "$t"; t=$(mktemp -p .); test -f "$t" && rm "$t"
mkdir d; echo hi > d/f; echo x > .h
realpath -m d/../n/o | sed 's,.*/,,'; realpath d/none | sed 's,.*/,,'; realpath n/none 2>/dev/null; echo $?; readlink -e d/none; echo $?
ls -a; ls -A; ls -la d | wc -l; ls -l d/f | cut -d' ' -f1,2,5; ls -F; chmod +x d/f; ls -F d; ls --color=auto; ls -1r
printf '%01500d' 0 > big; ls -lh big | cut -d' ' -f5
echo '{"z":{"b":[1,2,{"c":"x"}]},"d e":true}' > j; jq .z.b[0] j; jq -r '.z.b[2].c' j; jq -c . j; jq '."d e"' j; jq .none j; jq . j
