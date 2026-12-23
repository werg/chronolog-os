#!/usr/bin/env bash
# String checks
is_semver() { [[ $1 =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+)(-[a-z0-9.]+)?$ ]]; }
for v in 1.2.3 v10.0.1-rc.1 1.2 x; do
  if is_semver "$v"; then echo "$v: major ${BASH_REMATCH[1]} pre ${BASH_REMATCH[4]:-none}"; else echo "$v: no"; fi
done
s="Hello, World"
echo "${s,,} | ${s^^} | ${s#*, } | ${s:0:5}"
[[ $s == Hello* && $s != *Moon* ]] && echo match
if [ -n "$s" ] && [ "$s" != "" -a 3 -gt 2 ]; then echo both; fi
trimmed=$(echo "   padded text  " | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'); echo "[$trimmed]"
echo "a-b_c.d" | tr -cs 'a-z' '\n' | paste -sd+ -
echo "k1=v1;k2=v2" | tr ';' '\n' | while IFS== read -r k v; do echo "$k is $v"; done
[ "10" -gt "9" ] && [[ "10" < "9" ]] && echo "numbers and strings differ"
