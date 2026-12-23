#!/usr/bin/env bash
# A generated script, its status and its output
mkdir -p bin
cat > bin/check <<'EOF'
#!/usr/bin/env bash
set -e
for arg in "$@"; do
  case $arg in
    ok*) echo "pass $arg" ;;
    *) echo "fail $arg" >&2; exit 3 ;;
  esac
done
EOF
bin/check ok1 2>/dev/null; echo "before chmod: $?"
chmod 755 bin/check
bin/check ok1 ok2; echo "status $?"
out=$(bin/check ok1 bad ok2 2>&1); echo "status $?"; echo "$out"
if bin/check bad 2>err.txt; then echo no; else echo "stderr: $(cat err.txt)"; fi
PATH="$PWD/bin:$PATH"; export PATH
chmod a-x bin/check; [ -x bin/check ] || echo "no longer executable"
