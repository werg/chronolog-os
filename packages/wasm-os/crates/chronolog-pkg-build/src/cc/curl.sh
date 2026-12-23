#!/bin/sh
# curl for a build that fetches: it has the files that were downloaded for this build, each by the
# SHA-256 of its address, and writes down the address of any other.
head= output= url=
while [ $# -gt 0 ]; do
  case $1 in
    -V|--version) echo 'curl 8.0.0 (downloads of pkg build)'; exit 0 ;;
    -I|--head) head=1 ;;
    -o|--output) output=$2; shift ;;
    *://*) url=$1 ;;
  esac
  shift
done
[ -n "$url" ] || { echo 'curl: no address given' >&2; exit 2; }
key=$(printf %s "$url" | sha256sum)
file=@DOWNLOADS@/${key%% *}
if [ -f "$file" ]; then
  if [ -n "$head" ]; then printf 200; exit 0; fi
  exec cat "$file" > "${output:-/dev/stdout}"
fi
printf '%s\n' "$url" >> @WANTED@
[ -z "$head" ] || printf 404
echo "curl: $url is not downloaded" >&2
exit 22
