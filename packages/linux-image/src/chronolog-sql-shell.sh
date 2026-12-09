#!/bin/bash
# The interactive `chronolog sql` shell: readline line editing and history, each statement run by
# the `chronolog` binary (which execs this script when `chronolog sql` gets no SQL on a terminal).
# Arguments are the sql options given, e.g. --db NAME or --json.
opts=("$@") mode=() where=db
for ((i = 0; i < ${#opts[@]}; i++)); do
  case "${opts[i]}" in
    -d | --db) where="db/${opts[i + 1]}" ;;
    --db=*) where="db/${opts[i]#--db=}" ;;
  esac
done
echo "chronolog sql: database $where of this machine's log. End statements with ';'; .help lists commands." >&2
histfile="${HOME:-/root}/.chronolog_sql_history"
set -o history
history -r "$histfile" 2>/dev/null
buffer=""
while true; do
  if [ -z "$buffer" ]; then prompt="sql> "; else prompt="...> "; fi
  IFS= read -r -e -p "$prompt" line || { echo >&2; exit 0; }
  if [ -n "$line" ]; then
    history -s -- "$line"
    printf '%s\n' "$line" >>"$histfile" 2>/dev/null
  fi
  if [ -z "$buffer" ] && [[ "$line" =~ ^[[:space:]]*\. ]]; then
    read -r -a words <<<"$line"
    case "${words[0]}" in
      .quit | .exit | .q) exit 0 ;;
      .mode)
        case "${words[1]}" in
          table | json | jsonl | csv | tsv | line) mode=(--mode "${words[1]}") ;;
          *) echo "modes: table json jsonl csv tsv line" >&2 ;;
        esac ;;
      .help)
        chronolog sql .help
        echo "Statements end with ';'. Reads print rows; each write commits as one signed operation." ;;
      *) chronolog sql "${opts[@]}" -- "${words[@]}" ;;
    esac
    continue
  fi
  buffer+="$line"$'\n'
  [[ "$buffer" =~ \;[[:space:]]*$ ]] || continue
  chronolog sql "${opts[@]}" "${mode[@]}" -v -- "$buffer"
  buffer=""
done
