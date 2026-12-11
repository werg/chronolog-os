//! In-process `chronolog` CLI over `chronolog_proc` Wasm host imports.
//!
//! Subcommands:
//!   chronolog sql [--db <topic>] [--json] <query> [params...]
//!   chronolog exec [--db <topic>] <sql> [params...]
//!   chronolog query <topic> [json-query]
//!   chronolog source [--topic <topic>] <summary|refs|resolve|log> [args...]
//!   chronolog cas <get|put> ...
//!   chronolog fetch <https-url> [--id <id>] [--secret secret:<name>] [-X method] [--json <body>|--body-ref <ref>]
//!   chronolog preview [dir] [--branch <name>]
//!   chronolog pkg [list|info <name>] [--json]
//!   chronolog env [--json]
//!   chronolog proc [ps|list|describe] [--topic <procs>]
//!   chronolog utc

use crate::shell::ProcessIdentity;
use chronolog_proc_sdk as sdk;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn run(
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    identity: &ProcessIdentity,
    stdin: &[u8],
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> i32 {
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" || args[0] == "help" {
        let _ = writeln!(
            stdout,
            "usage: chronolog <sql|exec|query|source|cas|fetch|preview|pkg|env|proc|mail|sudo|utc> [args...]"
        );
        return 0;
    }
    match args[0].as_str() {
        "sql" => cmd_sql(&args[1..], stdout, stderr),
        "exec" => cmd_exec(&args[1..], stdout, stderr),
        "query" => cmd_query(&args[1..], stdout, stderr),
        "source" => cmd_source(&args[1..], stdout, stderr),
        "cas" => cmd_cas(&args[1..], stdin, stdout, stderr),
        "pkg" => cmd_pkg(&args[1..], env, stdout, stderr),
        "env" => cmd_env(&args[1..], cwd, env, stdout),
        "proc" => cmd_proc(&args[1..], identity, stdout, stderr),
        "mail" => cmd_mail(&args[1..], identity, stdout, stderr),
        "sudo" => cmd_sudo(&args[1..], cwd, identity, stdout, stderr),
        "preview" => match stage_preview(&args[1..], cwd, env) {
            Ok(url) => {
                let _ = writeln!(stdout, "{url}");
                0
            }
            Err(msg) => {
                let _ = writeln!(stderr, "chronolog preview: {msg}");
                1
            }
        },
        "fetch" => match stage_fetch(&args[1..], stdin) {
            Ok(id) => {
                let _ = writeln!(stdout, "{id}");
                0
            }
            Err(msg) => {
                let _ = writeln!(stderr, "chronolog fetch: {msg}");
                1
            }
        },
        "utc" => cmd_utc(stdout),
        other => {
            let _ = writeln!(stderr, "chronolog: unknown subcommand: {other}");
            2
        }
    }
}

fn parse_param(s: &str) -> Value {
    if s == "null" {
        Value::Null
    } else if s == "true" {
        Value::Bool(true)
    } else if s == "false" {
        Value::Bool(false)
    } else if let Ok(i) = s.parse::<i64>() {
        json!(i)
    } else if let Ok(f) = s.parse::<f64>() {
        json!(f)
    } else {
        Value::String(s.to_string())
    }
}

fn cmd_sql(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut topic = "db".to_string();
    let mut json_mode = false;
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--db" | "-d" if i + 1 < args.len() => {
                topic = args[i + 1].clone();
                i += 2;
            }
            "--json" | "-j" => {
                json_mode = true;
                i += 1;
            }
            _ => {
                rest.push(args[i].clone());
                i += 1;
            }
        }
    }
    if rest.is_empty() {
        let _ = writeln!(stderr, "chronolog sql: missing SQL statement");
        return 2;
    }
    let sql = &rest[0];
    let params: Vec<Value> = rest[1..].iter().map(|s| parse_param(s)).collect();

    // Support write statements seamlessly via `chronolog sql "INSERT ..."` just like the Linux CLI!
    let trimmed = sql.trim_start();
    let upper = trimmed.get(..12).unwrap_or(trimmed).to_ascii_uppercase();
    let is_write = upper.starts_with("INSERT")
        || upper.starts_with("UPDATE")
        || upper.starts_with("DELETE")
        || upper.starts_with("CREATE")
        || upper.starts_with("DROP")
        || upper.starts_with("ALTER")
        || upper.starts_with("REPLACE");

    if is_write {
        let req = json!({ "statements": [{ "sql": sql, "params": params }] });
        match sdk::exec_sql(&topic, &req) {
            Ok(()) => {
                if json_mode {
                    let _ = writeln!(stdout, "{{\"ok\":true,\"staged\":true}}");
                }
                0
            }
            Err(e) => {
                let _ = writeln!(stderr, "chronolog sql: {e}");
                1
            }
        }
    } else {
        match sdk::query_sql(&topic, sql, &params) {
            Ok(val) => {
                if json_mode {
                    let _ = writeln!(stdout, "{}", serde_json::to_string(&val).unwrap_or_default());
                } else {
                    format_sql_table(&val, stdout);
                }
                0
            }
            Err(e) => {
                let _ = writeln!(stderr, "chronolog sql: {e}");
                1
            }
        }
    }
}

fn cmd_exec(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut topic = "db".to_string();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if (args[i] == "--db" || args[i] == "-d") && i + 1 < args.len() {
            topic = args[i + 1].clone();
            i += 2;
        } else {
            rest.push(args[i].clone());
            i += 1;
        }
    }
    if rest.is_empty() {
        let _ = writeln!(stderr, "chronolog exec: missing SQL statement");
        return 2;
    }
    let sql = &rest[0];
    let params: Vec<Value> = rest[1..].iter().map(|s| parse_param(s)).collect();
    let req = json!({ "statements": [{ "sql": sql, "params": params }] });
    match sdk::exec_sql(&topic, &req) {
        Ok(()) => {
            let _ = writeln!(stdout, "staged");
            0
        }
        Err(e) => {
            let _ = writeln!(stderr, "chronolog exec: {e}");
            1
        }
    }
}

fn format_sql_table(val: &Value, stdout: &mut Vec<u8>) {
    let cols = val.get("columns").and_then(Value::as_array);
    let rows = val.get("rows").and_then(Value::as_array);
    match (cols, rows) {
        (Some(cols), Some(rows)) => {
            if !cols.is_empty() {
                let header: Vec<String> = cols
                    .iter()
                    .map(|c| c.as_str().unwrap_or("").to_string())
                    .collect();
                let _ = writeln!(stdout, "{}", header.join("\t"));
            }
            for row in rows {
                if let Some(arr) = row.as_array() {
                    let cells: Vec<String> = arr
                        .iter()
                        .map(|cell| match cell {
                            Value::Null => "NULL".to_string(),
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .collect();
                    let _ = writeln!(stdout, "{}", cells.join("\t"));
                }
            }
        }
        _ => {
            let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(val).unwrap_or_default());
        }
    }
}

fn cmd_query(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    if args.is_empty() {
        let _ = writeln!(stderr, "chronolog query: usage: chronolog query <topic> [json]");
        return 2;
    }
    let topic = &args[0];
    let query_val: Value = if args.len() > 1 {
        match serde_json::from_str(&args[1]) {
            Ok(v) => v,
            Err(e) => {
                let _ = writeln!(stderr, "chronolog query: invalid JSON: {e}");
                return 2;
            }
        }
    } else {
        Value::Null
    };
    match sdk::query_topic(topic, &query_val) {
        Ok(val) => {
            let _ = writeln!(stdout, "{}", serde_json::to_string(&val).unwrap_or_default());
            0
        }
        Err(e) => {
            let _ = writeln!(stderr, "chronolog query: {e}");
            1
        }
    }
}

fn cmd_source(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut topic = "source".to_string();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if (args[i] == "--topic" || args[i] == "-t") && i + 1 < args.len() {
            topic = args[i + 1].clone();
            i += 2;
        } else {
            rest.push(args[i].clone());
            i += 1;
        }
    }
    let sub = rest.first().map(String::as_str).unwrap_or("summary");
    let query = match sub {
        "summary" => json!({ "kind": "summary" }),
        "refs" => json!({ "kind": "refs" }),
        "resolve" => json!({ "kind": "resolve", "ref": rest.get(1).map(String::as_str).unwrap_or("HEAD") }),
        "log" => json!({ "kind": "log", "ref": rest.get(1).map(String::as_str).unwrap_or("HEAD"), "limit": 32 }),
        other => {
            let _ = writeln!(stderr, "chronolog source: unknown subcommand: {other}");
            return 2;
        }
    };
    match sdk::query_source(&topic, &query) {
        Ok(val) => {
            let _ = writeln!(stdout, "{}", serde_json::to_string(&val).unwrap_or_default());
            0
        }
        Err(e) => {
            let _ = writeln!(stderr, "chronolog source: {e}");
            1
        }
    }
}

fn cmd_cas(args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    match args.first().map(String::as_str) {
        Some("get") if args.len() >= 2 => match sdk::cas_read(&args[1]) {
            Ok(bytes) => {
                stdout.extend_from_slice(&bytes);
                0
            }
            Err(e) => {
                let _ = writeln!(stderr, "chronolog cas get: {e}");
                1
            }
        },
        Some("put") => match sdk::cas_write(stdin, &[]) {
            Ok(hash) => {
                let _ = writeln!(stdout, "cas:sha256-{hash}");
                0
            }
            Err(e) => {
                let _ = writeln!(stderr, "chronolog cas put: {e}");
                1
            }
        },
        _ => {
            let _ = writeln!(stderr, "chronolog cas: usage: chronolog cas <get <hash> | put>");
            2
        }
    }
}

fn cmd_utc(stdout: &mut Vec<u8>) -> i32 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(stdout, "{secs}");
    0
}

// Stage an intent only. The host must independently authorize the URL and
// logical handle, even if a request was created by other means in the VFS.
fn stage_fetch(args: &[String], stdin: &[u8]) -> Result<String, String> {
    use std::fs;
    const REQUESTS: &str = "/mnt/.chronolog/requests";
    const USAGE: &str = "usage: chronolog fetch <https-url> [--id <id>] [--secret secret:<name>] [-X GET|POST|PUT|PATCH|DELETE] [--json <value|-> | --body-ref <cas-ref>]";
    fn valid_name(s: &str) -> bool {
        s.len() <= 64
            && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    }

    let mut args = args.iter().map(String::as_str);
    let url = args.next().ok_or(USAGE)?;
    let host = url.strip_prefix("https://").ok_or(USAGE)?.split(['/', '?']).next().unwrap_or("");
    if host.is_empty() || host.contains('@') || url.len() > 4096 || url.contains(['#', '\\'])
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(USAGE.into());
    }
    let mut id = None;
    let mut secret = None;
    let mut method = None;
    let mut body = None;
    let mut body_ref = None;
    while let Some(opt) = args.next() {
        let value = args.next().ok_or(USAGE)?;
        match opt {
            "-X" | "--method" if method.is_none() => {
                let verb = value.to_ascii_uppercase();
                if !matches!(verb.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
                    return Err(USAGE.into());
                }
                method = Some(verb);
            }
            "--json" if body.is_none() && body_ref.is_none() => {
                let bytes = if value == "-" { stdin } else { value.as_bytes() };
                if bytes.len() > 8192 {
                    return Err("JSON too large, use --body-ref".into());
                }
                body = Some(serde_json::from_slice::<Value>(bytes).map_err(|_| "invalid JSON")?);
            }
            "--body-ref" if body.is_none() && body_ref.is_none() => {
                let hash = value.strip_prefix("cas:sha256-").ok_or(USAGE)?;
                if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
                    return Err("invalid CAS reference".into());
                }
                body_ref = Some(value);
            }
            "--id" if id.is_none() && valid_name(value) => id = Some(value.to_owned()),
            "--secret" if secret.is_none() && value.strip_prefix("secret:").is_some_and(valid_name) => {
                secret = Some(value);
            }
            _ => return Err(USAGE.into()),
        }
    }

    let mut request = json!({ "format": "chronolog-http/v1", "url": url });
    // Preserve legacy GET intents and their IDs unless the caller opts in to v2.
    if method.is_some() || body.is_some() || body_ref.is_some() {
        let verb = method.as_deref().unwrap_or("POST");
        if verb == "GET" && (body.is_some() || body_ref.is_some()) {
            return Err("GET does not accept a body".into());
        }
        request["format"] = json!("chronolog-http/v2");
        request["method"] = json!(verb);
        if let Some(value) = body {
            request["body"] = value;
        }
        if let Some(reference) = body_ref {
            request["bodyRef"] = json!(reference);
        }
    }
    if let Some(handle) = secret {
        request["secret"] = json!(handle);
    }
    let id = id.unwrap_or_else(|| sdk::sha256_hex(request.to_string().as_bytes()));
    if !valid_name(&id) { return Err("cannot hash request".into()); }
    request["id"] = json!(id);
    let path = format!("{REQUESTS}/{id}.json");
    let data = request.to_string();
    if data.len() > 8192 {
        return Err("request exceeds 8192 bytes, use --body-ref".into());
    }
    match fs::read_to_string(&path) {
        Ok(old) if old == data => return Ok(id),
        Ok(_) => return Err("request id already in use".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    fs::create_dir_all(REQUESTS).map_err(|e| e.to_string())?;
    fs::write(path, data).map_err(|e| e.to_string())?;
    Ok(id)
}

fn installed_packages_map(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(raw) = env.get("CHRONOLOG_PACKAGES") else {
        return out;
    };
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) {
        for (k, v) in map {
            if let Some(s) = v.as_str() {
                out.insert(k, s.to_string());
            }
        }
    }
    out
}

fn cmd_pkg(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let json_mode = args.iter().any(|a| a == "--json" || a == "-j");
    let pos: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|a| *a != "--json" && *a != "-j")
        .collect();
    let sub = pos.first().copied().unwrap_or("list");
    let pkgs = installed_packages_map(env);

    match sub {
        "list" | "ls" => {
            if json_mode {
                let _ = writeln!(stdout, "{}", serde_json::to_string(&pkgs).unwrap_or_default());
            } else {
                for (name, cas_ref) in &pkgs {
                    let _ = writeln!(stdout, "{name}\t{cas_ref}");
                }
            }
            0
        }
        "info" => {
            let Some(name) = pos.get(1) else {
                let _ = writeln!(stderr, "chronolog pkg info: missing package name");
                return 2;
            };
            let Some(cas_ref) = pkgs.get(*name) else {
                let _ = writeln!(stderr, "chronolog pkg info: package not installed: {name}");
                return 1;
            };
            let lib_dir = format!("/pkg/{name}/lib");
            let has_lib = std::fs::metadata(&lib_dir).map(|m| m.is_dir()).unwrap_or(false);
            let manifest = std::fs::read_to_string(format!("/pkg/{name}/manifest.json"))
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());
            let info = json!({
                "name": name,
                "ref": cas_ref,
                "mount": format!("/pkg/{name}"),
                "hasLib": has_lib,
                "manifest": manifest,
            });
            let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(&info).unwrap_or_default());
            0
        }
        other => {
            let _ = writeln!(stderr, "chronolog pkg: unknown subcommand: {other} (use list|info)");
            2
        }
    }
}

fn cmd_env(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>) -> i32 {
    let json_mode = args.iter().any(|a| a == "--json" || a == "-j");
    let pkgs = installed_packages_map(env);
    if json_mode {
        let obj = json!({
            "cwd": cwd,
            "packages": pkgs,
            "env": env,
        });
        let _ = writeln!(stdout, "{}", serde_json::to_string(&obj).unwrap_or_default());
    } else {
        let _ = writeln!(stdout, "cwd: {cwd}");
        let _ = writeln!(stdout, "packages ({}): {}", pkgs.len(), pkgs.keys().cloned().collect::<Vec<_>>().join(", "));
    }
    0
}

fn cmd_proc(args: &[String], identity: &ProcessIdentity, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut topic = "procs".to_string();
    let mut pos = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if (args[i] == "--topic" || args[i] == "-t") && i + 1 < args.len() {
            topic = args[i + 1].clone();
            i += 2;
        } else {
            pos.push(args[i].as_str());
            i += 1;
        }
    }
    let sub = pos.first().copied().unwrap_or("ps");
    if sub == "send" || sub == "signal" {
        let Some(pid) = pos.get(1).copied() else {
            let _ = writeln!(stderr, "usage: chronolog proc {sub} <pid> <payload-or-signal>");
            return 2;
        };
        let payload = pos.get(2).copied().unwrap_or(if sub == "signal" { "SIGINT" } else { "{}" });
        if !pid.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) {
            let _ = writeln!(stderr, "chronolog proc: invalid pid: {pid}");
            return 2;
        }
        let bus_dir = "/mnt/var/run/bus";
        if let Err(e) = std::fs::create_dir_all(bus_dir) {
            let _ = writeln!(stderr, "chronolog proc: {e}");
            return 1;
        }
        let line = json!({
            "format": "chronolog-bus/v1",
            "topic": topic,
            "op": sub,
            "pid": pid,
            "from": identity.user,
            "fromPrincipal": identity.principal,
            "fromIdentity": identity.kind,
            "payload": payload,
        });
        let bus_file = format!("{bus_dir}/{pid}.ndjson");
        match std::fs::OpenOptions::new().create(true).append(true).open(&bus_file)
            .and_then(|mut f| writeln!(f, "{}", serde_json::to_string(&line).unwrap_or_default()))
        {
            Ok(()) => {
                let _ = writeln!(stdout, "queued {sub} -> {bus_file}");
                return 0;
            }
            Err(e) => {
                let _ = writeln!(stderr, "chronolog proc: {e}");
                return 1;
            }
        }
    }
    let query = match sub {
        "ps" | "list" | "tree" => json!({ "query": "tree", "arguments": {} }),
        "describe" => json!({ "query": "describe", "arguments": {} }),
        other => {
            let _ = writeln!(stderr, "chronolog proc: unknown subcommand: {other} (use ps|list|describe|send|signal)");
            return 2;
        }
    };
    match sdk::query_topic(&topic, &query) {
        Ok(val) => {
            let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            0
        }
        Err(e) => {
            let _ = writeln!(stderr, "chronolog proc: {e}");
            1
        }
    }
}

fn valid_mailbox_user(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

// Mail writes to the shared VFS using the immutable OS-assigned identity captured at process
// startup (never mutable shell $USER). Host consumers auditing provenance should also inspect
// the VFS entry's cryptographic writer metadata.
fn cmd_mail(args: &[String], identity: &ProcessIdentity, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let me = identity.user.as_str();
    let sub = args.first().map(String::as_str).unwrap_or("read");
    let mail_dir = "/mnt/var/mail";
    match sub {
        "send" => {
            let Some(to) = args.get(1).map(String::as_str) else {
                let _ = writeln!(stderr, "usage: chronolog mail send <user> <message...>");
                return 2;
            };
            if !valid_mailbox_user(to) {
                let _ = writeln!(stderr, "chronolog mail: invalid recipient: {to}");
                return 2;
            }
            let body = args.get(2..).map(|s| s.join(" ")).unwrap_or_default();
            if let Err(e) = std::fs::create_dir_all(mail_dir) {
                let _ = writeln!(stderr, "chronolog mail: {e}");
                return 1;
            }
            let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let mbox = format!("{mail_dir}/{to}.mbox");
            let mut entry = format!("From {me} {secs}\n");
            if let Some(principal) = identity.principal.as_deref() {
                entry.push_str(&format!("X-Chronolog-Principal: {principal}\n"));
            }
            entry.push_str(&format!("X-Chronolog-Identity: {}\n", identity.kind));
            entry.push_str(&format!("{body}\n\n"));
            match std::fs::OpenOptions::new().create(true).append(true).open(&mbox)
                .and_then(|mut f| f.write_all(entry.as_bytes()))
            {
                Ok(()) => {
                    let _ = writeln!(stdout, "delivered to {mbox}");
                    0
                }
                Err(e) => {
                    let _ = writeln!(stderr, "chronolog mail: {e}");
                    1
                }
            }
        }
        "read" | "list" => {
            let target = args.get(1).map(String::as_str).unwrap_or(me);
            if !valid_mailbox_user(target) {
                let _ = writeln!(stderr, "chronolog mail: invalid mailbox: {target}");
                return 2;
            }
            let mbox = format!("{mail_dir}/{target}.mbox");
            match std::fs::read_to_string(&mbox) {
                Ok(text) => {
                    let _ = write!(stdout, "{text}");
                    0
                }
                Err(_) => {
                    let _ = writeln!(stdout, "No mail for {target}.");
                    0
                }
            }
        }
        other => {
            let _ = writeln!(stderr, "chronolog mail: unknown subcommand: {other} (use send|read)");
            2
        }
    }
}

// Stage a sudo approval request using the immutable OS-assigned identity captured at process
// startup (never mutable shell $USER). The host approver must independently authorize the
// request and verify the VFS entry's cryptographic author (`createdBy`/`updatedBy`).
fn cmd_sudo(args: &[String], cwd: &str, identity: &ProcessIdentity, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    if args.is_empty() {
        let _ = writeln!(stderr, "usage: chronolog sudo <command...>");
        return 2;
    }
    let user = identity.user.as_str();
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let spool = "/mnt/var/spool/sudo";
    if let Err(e) = std::fs::create_dir_all(spool) {
        let _ = writeln!(stderr, "chronolog sudo: {e}");
        return 1;
    }
    let id = format!("sudo-{secs}-{user}");
    let req_path = format!("{spool}/{id}.json");
    let req = json!({
        "format": "chronolog-sudo-request/v1",
        "id": id,
        "requestedBy": user,
        "requestedByUid": identity.uid,
        "requestedByPrincipal": identity.principal,
        "requestedByIdentity": identity.kind,
        "cwd": cwd,
        "argv": args,
        "requestedAt": secs,
        "status": "pending",
    });
    match std::fs::write(&req_path, serde_json::to_string_pretty(&req).unwrap_or_default() + "\n") {
        Ok(()) => {
            let _ = writeln!(stdout, "sudo approval requested: {id} ({req_path})");
            0
        }
        Err(e) => {
            let _ = writeln!(stderr, "chronolog sudo: {e}");
            1
        }
    }
}

// Builds are local to the log. The publisher must independently authorize the
// branch and verify each output against the settled manifest before publishing.
fn stage_preview(args: &[String], cwd: &str, env: &BTreeMap<String, String>) -> Result<String, String> {
    use std::fs;
    const USAGE: &str = "usage: chronolog preview [dir] [--branch <name>]";
    const IMPORTMAP: &str = "/pkg/tendriller-sdk/lib/importmap.json";
    let mut args = args.iter().map(String::as_str);
    let mut dir = None;
    let mut branch = None;
    while let Some(arg) = args.next() {
        match arg {
            "--branch" if branch.is_none() => branch = Some(args.next().ok_or(USAGE)?),
            path if dir.is_none() && !path.starts_with('-') => dir = Some(path),
            _ => return Err(USAGE.into()),
        }
    }
    let branch = branch.unwrap_or("preview");
    if branch == "main" || branch.len() > 48
        || !branch.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !branch.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_".contains(&b))
    {
        return Err("invalid preview branch".into());
    }
    let page = crate::coreutils::resolve_path(cwd, dir.unwrap_or("."));
    if page != "/mnt" && !page.starts_with("/mnt/") {
        return Err("page directory must be on /mnt".into());
    }
    let out_dir = format!("/.chronolog/preview-output/{branch}");
    let mut argv = vec![
        "tendril-build".into(), "page".into(), page, "--out".into(), format!("/mnt{out_dir}"),
    ];
    if std::path::Path::new(IMPORTMAP).is_file() {
        argv.extend(["--importmap".into(), IMPORTMAP.into()]);
    }
    let result = match installed_packages_map(env).get("tendril-build") {
        Some(program) => sdk::spawn_program(program, &argv, env, cwd, &[]),
        None => sdk::spawn_package("tendril-build", &argv, env, cwd, &[]),
    }.map_err(|e| format!("cannot run /pkg/tendril-build: {e}"))?;
    if result.exit_code != 0 {
        return Err(format!("build failed ({}): {}", result.exit_code, String::from_utf8_lossy(&result.stderr)));
    }
    let report: Value = serde_json::from_slice(&result.stdout).map_err(|_| "invalid build report")?;
    let files = report["files"].as_object().ok_or("missing build output")?;
    if report["ok"] != true || report["protocol"] != "tendriller-page-build/v3-wasm"
        || report["outDir"] != argv[4] || !files.contains_key("index.html")
    {
        return Err("unexpected page build output".into());
    }
    for (path, info) in files {
        if path.contains('\\') || path.chars().any(char::is_control)
            || path.split('/').any(|s| matches!(s, "" | "." | ".."))
        {
            return Err("invalid build path".into());
        }
        let bytes = fs::read(format!("/mnt{out_dir}/{path}")).map_err(|e| e.to_string())?;
        if info["bytes"].as_u64() != Some(bytes.len() as u64)
            || info["sha256"] != sdk::sha256_hex(&bytes)
        {
            return Err(format!("output mismatch: {path}"));
        }
    }
    let intent = json!({
        "format": "chronolog-preview/v1", "topic": "$publications",
        "branch": branch, "outDir": out_dir, "files": files,
    });
    fs::create_dir_all("/mnt/.chronolog/previews").map_err(|e| e.to_string())?;
    fs::write(format!("/mnt/.chronolog/previews/{branch}.json"), intent.to_string()).map_err(|e| e.to_string())?;
    let base = env.get("CHRONOLOG_PAGE_URL").map_or("", String::as_str).trim_end_matches('/');
    Ok(format!("{base}/~{branch}/"))
}
