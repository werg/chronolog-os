#!/usr/bin/env bash
# Here-documents with and without expansion
name="World"; version=1.2.3
cat > config.json <<EOF
{
  "name": "$name",
  "major": ${version%%.*},
  "path": "\$HOME",
  "sum": $((2 + 3)),
  "date": "$(echo today)"
}
EOF
cat config.json
cat <<'EOF' > run.sh
#!/bin/sh
echo "args: $# first: $1"
EOF
chmod +x run.sh
./run.sh "x y" z
if [ -x run.sh ]; then echo executable; fi
	cat <<-END
	indented $name
	END
