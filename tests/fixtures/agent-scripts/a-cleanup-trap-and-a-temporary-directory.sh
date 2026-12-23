#!/usr/bin/env bash
# A cleanup trap and a temporary directory
set -eu
tmp=$(mktemp -d)
cleanup() {
  status=$?
  rm -rf "$tmp"
  echo "cleanup $status"
}
trap cleanup EXIT
echo data > "$tmp/file"
[ -s "$tmp/file" ] && echo written
if ! grep -q missing "$tmp/file"; then
  echo "not found"
fi
false
echo "not reached"
