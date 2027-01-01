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
//!   chronolog pkg [list|search [word...]|info <name>] [--json]   (also bare `pkg`)
//!   chronolog pkg add <package...> | remove <package...>   (asks for a root run, as `sudo` does)
//!   chronolog pkg install <name> <cas-ref> [description...] | install <name>=<cas-ref>...   (root only)
//!   chronolog sudo [--topic <sudo>] <command...> | --vote <id> yes|no   (also bare `sudo`)
//!   chronolog env [--json]
//!   chronolog proc [ps|list|signal <pid> <signal>]   (all processes of the OS)
//!   chronolog proc [--topic <procs>] <ps|describe|send|signal> ...   (those of one tree)
//!   chronolog utc

use crate::input::Input;
use crate::pkg;
use crate::processes;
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
    stdin: &Input,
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
        "shown" => cmd_shown(&args[1..], env.get("CHRONOLOG_SHOWN").map_or("[]", String::as_str), stdout, stderr),
        "source" => cmd_source(&args[1..], stdout, stderr),
        "cas" => cmd_cas(&args[1..], stdin, stdout, stderr),
        "pkg" => pkg::run(&args[1..], cwd, env, std::fs::read_to_string(pkg::LIST).ok().as_deref(), stdout, stderr),
        "env" => cmd_env(&args[1..], cwd, env, stdout),
        "proc" => cmd_proc(&args[1..], env, stdout, stderr),
        "mail" => cmd_mail(&args[1..], identity, stdout, stderr),
        "sudo" => cmd_sudo(&args[1..], cwd, env, stdout, stderr),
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

/// Rows of another domain (shown-rows.ts), one JSON value a line. Those that didn't come with the
/// command are asked for: then nothing of the run applies, and it is started again with them.
fn cmd_shown(args: &[String], shown: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (Some(domain), true) = (args.first(), args.len() > 1) else {
        let _ = writeln!(stderr, "chronolog shown: usage: chronolog shown <domain> <path as JSON>...   (a step of bytes: {{\"hex\": \"..\"}})");
        return 2;
    };
    let Ok(parts) = serde_json::from_str::<Vec<Value>>(shown) else {
        let _ = writeln!(stderr, "chronolog shown: CHRONOLOG_SHOWN is not what the OS sets");
        return 1;
    };
    let rows: Vec<&Value> = parts
        .iter()
        .filter(|part| part["of"] == json!(["self", domain]) || part["of"] == json!(domain))
        .filter_map(|part| part["rows"].as_array())
        .flatten()
        .collect();
    let mut code = 0;
    for text in &args[1..] {
        let Ok(Value::Array(path)) = serde_json::from_str::<Value>(text) else {
            let _ = writeln!(stderr, "chronolog shown: not a path: {text}");
            return 2;
        };
        // As the log names a step: bytes by their lowercase hex
        let named = Value::Array(path.iter().map(|step| step.get("hex").unwrap_or(step).clone()).collect());
        if let Some(row) = rows.iter().find(|row| row["path"] == named) {
            let _ = writeln!(stdout, "{}", row["value"]);
        } else if let Err(e) = sdk::stage_topic_write("chronolog/shown", "want", &json!({ "domain": domain, "path": path })) {
            let _ = writeln!(stderr, "chronolog shown: {domain} is not offered to this command ({e})");
            return 1;
        } else {
            code = 1;
        }
    }
    code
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

fn cmd_cas(args: &[String], stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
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
fn stage_fetch(args: &[String], stdin: &Input) -> Result<String, String> {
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

    let verb = method.as_deref().unwrap_or(if body.is_some() || body_ref.is_some() { "POST" } else { "GET" });
    if verb == "GET" && (body.is_some() || body_ref.is_some()) {
        return Err("GET does not accept a body".into());
    }
    let mut request = json!({ "format": "chronolog-http/v2", "url": url, "method": verb });
    if let Some(value) = body {
        request["body"] = value;
    }
    if let Some(reference) = body_ref {
        request["bodyRef"] = json!(reference);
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

pub(crate) fn installed_packages_map(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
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

fn topic_args<'a>(args: &'a [String], default: &'a str) -> Result<(&'a str, &'a [String]), &'static str> {
    match args.first().map(String::as_str) {
        Some("--topic" | "-t") => args.get(1).map(|name| (name.as_str(), &args[2..])).ok_or("missing topic name"),
        _ => Ok((default, args)),
    }
}

pub(crate) fn stage_command(topic: &str, action: &str, input: Value, label: &str, success: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    match sdk::stage_topic_write(topic, action, &input) {
        Ok(()) => {
            let _ = writeln!(stdout, "{success}");
            0
        }
        Err(e) => {
            let _ = writeln!(stderr, "chronolog {label}: {e}");
            1
        }
    }
}

fn cmd_proc(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let everywhere = !matches!(args.first().map(String::as_str), Some("--topic" | "-t"));
    let (topic, args) = match topic_args(args, "procs") {
        Ok(v) => v,
        Err(e) => { let _ = writeln!(stderr, "chronolog proc: {e}"); return 2; }
    };
    let sub = args.first().map(String::as_str).unwrap_or("ps");
    if matches!(sub, "send" | "signal") {
        let Some(pid) = args.get(1) else {
            let _ = writeln!(stderr, "usage: chronolog proc {sub} <pid> <payload-or-signal>");
            return 2;
        };
        if pid.is_empty() || pid.len() > 64 || !pid.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) {
            let _ = writeln!(stderr, "chronolog proc: invalid pid: {pid}");
            return 2;
        }
        let payload = args.get(2).map(String::as_str).unwrap_or(if sub == "signal" { "SIGINT" } else { "{}" });
        if everywhere && sub == "signal" {
            let Some(number) = processes::signal_number(payload) else {
                let _ = writeln!(stderr, "chronolog proc: unknown signal: {payload}");
                return 2;
            };
            return match processes::signal(env, pid, number) {
                Ok(()) => { let _ = writeln!(stdout, "staged signal -> {pid}"); 0 }
                Err(why) => { let _ = writeln!(stderr, "chronolog proc: {pid}: {why}"); 1 }
            };
        }
        let (action, input) = if sub == "signal" {
            ("signal", json!({ "pid": pid, "signal": payload }))
        } else {
            ("deliver", json!({ "pid": pid, "data": payload }))
        };
        return stage_command(topic, action, input, "proc", &format!("staged {sub} -> {topic}/{pid}"), stdout, stderr);
    }
    let query = match sub {
        "ps" | "list" | "tree" => "tree",
        "describe" => "describe",
        other => {
            let _ = writeln!(stderr, "chronolog proc: unknown subcommand: {other} (use ps|list|describe|send|signal)");
            return 2;
        }
    };
    let answer = match env.get("CHRONOLOG_OS_TOPIC").filter(|_| everywhere && query == "tree") {
        Some(os) => processes::list(os, env),
        None => sdk::query_topic(topic, &json!({ "query": query, "arguments": {} })),
    };
    match answer {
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
    let mut bytes = name.bytes();
    name.len() <= 32 && bytes.next().is_some_and(|b| b.is_ascii_lowercase() || b == b'_') &&
        bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

fn cmd_mail(args: &[String], identity: &ProcessIdentity, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (topic, args) = match topic_args(args, "mail") {
        Ok(v) => v,
        Err(e) => { let _ = writeln!(stderr, "chronolog mail: {e}"); return 2; }
    };
    let sub = args.first().map(String::as_str).unwrap_or("read");
    match sub {
        "send" => {
            let Some(to) = args.get(1) else {
                let _ = writeln!(stderr, "usage: chronolog mail send <user> <message...>");
                return 2;
            };
            if !valid_mailbox_user(to) {
                let _ = writeln!(stderr, "chronolog mail: invalid recipient: {to}");
                return 2;
            }
            stage_command(topic, "send", json!({ "to": to, "body": args[2..].join(" ") }), "mail",
                &format!("staged mail to {to}"), stdout, stderr)
        }
        "read" | "list" => {
            let target = args.get(1).map(String::as_str).unwrap_or(&identity.user);
            if !valid_mailbox_user(target) {
                let _ = writeln!(stderr, "chronolog mail: invalid mailbox: {target}");
                return 2;
            }
            match sdk::query_topic(topic, &json!({ "query": "mailbox", "arguments": { "to": target } })) {
                Ok(messages) if messages.as_array().is_some_and(Vec::is_empty) => {
                    let _ = writeln!(stdout, "No mail for {target}.");
                    0
                }
                Ok(messages) if messages.is_array() => {
                    let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(&messages).unwrap_or_default());
                    0
                }
                Ok(_) => { let _ = writeln!(stderr, "chronolog mail: bind the {topic} mail topic first"); 1 }
                Err(e) => { let _ = writeln!(stderr, "chronolog mail: {e}"); 1 }
            }
        }
        // Those it names, or all that are unread now. Only then may they go when the mailbox is full
        "mark-read" => {
            const MOST: usize = 500;
            let target = &identity.user;
            let (ids, more) = if args.len() > 1 {
                (args[1..].to_vec(), 0)
            } else {
                let messages = match sdk::query_topic(topic, &json!({ "query": "mailbox", "arguments": { "to": target } })) {
                    Ok(Value::Array(messages)) => messages,
                    Ok(_) => { let _ = writeln!(stderr, "chronolog mail: bind the {topic} mail topic first"); return 1; }
                    Err(e) => { let _ = writeln!(stderr, "chronolog mail: {e}"); return 1; }
                };
                let unread: Vec<&Value> = messages.iter().filter(|m| m["readMs"].is_null()).collect();
                if unread.is_empty() {
                    let _ = writeln!(stdout, "No unread mail for {target}.");
                    return 0;
                }
                let ids: Vec<String> = unread.iter().filter_map(|m| m["id"].as_str()).take(MOST).map(String::from).collect();
                if ids.is_empty() {
                    let _ = writeln!(stderr, "chronolog mail: the {topic} topic has an older program (upgradeOsServices brings this one)");
                    return 1;
                }
                let more = unread.len() - ids.len();
                (ids, more)
            };
            let rest = if more > 0 { format!("; {more} more are unread") } else { String::new() };
            stage_command(topic, "read", json!({ "ids": ids }), "mail", &format!("marked {} as read{rest}", ids.len()), stdout, stderr)
        }
        other => {
            let _ = writeln!(stderr, "chronolog mail: unknown subcommand: {other} (use send|read|mark-read)");
            2
        }
    }
}

/// Votes needed for a request: a majority of the people present, the requester included.
pub(crate) fn sudo_quorum(env: &BTreeMap<String, String>) -> (u32, u32) {
    let present = env.get("CHRONOLOG_PRESENT").and_then(|n| n.trim().parse::<u32>().ok()).unwrap_or(1).clamp(1, 127);
    (present, (present / 2 + 1).min(64))
}

fn cmd_sudo(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (topic, args) = match topic_args(args, "sudo") {
        Ok(v) => v,
        Err(e) => { let _ = writeln!(stderr, "sudo: {e}"); return 2; }
    };
    if args.first().map(String::as_str) == Some("--vote") {
        let approve = match args.get(2).map(String::as_str) {
            Some("yes" | "y") => true,
            Some("no" | "n") => false,
            _ => {
                let _ = writeln!(stderr, "usage: sudo --vote <request-id> yes|no");
                return 2;
            }
        };
        if args.len() != 3 {
            let _ = writeln!(stderr, "usage: sudo --vote <request-id> yes|no");
            return 2;
        }
        let verdict = if approve { "yes" } else { "no" };
        return stage_command(topic, "vote", json!({ "id": args[1], "approve": approve }), "sudo",
            &format!("sudo: your {verdict} vote is cast when this command commits"), stdout, stderr);
    }
    let args = if args.first().map(String::as_str) == Some("--") { &args[1..] } else { args };
    if args.is_empty() {
        let _ = writeln!(stderr, "usage: sudo <command...> | sudo --vote <request-id> yes|no");
        return 2;
    }
    stage_sudo_request(topic, args, &args.join(" "), cwd, env, stdout, stderr)
}

/// Ask the people present to approve a root run of `argv`, telling them about `shown`.
pub(crate) fn stage_sudo_request(topic: &str, argv: &[String], shown: &str, cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (present, quorum) = sudo_quorum(env);
    let next = if quorum <= 1 {
        format!("sudo: only you are present, so your own vote approves `{shown}`; it runs as root next")
    } else {
        let others = present - 1;
        let people = if others == 1 { "person" } else { "people" };
        format!("sudo: asked {others} other {people} present to approve `{shown}`; waiting for votes ({quorum} of {present} needed, yours included)")
    };
    stage_command(topic, "request", json!({ "cwd": cwd, "argv": argv, "quorum": quorum }), "sudo", &next, stdout, stderr)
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
        None => sdk::spawn_package("tendril-build", &argv, env, cwd, sdk::Stdin::Bytes(&[])),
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
