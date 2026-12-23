#!/usr/bin/env bash
# Retry loops, until and arithmetic
attempt=0
max=5
flaky() { [ "$attempt" -ge 3 ]; }
until flaky; do
  attempt=$((attempt + 1))
  delay=$((2 ** attempt))
  echo "attempt $attempt of $max, wait ${delay}s"
  if (( attempt >= max )); then echo giving up; break; fi
done
total=0
for ((i = 1; i <= 10; i++)); do
  (( i % 2 )) && continue
  total=$((total + i))
done
echo "total=$total average=$((total / 5)) hex=$(printf '%x' 255) round=$(( (7 + 1) / 2 ))"
for i in 1 2 3; do
  for j in 1 2 3; do
    [ "$j" -gt "$i" ] && continue 2
    [ $((i * j)) -eq 6 ] && break 2
    printf '%d ' $((i * j))
  done
done
echo
