#!/usr/bin/env bash
# Options of the text tools
printf 'b 2\na 10\n  c 1\n' | sort -b; printf 'b 2\na 10\n  c 1\n' | sort -k2 -n; printf 'x  b\ny a\n' | sort -k2b
printf 'a:3\nb:1\n' | sort --field-separator=: --key=2 --reverse
printf 'x\nx\ny\n' > i; uniq i o; cat o; uniq --count i
printf 'a,b,c\nd\n' | cut --delimiter=, --fields=2,3; printf 'a,b,c\n' | cut -d, -f2 --complement
printf 'a,b,c\n' | cut -d, -f1,3 --output-delimiter=';'; printf 'a,b\nd\n' | cut -d, -f1 -s
printf 'a\n\nb\n' | nl -ba; seq --separator=, 3; printf 'a\nb\n' > f; tail -v -n1 f; head --lines 1 f; head -v < f
printf 'hello\n' | tr --delete l; printf 'aabb\n' | tr -s a-z
printf 'héllo wörld\nx\n' > f; wc -m f; wc -lwmc f; wc f f; cat -n f; cat f none f 2>/dev/null; echo $?
mkdir -p s/node_modules s/src; echo foo > s/node_modules/a.js; echo foo > s/src/b.js; echo foo > s/src/c.min.js
grep -rl foo s --exclude-dir=node_modules | sort; grep -rl --exclude='*.min.js' foo s | sort
grep --max-count=1 -n o s/src/b.js; grep -c --invert-match x s/src/b.js
printf 'a b\nc\n' | xargs --max-args=1 echo x; printf 'a\0b\0' | xargs --null -n1 echo; echo f | xargs sort --reverse
head -c 5 /dev/zero | wc -c
