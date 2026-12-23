#!/usr/bin/env bash
# A table from csv
cat > people.csv <<'EOF'
name,age,city
Ann,31,Oslo
Bob,25,Rome
Cy,44,Oslo
EOF
tail -n +2 people.csv | while IFS=, read -r name age city; do
  printf '%-5s|%3d|%s\n' "$name" "$age" "$city"
done
tail -n +2 people.csv | cut -d, -f3 | sort | uniq -c | sort -rn | while read -r n city; do echo "$city $n"; done
awk -F, 'NR > 1 { sum += $2; if ($2 > max) { max = $2; who = $1 } } END { printf "avg %.1f, oldest %s\n", sum/(NR-1), who }' people.csv
sort -t, -k2,2n people.csv | tail -n 3 | cut -d, -f1 | paste -sd' ' -
cities=$(tail -n +2 people.csv | cut -d, -f3 | sort -u | tr '\n' ' ')
echo "cities: ${cities% }"
