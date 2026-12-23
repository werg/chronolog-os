#!/usr/bin/env bash
# Option parsing with a while loop and shift
usage() { cat <<EOF
Usage: ${0##*/} [-v] [-o FILE] NAME...
EOF
}
run() {
  local verbose=0 out="" names=()
  while [ $# -gt 0 ]; do
    case "$1" in
      -v|--verbose) verbose=1; shift ;;
      -o|--output) out="$2"; shift 2 ;;
      --output=*) out="${1#*=}"; shift ;;
      -h|--help) usage; return 0 ;;
      --) shift; names+=("$@"); break ;;
      -*) echo "unknown option $1" >&2; return 2 ;;
      *) names+=("$1"); shift ;;
    esac
  done
  echo "verbose=$verbose out=${out:-none} names=${#names[@]}"
  for n in "${names[@]}"; do echo "- $n"; done
}
run -v --output=x.txt "a b" c -- -d
run -o y || echo "failed $?"
run --nope 2>/dev/null || echo "status $?"
run --help | sed 's/ .*//'
