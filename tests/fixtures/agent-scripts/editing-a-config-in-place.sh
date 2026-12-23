#!/usr/bin/env bash
# Editing a config in place
cat > .env <<EOF
# settings
HOST=localhost
PORT=3000

DEBUG=false
EOF
set_key() {
  local key=$1 value=$2
  if grep -q "^${key}=" .env; then
    sed -i "s|^${key}=.*|${key}=${value}|" .env
  else
    echo "${key}=${value}" >> .env
  fi
}
set_key PORT 8080
set_key URL "http://x/y?z=1"
sed -i -e '/^#/d' -e '/^$/d' .env
cat .env
while IFS='=' read -r k v; do
  [ -z "$k" ] && continue
  export "$k=$v"
done < .env
echo "$HOST:$PORT $URL"
awk -F= '{printf "%-6s = %s\n", $1, $2}' .env | head -n 2
sed -n '/^PORT/,$p' .env | tail -n +2
