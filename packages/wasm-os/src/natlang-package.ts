// SPDX-License-Identifier: MIT
// Browser-safe: installable `/pkg/natlang` `chronolog-pkg/v1` OS tool package.
//
// Ships a self-contained CLI wrapper (`bin/natlang`) that communicates with
// `https://natlang.internal` strictly over Chronolog's deterministic `/dev/http` device.
// Because it uses POSIX `exec 3<>/dev/http` + built-in `awk`/`jq`, it works even on minimal
// OS images without Node.js 24, while also shipping a Node.js implementation in `lib/natlang-cli.mjs`.

import { casRef, putBlobDag, type ContentAddressedStore } from '@chronolog/peer-session/kernel'
import { NATLANG_INTERNAL_ORIGIN } from './natlang-service.ts'
import { installOsPackage } from './os-browser.ts'
import { osTopic } from './os-name.ts'
import { isSealed } from './run-output.ts'
import type { CasRef, OsApp, Session } from './shapes.ts'
import { putWasiToolPackage } from './wasi-package.ts'

export const NATLANG_PACKAGE_NAME = 'natlang'
export const NATLANG_PACKAGE_VERSION = '1.0.0'
export const NATLANG_PACKAGE_DESCRIPTION = 'Deterministic NatLang CLI over /dev/http (status, call, decide, ask, json)'

/**
 * Minimal valid `wasm32-wasip1` module exporting `memory` and a no-op `_start`.
 * Satisfies `chronolog-pkg/v1`'s `wasm.entry` slot while `bin/natlang` executes the `#!` CLI script.
 */
const MINIMAL_WASI_STUB_WASM = Uint8Array.of(
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version 1
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,             // type section: () -> ()
  0x03, 0x02, 0x01, 0x00,                         // function section: func 0 -> type 0
  0x05, 0x03, 0x01, 0x00, 0x01,                   // memory section: 1 page min
  0x07, 0x13, 0x02,                               // export section: 2 exports
  0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, // "memory" -> mem 0
  0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, // "_start" -> func 0
  0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,             // code section: nop + end
)

const TEXT_ENCODER = new TextEncoder()

/**
 * Generate the self-contained POSIX `/bin/sh` CLI script for `/pkg/natlang/bin/natlang`.
 * Uses `exec 3<>/dev/http` directly (with optional delegation to `/pkg/natlang/lib/natlang-cli.mjs`
 * when `NATLANG_RUNTIME=node` and `/pkg/node` is present) so it works on both bare and full OS images.
 */
export function natlangCliScript(defaultOrigin: string = NATLANG_INTERNAL_ORIGIN): string {
  const originSafe = defaultOrigin.replace(/[\\"$`]/gu, '\\$&')
  return `#!/bin/sh
set -eu

if [ "\${NATLANG_RUNTIME:-}" = "node" ] && [ -e /pkg/node/bin/node.wasm ] && [ -r /pkg/natlang/lib/natlang-cli.mjs ]; then
  exec node /pkg/natlang/lib/natlang-cli.mjs "$@"
fi

NL_ORIGIN="\${NATLANG_ORIGIN:-${originSafe}}"

nl_usage() {
  cat <<'EOF'
Usage:
  natlang status
  natlang call <file.nl> [--json <args>] [--readout <mode>] [--model <model>] [--schema <json>] [--full]
  natlang decide --options a,b,c [--instructions "..."] [--input "..."] [--model <model>] [--untrusted] [--full]
  natlang ask "<instruction>" [--input "..."] [--model <model>] [--full]
  natlang json "<instruction>" [--schema <json>] [--input "..."] [--model <model>] [--full]
EOF
}

nl_json_escape_stdin() {
  awk '
    BEGIN { ORS = ""; printf "\\"" }
    {
      if (NR > 1) printf "\\\\n"
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (c == "\\"") printf "\\\\\\""
        else if (c == "\\\\") printf "\\\\\\\\"
        else if (c == "\\t") printf "\\\\t"
        else if (c == "\\r") printf "\\\\r"
        else printf "%s", c
      }
    }
    END { printf "\\"" }
  '
}

nl_json_str() {
  printf '%s' "$1" | nl_json_escape_stdin
}

nl_json_file() {
  nl_json_escape_stdin < "$1"
}

nl_http_request() {
  nl_method="$1"
  nl_path="$2"
  nl_body="\${3:-}"
  nl_url="\${NL_ORIGIN}\${nl_path}"

  if [ ! -e /dev/http ]; then
    NL_HTTP_HEAD='{"error":"offline","detail":"/dev/http unavailable"}'
    NL_HTTP_BODY=''
    NL_HTTP_STATUS=''
    NL_HTTP_ERROR='offline'
    return 1
  fi

  exec 3<>/dev/http
  if [ "$nl_method" = "GET" ]; then
    printf '{"method":"GET","url":"%s","headers":[["accept","application/json"]]}\\n' "$nl_url" >&3
  else
    nl_len=$(printf '%s' "$nl_body" | wc -c | tr -d ' \\t\\r\\n')
    printf '{"method":"%s","url":"%s","headers":[["content-type","application/json"],["accept","application/json"]],"length":%s}\\n%s' "$nl_method" "$nl_url" "$nl_len" "$nl_body" >&3
  fi

  if ! IFS= read -r NL_HTTP_HEAD <&3; then
    exec 3>&-
    NL_HTTP_HEAD='{"error":"network","detail":"empty /dev/http response"}'
    NL_HTTP_BODY=''
    NL_HTTP_STATUS=''
    NL_HTTP_ERROR='network'
    return 1
  fi
  NL_HTTP_BODY=$(cat <&3)
  exec 3>&-

  NL_HTTP_ERROR=$(printf '%s\\n' "$NL_HTTP_HEAD" | jq -rc .error 2>/dev/null || printf 'null')
  if [ "$NL_HTTP_ERROR" != "null" ] && [ -n "$NL_HTTP_ERROR" ]; then
    NL_HTTP_STATUS=''
    return 1
  fi
  NL_HTTP_STATUS=$(printf '%s\\n' "$NL_HTTP_HEAD" | jq -rc .status 2>/dev/null || printf '')
  case "$NL_HTTP_STATUS" in
    2[0-9][0-9]) return 0 ;;
    *) return 1 ;;
  esac
}

nl_print_http_error() {
  if [ -n "\${NL_HTTP_ERROR:-}" ] && [ "$NL_HTTP_ERROR" != "null" ]; then
    printf 'natlang: /dev/http error: %s\\n' "$NL_HTTP_ERROR" >&2
  elif [ -n "\${NL_HTTP_BODY:-}" ]; then
    printf 'natlang: HTTP %s: %s\\n' "\${NL_HTTP_STATUS:-error}" "$NL_HTTP_BODY" >&2
  else
    printf 'natlang: HTTP %s\\n' "\${NL_HTTP_STATUS:-error}" >&2
  fi
}

if [ $# -lt 1 ]; then
  nl_usage >&2
  exit 2
fi

cmd="$1"
shift

case "$cmd" in
  -h|--help|help)
    nl_usage
    exit 0
    ;;

  status)
    if nl_http_request "GET" "/v1/status"; then
      printf '%s\\n' "$NL_HTTP_BODY"
      exit 0
    fi
    if [ -n "\${NL_HTTP_ERROR:-}" ] && [ "$NL_HTTP_ERROR" != "null" ]; then
      printf '{"ok":false,"available":false,"error":%s}\\n' "$(nl_json_str "$NL_HTTP_ERROR")"
    elif [ -n "\${NL_HTTP_BODY:-}" ]; then
      printf '%s\\n' "$NL_HTTP_BODY"
    else
      printf '{"ok":false,"available":false,"error":"unavailable"}\\n'
    fi
    exit 1
    ;;

  call)
    if [ $# -lt 1 ]; then
      printf 'natlang call: missing <file.nl>\\n' >&2
      exit 2
    fi
    file_arg="$1"
    shift
    args_json=''
    has_args=0
    readout=''
    model=''
    schema_json=''
    full=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --json|--args)
          if [ $# -lt 2 ]; then printf 'natlang call: %s requires a value\\n' "$1" >&2; exit 2; fi
          args_json="$2"
          has_args=1
          shift 2
          ;;
        --readout)
          if [ $# -lt 2 ]; then printf 'natlang call: --readout requires a value\\n' >&2; exit 2; fi
          readout="$2"
          shift 2
          ;;
        --model)
          if [ $# -lt 2 ]; then printf 'natlang call: --model requires a value\\n' >&2; exit 2; fi
          model="$2"
          shift 2
          ;;
        --schema)
          if [ $# -lt 2 ]; then printf 'natlang call: --schema requires a value\\n' >&2; exit 2; fi
          schema_json="$2"
          shift 2
          ;;
        --full)
          full=1
          shift
          ;;
        *)
          printf 'natlang call: unknown argument: %s\\n' "$1" >&2
          exit 2
          ;;
      esac
    done

    resolved=''
    if [ "$file_arg" = "-" ]; then
      resolved='-'
    elif [ -f "$file_arg" ]; then
      case "$file_arg" in
        /*) resolved="$file_arg" ;;
        *) resolved="\${PWD%/}/$file_arg" ;;
      esac
    elif [ -f "/mnt/$file_arg" ]; then
      resolved="/mnt/$file_arg"
    elif [ -f "/src/$file_arg" ]; then
      resolved="/src/$file_arg"
    else
      printf 'natlang call: file not found: %s\\n' "$file_arg" >&2
      exit 1
    fi

    if [ "$resolved" = "-" ]; then
      src_json=$(nl_json_escape_stdin)
      path_json=$(nl_json_str "stdin.nl")
    else
      src_json=$(nl_json_file "$resolved")
      path_json=$(nl_json_str "$resolved")
    fi

    if [ "$has_args" -eq 1 ]; then
      if [ "$args_json" = "-" ]; then
        args_json=$(cat)
      fi
    elif [ "$resolved" != "-" ] && [ ! -t 0 ]; then
      stdin_data=$(cat)
      if [ -n "$stdin_data" ]; then
        args_json=$(nl_json_str "$stdin_data")
      else
        args_json='{}'
      fi
    else
      args_json='{}'
    fi

    payload="{\\"path\\":\${path_json},\\"source\\":\${src_json},\\"args\\":\${args_json}"
    if [ -n "$readout" ]; then
      payload="\${payload},\\"readout\\":$(nl_json_str "$readout")"
    fi
    if [ -n "$model" ]; then
      payload="\${payload},\\"model\\":$(nl_json_str "$model")"
    fi
    if [ -n "$schema_json" ]; then
      payload="\${payload},\\"schema\\":\${schema_json}"
    fi
    payload="\${payload}}"

    if ! nl_http_request "POST" "/v1/run" "$payload"; then
      nl_print_http_error
      exit 1
    fi
    if [ "$full" -eq 1 ]; then
      printf '%s\\n' "$NL_HTTP_BODY"
      exit 0
    fi
    ok_val=$(printf '%s\\n' "$NL_HTTP_BODY" | jq -rc .ok 2>/dev/null || printf 'true')
    if [ "$ok_val" = "false" ]; then
      err_val=$(printf '%s\\n' "$NL_HTTP_BODY" | jq -rc .error 2>/dev/null || printf 'run failed')
      printf 'natlang call: %s\\n' "$err_val" >&2
      exit 1
    fi
    printf '%s\\n' "$NL_HTTP_BODY" | jq -rc .value
    exit 0
    ;;

  decide)
    options_csv=''
    instructions=''
    input_val=''
    has_input=0
    model=''
    untrusted=0
    full=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --options|-o)
          if [ $# -lt 2 ]; then printf 'natlang decide: %s requires a value\\n' "$1" >&2; exit 2; fi
          options_csv="$2"
          shift 2
          ;;
        --instructions|-i)
          if [ $# -lt 2 ]; then printf 'natlang decide: %s requires a value\\n' "$1" >&2; exit 2; fi
          instructions="$2"
          shift 2
          ;;
        --input)
          if [ $# -lt 2 ]; then printf 'natlang decide: --input requires a value\\n' >&2; exit 2; fi
          input_val="$2"
          has_input=1
          shift 2
          ;;
        --model)
          if [ $# -lt 2 ]; then printf 'natlang decide: --model requires a value\\n' >&2; exit 2; fi
          model="$2"
          shift 2
          ;;
        --untrusted)
          untrusted=1
          shift
          ;;
        --full)
          full=1
          shift
          ;;
        *)
          printf 'natlang decide: unknown argument: %s\\n' "$1" >&2
          exit 2
          ;;
      esac
    done

    if [ -z "$options_csv" ]; then
      printf 'natlang decide: --options is required (e.g. --options a,b,c)\\n' >&2
      exit 2
    fi

    if [ "$has_input" -eq 0 ]; then
      if [ ! -t 0 ]; then
        input_val=$(cat)
      else
        input_val=''
      fi
    fi

    options_json='['
    first_opt=1
    old_ifs="$IFS"
    IFS=','
    for opt in $options_csv; do
      if [ -z "$opt" ]; then continue; fi
      if [ "$first_opt" -eq 0 ]; then
        options_json="\${options_json},"
      fi
      options_json="\${options_json}$(nl_json_str "$opt")"
      first_opt=0
    done
    IFS="$old_ifs"
    options_json="\${options_json}]"

    if [ "$first_opt" -eq 1 ]; then
      printf 'natlang decide: --options must contain at least one non-empty option\\n' >&2
      exit 2
    fi

    payload="{\\"input\\":$(nl_json_str "$input_val"),\\"options\\":\${options_json}"
    if [ -n "$instructions" ]; then
      payload="\${payload},\\"instructions\\":$(nl_json_str "$instructions")"
    fi
    if [ "$untrusted" -eq 1 ]; then
      payload="\${payload},\\"untrusted\\":true"
    fi
    if [ -n "$model" ]; then
      payload="\${payload},\\"model\\":$(nl_json_str "$model")"
    fi
    payload="\${payload}}"

    if ! nl_http_request "POST" "/v1/decide" "$payload"; then
      nl_print_http_error
      exit 1
    fi
    if [ "$full" -eq 1 ]; then
      printf '%s\\n' "$NL_HTTP_BODY"
      exit 0
    fi
    printf '%s\\n' "$NL_HTTP_BODY" | jq -rc .value
    exit 0
    ;;

  ask)
    instructions=''
    input_val=''
    has_input=0
    model=''
    full=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --input)
          if [ $# -lt 2 ]; then printf 'natlang ask: --input requires a value\\n' >&2; exit 2; fi
          input_val="$2"
          has_input=1
          shift 2
          ;;
        --model)
          if [ $# -lt 2 ]; then printf 'natlang ask: --model requires a value\\n' >&2; exit 2; fi
          model="$2"
          shift 2
          ;;
        --full)
          full=1
          shift
          ;;
        *)
          if [ -z "$instructions" ]; then
            instructions="$1"
          else
            instructions="\${instructions} $1"
          fi
          shift
          ;;
      esac
    done

    if [ -z "$instructions" ]; then
      printf 'natlang ask: missing "<instruction>"\\n' >&2
      exit 2
    fi

    if [ "$has_input" -eq 0 ] && [ ! -t 0 ]; then
      input_val=$(cat)
    fi

    payload="{\\"instructions\\":$(nl_json_str "$instructions"),\\"prompt\\":$(nl_json_str "$instructions")"
    if [ -n "$input_val" ]; then
      payload="\${payload},\\"input\\":$(nl_json_str "$input_val")"
    fi
    if [ -n "$model" ]; then
      payload="\${payload},\\"model\\":$(nl_json_str "$model")"
    fi
    payload="\${payload}}"

    if ! nl_http_request "POST" "/v1/chat" "$payload"; then
      nl_print_http_error
      exit 1
    fi
    if [ "$full" -eq 1 ]; then
      printf '%s\\n' "$NL_HTTP_BODY"
      exit 0
    fi
    printf '%s\\n' "$NL_HTTP_BODY" | jq -rc .text
    exit 0
    ;;

  json)
    instructions=''
    input_val=''
    has_input=0
    schema_json=''
    model=''
    full=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --input)
          if [ $# -lt 2 ]; then printf 'natlang json: --input requires a value\\n' >&2; exit 2; fi
          input_val="$2"
          has_input=1
          shift 2
          ;;
        --schema)
          if [ $# -lt 2 ]; then printf 'natlang json: --schema requires a value\\n' >&2; exit 2; fi
          schema_json="$2"
          shift 2
          ;;
        --model)
          if [ $# -lt 2 ]; then printf 'natlang json: --model requires a value\\n' >&2; exit 2; fi
          model="$2"
          shift 2
          ;;
        --full)
          full=1
          shift
          ;;
        *)
          if [ -z "$instructions" ]; then
            instructions="$1"
          else
            instructions="\${instructions} $1"
          fi
          shift
          ;;
      esac
    done

    if [ -z "$instructions" ]; then
      printf 'natlang json: missing "<instruction>"\\n' >&2
      exit 2
    fi

    if [ "$has_input" -eq 0 ] && [ ! -t 0 ]; then
      input_val=$(cat)
    fi

    payload="{\\"instructions\\":$(nl_json_str "$instructions"),\\"prompt\\":$(nl_json_str "$instructions")"
    if [ -n "$input_val" ]; then
      payload="\${payload},\\"input\\":$(nl_json_str "$input_val")"
    fi
    if [ -n "$schema_json" ]; then
      payload="\${payload},\\"schema\\":\${schema_json}"
    fi
    if [ -n "$model" ]; then
      payload="\${payload},\\"model\\":$(nl_json_str "$model")"
    fi
    payload="\${payload}}"

    if ! nl_http_request "POST" "/v1/json" "$payload"; then
      nl_print_http_error
      exit 1
    fi
    if [ "$full" -eq 1 ]; then
      printf '%s\\n' "$NL_HTTP_BODY"
      exit 0
    fi
    printf '%s\\n' "$NL_HTTP_BODY" | jq -rc .value
    exit 0
    ;;

  *)
    printf 'natlang: unknown subcommand: %s\\n' "$cmd" >&2
    nl_usage >&2
    exit 2
    ;;
esac
`
}

/**
 * Self-contained Node.js 24 companion CLI stored at `/pkg/natlang/lib/natlang-cli.mjs`.
 * Uses `fetch()` over `/dev/http` when `NATLANG_RUNTIME=node` is selected on images with `/pkg/node`.
 */
export function natlangNodeCliSource(defaultOrigin: string = NATLANG_INTERNAL_ORIGIN): string {
  return `// SPDX-License-Identifier: MIT
const fsModule = 'node:' + 'fs'
const { existsSync, readFileSync } = await import(fsModule)

const origin = process.env.NATLANG_ORIGIN || ${JSON.stringify(defaultOrigin)}
const argv = process.argv.slice(2)
const cmd = argv.shift()

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function request(method, path, body) {
  const init = {
    method,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }
  const res = await fetch(origin + path, init)
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  return { ok: res.ok, status: res.status, text, data }
}

function resolveNl(fileArg) {
  if (fileArg === '-') return '-'
  if (existsSync(fileArg)) return fileArg.startsWith('/') ? fileArg : process.cwd().replace(/\/$/u, '') + '/' + fileArg
  for (const candidate of ['/mnt/' + fileArg, '/src/' + fileArg]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  console.log('Usage: natlang <status|call|decide|ask|json> [options]')
  process.exit(cmd ? 0 : 2)
}

try {
  if (cmd === 'status') {
    const res = await request('GET', '/v1/status')
    console.log(res.text || JSON.stringify({ ok: false, available: false }))
    process.exit(res.ok ? 0 : 1)
  }
  if (cmd === 'call') {
    const fileArg = argv.shift()
    if (!fileArg) { console.error('natlang call: missing <file.nl>'); process.exit(2) }
    let args, hasArgs = false, readout, model, schema, full = false
    while (argv.length) {
      const flag = argv.shift()
      if (flag === '--json' || flag === '--args') { args = argv.shift(); hasArgs = true }
      else if (flag === '--readout') readout = argv.shift()
      else if (flag === '--model') model = argv.shift()
      else if (flag === '--schema') schema = JSON.parse(argv.shift() || 'null')
      else if (flag === '--full') full = true
      else { console.error('natlang call: unknown argument: ' + flag); process.exit(2) }
    }
    const resolved = resolveNl(fileArg)
    if (!resolved) { console.error('natlang call: file not found: ' + fileArg); process.exit(1) }
    const source = resolved === '-' ? await readStdin() : readFileSync(resolved, 'utf8')
    let parsedArgs = {}
    if (hasArgs) parsedArgs = JSON.parse(args === '-' ? await readStdin() : args)
    else if (resolved !== '-') { const s = await readStdin(); if (s) parsedArgs = s }
    const res = await request('POST', '/v1/run', { path: resolved === '-' ? 'stdin.nl' : resolved, source, args: parsedArgs, ...(readout ? { readout } : {}), ...(model ? { model } : {}), ...(schema !== undefined ? { schema } : {}) })
    if (!res.ok) { console.error('natlang call: HTTP ' + res.status + ': ' + res.text); process.exit(1) }
    if (full) { console.log(res.text); process.exit(0) }
    if (res.data?.ok === false) { console.error('natlang call: ' + (res.data.error || 'run failed')); process.exit(1) }
    const val = res.data?.value
    console.log(typeof val === 'string' ? val : JSON.stringify(val))
    process.exit(0)
  }
  if (cmd === 'decide') {
    let optionsCsv = '', instructions, input, hasInput = false, model, untrusted = false, full = false
    while (argv.length) {
      const flag = argv.shift()
      if (flag === '--options' || flag === '-o') optionsCsv = argv.shift() || ''
      else if (flag === '--instructions' || flag === '-i') instructions = argv.shift()
      else if (flag === '--input') { input = argv.shift(); hasInput = true }
      else if (flag === '--model') model = argv.shift()
      else if (flag === '--untrusted') untrusted = true
      else if (flag === '--full') full = true
      else { console.error('natlang decide: unknown argument: ' + flag); process.exit(2) }
    }
    const options = optionsCsv.split(',').filter(Boolean)
    if (!options.length) { console.error('natlang decide: --options is required'); process.exit(2) }
    if (!hasInput) input = await readStdin()
    const res = await request('POST', '/v1/decide', { input, options, ...(instructions ? { instructions } : {}), ...(untrusted ? { untrusted: true } : {}), ...(model ? { model } : {}) })
    if (!res.ok) { console.error('natlang decide: HTTP ' + res.status + ': ' + res.text); process.exit(1) }
    if (full) { console.log(res.text); process.exit(0) }
    const val = res.data?.value
    console.log(typeof val === 'string' ? val : JSON.stringify(val))
    process.exit(0)
  }
  if (cmd === 'ask' || cmd === 'json') {
    let input, hasInput = false, model, schema, full = false
    const parts = []
    while (argv.length) {
      const flag = argv.shift()
      if (flag === '--input') { input = argv.shift(); hasInput = true }
      else if (flag === '--model') model = argv.shift()
      else if (flag === '--schema' && cmd === 'json') schema = JSON.parse(argv.shift() || 'null')
      else if (flag === '--full') full = true
      else parts.push(flag)
    }
    const instructions = parts.join(' ')
    if (!instructions) { console.error('natlang ' + cmd + ': missing instruction'); process.exit(2) }
    if (!hasInput) input = await readStdin()
    const res = await request('POST', cmd === 'ask' ? '/v1/chat' : '/v1/json', {
      instructions, prompt: instructions,
      ...(input ? { input } : {}),
      ...(model ? { model } : {}),
      ...(schema !== undefined ? { schema } : {}),
    })
    if (!res.ok) { console.error('natlang ' + cmd + ': HTTP ' + res.status + ': ' + res.text); process.exit(1) }
    if (full) { console.log(res.text); process.exit(0) }
    const val = cmd === 'ask' ? res.data?.text : res.data?.value
    console.log(typeof val === 'string' ? val : JSON.stringify(val))
    process.exit(0)
  }
  console.error('natlang: unknown subcommand: ' + cmd)
  process.exit(2)
} catch (error) {
  console.error('natlang: ' + (error?.message || String(error)))
  process.exit(1)
}
`
}

export interface PutNatlangPackageOptions {
  /** Package/command mount name under `/pkg/<name>` (default `'natlang'`). */
  readonly name?: string
  readonly version?: string
  readonly origin?: string
  readonly description?: string
  readonly part?: 'public' | 'private'
}

/**
 * Store the self-contained `/pkg/natlang` `chronolog-pkg/v1` tool package in `cas`.
 * Uses `putWasiToolPackage` (`script` + `libFiles`) so it installs cleanly on any OS image
 * without altering pinned Nixpkgs image digests.
 */
export async function putNatlangPackage(
  cas: ContentAddressedStore,
  {
    name = NATLANG_PACKAGE_NAME,
    version = NATLANG_PACKAGE_VERSION,
    origin = NATLANG_INTERNAL_ORIGIN,
    description = NATLANG_PACKAGE_DESCRIPTION,
    part = 'public',
  }: PutNatlangPackageOptions = {},
) {
  const normalizedOrigin = new URL(origin).origin
  const scriptBytes = TEXT_ENCODER.encode(natlangCliScript(normalizedOrigin))
  const scriptBlob = await putBlobDag(cas, scriptBytes, part)
  const scriptRef = casRef(scriptBlob.hash)
  return putWasiToolPackage(cas, {
    name,
    version,
    wasmBytes: MINIMAL_WASI_STUB_WASM,
    binName: name,
    script: scriptRef,
    libFiles: {
      'natlang-cli.mjs': natlangNodeCliSource(normalizedOrigin),
      'manifest.json': JSON.stringify({
        format: 'chronolog-natlang-cli/v1',
        name,
        version,
        origin: normalizedOrigin,
      }) + '\n',
    },
    env: { NATLANG_ORIGIN: normalizedOrigin },
    description,
    part,
  })
}

export interface InstallNatlangPackageOptions {
  /** Target OS name (`os/<name>`, default `'dev'`). */
  readonly name?: string
  /** Installed command name under `/pkg/<pkgName>` (default `'natlang'`). */
  readonly pkgName?: string
  readonly version?: string
  readonly origin?: string
  readonly description?: string
  readonly operationId?: string
}

/**
 * Build and hot-install `/pkg/natlang` onto `os/<name>` in one atomic fact.
 */
export async function installNatlangPackage(
  app: OsApp & Pick<Session, 'cas'> & Partial<Pick<Session, 'sync'>>,
  {
    name = 'dev',
    pkgName = NATLANG_PACKAGE_NAME,
    version = NATLANG_PACKAGE_VERSION,
    origin = NATLANG_INTERNAL_ORIGIN,
    description = NATLANG_PACKAGE_DESCRIPTION,
    operationId,
  }: InstallNatlangPackageOptions = {},
): Promise<{ readonly name: string, readonly ref: CasRef, readonly hash: string }> {
  const topic = osTopic(name)
  const part = isSealed(app, topic) ? 'private' : 'public'
  const stored = await putNatlangPackage(app.cas, {
    name: pkgName,
    version,
    origin,
    description,
    part,
  })
  const installed = await installOsPackage(app, {
    name,
    pkgName,
    ref: stored.ref,
    description,
    ...(operationId !== undefined ? { operationId } : {}),
  })
  return { name: installed.name, ref: installed.ref, hash: stored.hash }
}
