#!/usr/bin/env bash
# Arrays and joining
files=(a.txt "b c.txt" d.md)
files+=(e.md)
echo "${#files[@]} files, last ${files[-1]}, first ${files[0]}"
for i in "${!files[@]}"; do printf '%s:%s\n' "$i" "${files[$i]}"; done
md=()
for f in "${files[@]}"; do [[ $f == *.md ]] && md+=("$f"); done
(IFS=,; echo "${md[*]}")
IFS=, read -ra parts <<< "x,y z,w"
printf '<%s>' "${parts[@]}"; echo
mapfile -t lines < <(printf 'first\nsecond line\n')
echo "${lines[1]} ${#lines[@]}"
words=$(echo one two three); set -- $words; echo "$# $3 $1"
unset 'files[1]'; echo "${#files[@]} ${files[*]}"
