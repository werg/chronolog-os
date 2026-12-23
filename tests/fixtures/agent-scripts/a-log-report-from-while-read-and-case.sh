#!/usr/bin/env bash
# A log report from while read and case
cat > app.log <<'EOF'
2026-01-02 10:00:01 INFO  start pid=12
2026-01-02 10:00:02 WARN  slow query ms=1200
2026-01-02 10:00:03 ERROR failed: disk full
2026-01-02 10:00:04 INFO  retry
2026-01-02 10:00:05 ERROR failed: timeout
EOF
errors=0 warnings=0 other=0
while read -r day time level message; do
  case "$level" in
    ERROR) errors=$((errors+1)); echo "$time $message" ;;
    WARN*) : $((warnings += 1)) ;;
    INFO|DEBUG) other=$((other+1)) ;;
    *) echo "unknown: $level" >&2; exit 1 ;;
  esac
done < app.log
echo "errors=$errors warnings=$warnings other=$other"
grep -c ERROR app.log
awk '$3 == "ERROR" {n++} END {print n " errors in " NR " lines"}' app.log
sort -k3,3 -s app.log | cut -d' ' -f3 | uniq -c | sort -rn | awk '{print $2, $1}'
