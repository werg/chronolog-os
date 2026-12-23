#!/usr/bin/env bash
# Polling, background jobs and wait
work() { echo "work $1" > "out.$1"; return "$1"; }
pids=()
for n in 0 1 2; do work $n & pids+=($!); done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=$((failed+1)); done
echo "failed=$failed"
cat out.*
(sleep 0; echo late > late.txt) &
wait
for i in $(seq 1 5); do
  if [ -f late.txt ]; then echo "ready after $i"; break; fi
  sleep 1
done
{ echo out; echo err >&2; } > both.log 2>&1; sort both.log
