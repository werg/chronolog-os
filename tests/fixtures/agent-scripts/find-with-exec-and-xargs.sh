#!/usr/bin/env bash
# Find with exec and xargs
mkdir -p proj/src/deep proj/node_modules/x proj/docs
echo 'TODO one' > proj/src/a.ts
printf 'x\nTODO two\nTODO three\n' > "proj/src/deep/b c.ts"
echo 'TODO skip' > proj/node_modules/x/i.ts
echo 'text' > proj/docs/readme.md
find proj -name node_modules -prune -o -type f -name '*.ts' -print | sort
find proj -path '*/node_modules' -prune -o -type f -print0 | sort -z | xargs -0 grep -c TODO
find proj/src -type f -exec grep -l two {} \;
find proj -type d -empty
find proj -type f -name '*.md' -exec sh -c 'for f; do echo "md: ${f##*/}"; done' _ {} +
grep -rn TODO proj --include='*.ts' | grep -v node_modules | sort | sed 's/:TODO/ =>/'
find proj/docs -type f -delete; ls -A proj/docs | wc -l | tr -d ' '
