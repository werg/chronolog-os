#!/usr/bin/env bash
# Getopts in a function
parse() {
  local OPTIND=1 opt level=1 file=""
  while getopts ":l:f:q" opt; do
    case $opt in
      l) level=$OPTARG ;;
      f) file=$OPTARG ;;
      q) level=0 ;;
      :) echo "-$OPTARG needs a value"; return 1 ;;
      \?) echo "bad option -$OPTARG"; return 1 ;;
    esac
  done
  shift $((OPTIND - 1))
  echo "level=$level file=$file rest=$*"
}
parse -l 3 -f "my file" one two
parse -q x
parse -z || echo "status $?"
parse -l || echo "status $?"
