//! In-process `chronolog` CLI over `chronolog_proc` Wasm host imports.
//!
//! Subcommands:
//!   chronolog sql [--db <topic>] [--json] <query> [params...]
//!   chronolog exec [--db <topic>] <sql> [params...]
//!   chronolog query <topic> [json-query]
//!   chronolog source [--topic <topic>] <summary|refs|resolve|log> [args...]
//!   chronolog cas <get|put> ...
//!   chronolog fetch <https-url> [--id <id>] [--secret secret:<name>]
//!   chronolog pkg [list|info <name>] [--json]
//!   chronolog env [--json]
//!   chronolog proc [ps|list|describe] [--topic <procs>]
//!   chronolog utc

use chronolog_proc_sdk as sdk;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn run(
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdin: &[u8],
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> i32 {
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" || args[0] == "help" {
        let _ = writeln!(
            stdout,
            "usage: chronolog <sql|exec|query|source|cas|fetch|pkg|env|proc|utc> [args...]"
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
        "proc" => cmd_proc(&args[1..], stdout, stderr),
        "fetch" => match stage_fetch(&args[1..]) {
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
fn stage_fetch(args: &[String]) -> Result<String, String> {
    use std::fs;
    const REQUESTS: &str = "/mnt/.chronolog/requests";
    const USAGE: &str = "usage: chronolog fetch <https-url> [--id <id>] [--secret secret:<name>]";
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
    while let Some(opt) = args.next() {
        let value = args.next().ok_or(USAGE)?;
        match opt {
            "--id" if id.is_none() && valid_name(value) => id = Some(value.to_owned()),
            "--secret" if secret.is_none() && value.strip_prefix("secret:").is_some_and(valid_name) => {
                secret = Some(value);
            }
            _ => return Err(USAGE.into()),
        }
    }

    let mut request = json!({ "format": "chronolog-http/v1", "url": url });
    if let Some(handle) = secret {
        request["secret"] = json!(handle);
    }
    let id = id.unwrap_or_else(|| sdk::sha256_hex(request.to_string().as_bytes()));
    if !valid_name(&id) { return Err("cannot hash request".into()); }
    request["id"] = json!(id);
    let path = format!("{REQUESTS}/{id}.json");
    let data = request.to_string();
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

fn cmd_proc(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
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
    let query = match sub {
        "ps" | "list" | "tree" => json!({ "query": "tree", "arguments": {} }),
        "describe" => json!({ "query": "describe", "arguments": {} }),
        other => {
            let _ = writeln!(stderr, "chronolog proc: unknown subcommand: {other} (use ps|list|describe)");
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
