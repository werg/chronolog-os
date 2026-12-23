#!/usr/bin/env bash
# Strict mode and expected failures
set -euo pipefail
must_fail() { if "$@"; then echo "unexpected"; else echo "failed as expected: $?"; fi; }
must_fail grep x /dev/null
must_fail sh -c 'exit 7'
value=$(printf 'a\nb\n' | grep c || true)
echo "value='${value}'"
rc=0; (exit 5) || rc=$?; echo "rc=$rc"
output=$(cat nofile 2>&1) || echo "cat failed"
echo "${UNSET_VAR:-fallback}"
false | true || echo "pipefail works"
( set +e; false; echo "subshell goes on" )
printf 'one\n' | while read -r l; do echo "got $l"; done
echo "$UNSET_VAR"
echo "not reached"
