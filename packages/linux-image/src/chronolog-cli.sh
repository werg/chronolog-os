#!/bin/bash
# chronolog: Chronolog from inside Linux. The log's SQL database, topic queries, signing, effects.
#
# Talks to the control files the host serves at /mnt/chronolog (CHRONOLOG_MOUNT moves the mount):
# write one JSON request to an open file, read the answer from the same file. Plain bash + jq so a
# command costs well under a second even in an emulated guest; for programs there is the
# `chronolog` Python module (import chronolog).

set -o pipefail
MOUNT="${CHRONOLOG_MOUNT:-/mnt}"
BASE="$MOUNT/chronolog"

usage() {
  cat <<'EOF'
usage: chronolog COMMAND [ARGS]

  sql [OPTIONS] [SQL [PARAM...]]  run SQL against this machine's log database (see: chronolog sql -h)
  query TOPIC [JSON]              query any topic of the log, e.g. chronolog query vfs '{"query":"stat","arguments":{"path":"/"}}'
  intent                          the log, intent and state root this machine runs in
  utc                             the host's UTC clock
  sync-clock                      set the guest clock from the host's
  who                             interactive sessions on this machine
  sign MESSAGE [PURPOSE]          have the host sign MESSAGE (keys never enter the VM)
  effect DESTINATION [JSON]       release an external effect from the last settled write
EOF
}

sql_usage() {
  cat <<'EOF'
usage: chronolog sql [OPTIONS] [SQL [PARAM...]]

Runs SQL against the log's database: SQLite whose every committed transaction is a signed
Chronolog operation. Reads print rows; anything else commits atomically. A write that would fail
is refused before it reaches the log.

  chronolog sql 'CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, done INT DEFAULT 0)'
  chronolog sql 'INSERT INTO tasks (id, title) VALUES (?, ?)' t1 'boot linux'
  chronolog sql 'SELECT * FROM tasks WHERE done = ?' 0
  chronolog sql --json 'SELECT * FROM tasks' | jq '.[].title'
  chronolog sql < migration.sql      a script on stdin commits as ONE transaction
  chronolog sql                      interactive shell (.help inside)
  chronolog sql .tables | .schema [TABLE]

PARAMs bind to ? in order. Numbers are sent as numbers (except ones with leading zeros, like
007); everything else is text.

options:
  -d, --db NAME      use the log's db/NAME database instead of db
  --json --jsonl --csv --tsv --line
                     output format for rows (default: an aligned table)
  -n, --dry-run      check a write without committing it
  -v, --verbose      print the operation id of each write
  -h, --help         this help
EOF
}

fail() { # CODE MESSAGE
  echo "Error: $2 [$1]" >&2
  exit 1
}

control() { # FILE: the path of a control file, or fail when the share is not mounted
  [ -e "$BASE/$1" ] || fail chronolog:unavailable "$BASE/$1 is missing: is the Chronolog 9P share mounted at $MOUNT?"
  printf '%s' "$BASE/$1"
}

rpc_json() { # FILE REQUEST: print the JSON answer, or fail with its error
  local path answer
  path=$(control "$1") || exit 1
  exec 3<>"$path" || exit 1
  printf '%s' "$2" >&3
  answer=$(cat <&3)
  exec 3<&-
  if [ "$(jq -r '.ok' <<<"$answer" 2>/dev/null)" != true ]; then
    fail "$(jq -r '.code // "chronolog:error"' <<<"$answer" 2>/dev/null)" "$(jq -r '.error // .reason // "request failed"' <<<"$answer" 2>/dev/null || printf '%s' "$answer")"
  fi
  printf '%s\n' "$answer"
}

# --- sql -------------------------------------------------------------------------------------

SQL_DB=""
SQL_FORMAT=table
SQL_DRY=false
SQL_VERBOSE=0

sql_request() { # SQL [PARAM...]: the JSON request for /chronolog/db/sql
  local sql=$1
  shift
  jq -cn --arg sql "$sql" --arg format "$SQL_FORMAT" --arg db "$SQL_DB" --argjson dry "$SQL_DRY" '
    {sql: $sql, format: $format, dryRun: $dry,
     params: ($ARGS.positional | map(if test("^[+-]?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?$") then tonumber else . end))}
    + (if $db == "" then {} else {db: $db} end)' --args "$@"
}

sql_run() { # SQL [PARAM...]: print rows (or the op id with -v); return 1 on an SQL error
  local path request status message rc=0
  path=$(control db/sql) || exit 1
  request=$(sql_request "$@") || return 2
  exec 3<>"$path" || exit 1
  printf '%s' "$request" >&3
  IFS= read -r status <&3
  case "$status" in
    "ok rows="*)
      cat <&3
      if [ -t 1 ] && [ "$SQL_FORMAT" = table ]; then
        local n=${status#ok rows=}
        [ "$n" = 1 ] && echo "(1 row)" || echo "($n rows)"
      fi
      ;;
    "ok op="*)
      if [ "$SQL_VERBOSE" = 1 ] || [ -t 2 ]; then
        local op=${status#ok op=}
        op=${op%% *}
        [ "$op" = dry-run ] && echo "ok (dry run, nothing written)" >&2 || echo "ok  op ${op:0:16}" >&2
      fi
      ;;
    "error "*)
      message=$(cat <&3)
      echo "Error: $message [${status#error }]" >&2
      rc=1
      ;;
    *)
      echo "Error: unexpected answer: $status [chronolog:bad_answer]" >&2
      rc=1
      ;;
  esac
  exec 3<&-
  return $rc
}

sql_lines() { # SQL [PARAM...]: the first column of each row, one per line
  local saved=$SQL_FORMAT
  SQL_FORMAT=jsonl
  sql_run "$@" | jq -r 'to_entries[0].value // empty'
  local rc=$?
  SQL_FORMAT=$saved
  return $rc
}

sql_dot() { # .COMMAND [ARG]: return 3 to quit
  local name=$1 arg=$2 hidden="name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\'"
  case "$name" in
    .quit | .exit | .q) return 3 ;;
    .tables)
      sql_lines "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND $hidden ORDER BY name" | jq -Rrs 'split("\n") | map(select(. != "")) | join("  ")'
      ;;
    .schema)
      if [ -n "$arg" ]; then
        sql_lines "SELECT sql || ';' FROM sqlite_master WHERE sql IS NOT NULL AND $hidden AND (name = ? OR tbl_name = ?) ORDER BY type DESC, name" "$arg" "$arg"
      else
        sql_lines "SELECT sql || ';' FROM sqlite_master WHERE sql IS NOT NULL AND $hidden ORDER BY type DESC, name"
      fi
      ;;
    .mode)
      case "$arg" in
        table | json | jsonl | csv | tsv | line) SQL_FORMAT=$arg ;;
        *) echo "modes: table json jsonl csv tsv line" >&2 ;;
      esac
      ;;
    .help)
      cat <<'EOF'
.tables              list tables
.schema [TABLE]      show CREATE statements
.mode MODE           table | json | jsonl | csv | tsv | line
.quit                leave (or Ctrl-D)
Statements end with ';'. Reads print rows; each write commits as one signed operation.
EOF
      ;;
    *) echo "unknown command $name (try .help)" >&2 ;;
  esac
  return 0
}

sql_repl() {
  local line buffer="" where=db
  [ -n "$SQL_DB" ] && where="db/$SQL_DB"
  echo "chronolog sql: database $where of this machine's log. End statements with ';'; .help lists commands." >&2
  local histfile="${HOME:-/root}/.chronolog_sql_history"
  set -o history
  history -r "$histfile" 2>/dev/null
  while true; do
    if [ -z "$buffer" ]; then
      IFS= read -r -e -p "sql> " line || { echo >&2; return 0; }
    else
      IFS= read -r -e -p "...> " line || { echo >&2; return 0; }
    fi
    if [ -n "$line" ]; then
      history -s -- "$line"
      printf '%s\n' "$line" >>"$histfile" 2>/dev/null
    fi
    if [ -z "$buffer" ] && [[ "$line" =~ ^[[:space:]]*\. ]]; then
      read -r -a words <<<"$line"
      sql_dot "${words[0]}" "${words[1]}"
      [ $? = 3 ] && return 0
      continue
    fi
    buffer+="$line"$'\n'
    [[ "$buffer" =~ \;[[:space:]]*$ ]] || continue
    sql_run "$buffer"
    buffer=""
  done
}

cmd_sql() {
  while [ $# -gt 0 ]; do
    case "$1" in
      -h | --help) sql_usage; return 0 ;;
      -d | --db) [ $# -ge 2 ] || { echo "chronolog sql: $1 needs a NAME" >&2; return 2; }; SQL_DB=$2; shift 2 ;;
      --db=*) SQL_DB=${1#--db=}; shift ;;
      --json | --jsonl | --csv | --tsv | --line | --table) SQL_FORMAT=${1#--}; shift ;;
      --mode) [ $# -ge 2 ] || { echo "chronolog sql: --mode needs a format" >&2; return 2; }; SQL_FORMAT=$2; shift 2 ;;
      -n | --dry-run) SQL_DRY=true; shift ;;
      -v | --verbose) SQL_VERBOSE=1; shift ;;
      --) shift; break ;;
      -?*) echo "chronolog sql: unknown option $1 (see chronolog sql -h)" >&2; return 2 ;;
      *) break ;;
    esac
  done
  if [ $# -eq 0 ]; then
    if [ -t 0 ]; then
      sql_repl
      return
    fi
    local script
    script=$(cat)
    [ -n "${script//[[:space:]]/}" ] || { echo "Error: no SQL given [sql:invalid]" >&2; return 2; }
    sql_run "$script"
    return
  fi
  if [[ "$1" =~ ^\. ]]; then
    sql_dot "$1" "$2"
    return 0
  fi
  sql_run "$@"
}

# --- the rest --------------------------------------------------------------------------------

cmd_who() {
  local f
  for f in /run/chronolog/sessions/*; do
    [ -e "$f" ] || continue
    jq -r '[.user, (.tty | sub("^/dev/"; "")), (.since | floor | strftime("%H:%M")), (.from // "")] | @tsv' "$f" 2>/dev/null
  done | while IFS=$'\t' read -r user tty since from; do
    printf '%-16s %-12s %s %s\n' "$user" "$tty" "$since" "$from"
  done
}

cmd=${1:-help}
[ $# -gt 0 ] && shift
case "$cmd" in
  sql) cmd_sql "$@" ;;
  query)
    [ $# -ge 1 ] || { echo "usage: chronolog query TOPIC [JSON]" >&2; exit 2; }
    request=$(jq -cn --arg topic "$1" --argjson query "${2:-null}" '{topic: $topic, query: $query}') || exit 2
    rpc_json log/query "$request" | jq -c .value
    ;;
  intent) cat "$(control intent)" ;;
  utc) cat "$(control utc)" ;;
  sync-clock)
    epoch=$(cut -d' ' -f1 "$(control utc)") || exit 1
    date -u -s "@$epoch" >/dev/null 2>&1 || true
    echo "synced_utc=$epoch"
    ;;
  who) cmd_who ;;
  sign)
    [ $# -ge 1 ] || { echo "usage: chronolog sign MESSAGE [PURPOSE]" >&2; exit 2; }
    rpc_json secrets/sign "$(jq -cn --arg m "$1" --arg p "${2:-guest-cli}" '{message: $m, purpose: $p}')"
    ;;
  effect)
    [ $# -ge 1 ] || { echo "usage: chronolog effect DESTINATION [JSON]" >&2; exit 2; }
    request=$(jq -cn --arg d "$1" --argjson p "${2:-null}" '{destination: $d, payload: $p}') || exit 2
    rpc_json effects/submit "$request"
    ;;
  help | -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
