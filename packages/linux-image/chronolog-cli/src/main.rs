//! `chronolog`: Chronolog from inside Linux. The log's SQL database, topic queries, signing,
//! effects, sessions, shared machines, queues and live channels.
//!
//! A static binary (no interpreter, no dynamic loader) because process start-up dominates in an
//! emulated guest: a call is one exec plus one 9P conversation with the host. Each control file
//! under /mnt/chronolog (CHRONOLOG_MOUNT moves the mount) is an RPC per open file: write one JSON
//! request, then read the answer from where the write ended.
//!
//! The interactive SQL shell (`chronolog sql` on a terminal) is a small bash script with readline,
//! `chronolog-sql-shell`, that calls this binary per statement.

mod nscd;
mod svc;

use serde_json::{json, Value};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, IsTerminal, Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Command, ExitCode};

const USAGE: &str = "usage: chronolog COMMAND [ARGS]

  sql [OPTIONS] [SQL [PARAM...]]  run SQL against this machine's log database (see: chronolog sql -h)
  query TOPIC [JSON]              query any topic of the log, e.g. chronolog query vfs '{\"query\":\"stat\",\"arguments\":{\"path\":\"/\"}}'
  intent                          the log, intent and state root this machine runs in
  utc                             the host's UTC clock
  sync-clock                      set the guest clock from the host's
  who                             interactive sessions on this machine
  sign MESSAGE [PURPOSE]          have the host sign MESSAGE (keys never enter the VM)
  effect DESTINATION [JSON]       release an external effect from the last settled write
  vm NAME [--no-wait] [--write TOPIC]... COMMAND...
                                  run COMMAND on the log's shared machine NAME, as you; prints its output.
                                  Inside, it reads the log (query, sql) and writes the drive and each
                                  --write TOPIC (db, db/NAME), all in one fact
  vm-result NAME OPERATION        the reply to an earlier `vm --no-wait`
  queue push NAME [JSON]          append an item to the log's queue NAME
  queue take NAME                 take the oldest free item (exactly one taker gets it); exit 1 if none
  queue done NAME SEQ             finish an item you took
  send CHANNEL [JSON] [--to KEY]  a live message on CHANNEL to everyone listening (or one device)
  recv CHANNEL [--follow]         messages that arrived on CHANNEL since the last recv (JSON lines)
  serve NAME PORT [DESCRIPTION]   offer this machine's PORT to the log's members as the service NAME
  unserve NAME                    stop offering NAME
  services                        the services offered on this log: name, port, who, description
  connect NAME [PORT | -]         reach the service NAME: on 127.0.0.1:PORT (0: any; prints it), or - for stdin/stdout
  nscd [--foreground]             answer user lookups for the machine's other users (a shared machine's)
";

const SQL_USAGE: &str = "usage: chronolog sql [OPTIONS] [SQL [PARAM...]]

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
";

const FORMATS: [&str; 6] = ["table", "json", "jsonl", "csv", "tsv", "line"];
const SQL_SHELL: &str = "/usr/local/libexec/chronolog-sql-shell";
const SESSIONS_DIR: &str = "/run/chronolog/sessions";
const HIDDEN: &str = "name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\'";

/// A failed command: `Error: <message> [<code>]`, exit 1; a usage error exits 2.
struct Fail {
    code: String,
    message: String,
    exit: u8,
}

fn fail(code: &str, message: impl Into<String>) -> Fail {
    Fail { code: code.into(), message: message.into(), exit: 1 }
}

fn usage_error(message: impl Into<String>) -> Fail {
    Fail { code: String::new(), message: message.into(), exit: 2 }
}

type Res<T> = Result<T, Fail>;

fn mount() -> String {
    env::var("CHRONOLOG_MOUNT").unwrap_or_else(|_| "/mnt".into())
}

fn control(rel: &str) -> Res<String> {
    let path = format!("{}/chronolog/{rel}", mount());
    if fs::metadata(&path).is_ok() {
        Ok(path)
    } else {
        Err(fail("chronolog:unavailable", format!("{path} is missing: is the Chronolog 9P share mounted at {}?", mount())))
    }
}

/// One conversation on one open control file: the request, then the answer bytes.
fn rpc(rel: &str, request: &[u8]) -> Res<Vec<u8>> {
    let path = control(rel)?;
    let io_fail = |e: io::Error| fail("chronolog:io", format!("{path}: {e}"));
    let mut file = OpenOptions::new().read(true).write(true).open(&path).map_err(io_fail)?;
    file.write_all(request).map_err(io_fail)?;
    let mut answer = Vec::new();
    file.read_to_end(&mut answer).map_err(io_fail)?;
    Ok(answer)
}

/// A JSON control file: the answer when it says `ok`, else its `code` and `error`.
fn rpc_json(rel: &str, request: &Value) -> Res<(Value, String)> {
    let raw = rpc(rel, request.to_string().as_bytes())?;
    let text = String::from_utf8_lossy(&raw).trim_end().to_string();
    let answer: Value = serde_json::from_str(&text)
        .map_err(|_| fail("chronolog:bad_answer", format!("unexpected answer: {}", text.chars().take(200).collect::<String>())))?;
    if answer["ok"] != Value::Bool(true) {
        let code = answer["code"].as_str().unwrap_or("chronolog:error");
        let message = answer["error"].as_str().or(answer["reason"].as_str()).unwrap_or("request failed");
        return Err(fail(code, message));
    }
    Ok((answer, text))
}

fn read_control(rel: &str) -> Res<String> {
    let path = control(rel)?;
    fs::read_to_string(&path).map_err(|e| fail("chronolog:io", format!("{path}: {e}")))
}

// --- sql ------------------------------------------------------------------------------------

struct SqlOptions {
    db: Option<String>,
    format: String,
    dry_run: bool,
    verbose: bool,
}

/// Whole numbers and decimals become numbers, unless they have leading zeros (`007`).
fn param(text: &str) -> Value {
    let body = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = match body.find(['e', 'E']) {
        Some(i) => (&body[..i], Some(&body[i + 1..])),
        None => (body, None),
    };
    let (int, frac) = match mantissa.find('.') {
        Some(i) => (&mantissa[..i], Some(&mantissa[i + 1..])),
        None => (mantissa, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let int_ok = digits(int) && (int == "0" || !int.starts_with('0'));
    let frac_ok = frac.map_or(true, digits);
    let exp_ok = exponent.map_or(true, |e| digits(e.strip_prefix(['+', '-']).unwrap_or(e)));
    if !(int_ok && frac_ok && exp_ok) {
        return Value::String(text.into());
    }
    if frac.is_none() && exponent.is_none() {
        if let Ok(n) = text.parse::<i64>() {
            return json!(n);
        }
    }
    match text.parse::<f64>() {
        Ok(f) if f.is_finite() => json!(f),
        _ => Value::String(text.into()),
    }
}

/// Run SQL through /chronolog/db/sql: rows to stdout, the op id of a write to stderr when asked.
fn sql_run(opts: &SqlOptions, sql: &str, params: &[String]) -> Res<u8> {
    let mut request = json!({
        "sql": sql,
        "format": opts.format,
        "dryRun": opts.dry_run,
        "params": params.iter().map(|p| param(p)).collect::<Vec<_>>(),
    });
    if let Some(db) = &opts.db {
        request["db"] = json!(db);
    }
    let raw = rpc("db/sql", request.to_string().as_bytes())?;
    let split = raw.iter().position(|&b| b == b'\n').unwrap_or(raw.len());
    let status = String::from_utf8_lossy(&raw[..split]).to_string();
    let body = raw.get(split + 1..).unwrap_or(&[]);
    if let Some(n) = status.strip_prefix("ok rows=") {
        let mut out = io::stdout().lock();
        let _ = out.write_all(body);
        if opts.format == "table" && io::stdout().is_terminal() {
            let _ = writeln!(out, "({n} row{})", if n == "1" { "" } else { "s" });
        }
        Ok(0)
    } else if let Some(rest) = status.strip_prefix("ok op=") {
        if opts.verbose || io::stderr().is_terminal() {
            let op = rest.split(' ').next().unwrap_or("");
            if op == "dry-run" {
                eprintln!("ok (dry run, nothing written)");
            } else {
                eprintln!("ok  op {}", &op[..op.len().min(16)]);
            }
        }
        Ok(0)
    } else if let Some(code) = status.strip_prefix("error ") {
        Err(fail(code, String::from_utf8_lossy(body).trim_end()))
    } else {
        Err(fail("chronolog:bad_answer", format!("unexpected answer: {status}")))
    }
}

/// The first (only) column of each row of a one-column query.
fn sql_column(opts: &SqlOptions, sql: &str, params: &[String]) -> Res<Vec<String>> {
    let mut request = json!({ "sql": sql, "params": params });
    if let Some(db) = &opts.db {
        request["db"] = json!(db);
    }
    let (answer, _) = rpc_json("db/query", &request)?;
    let rows = answer["rows"].as_array().cloned().unwrap_or_default();
    Ok(rows
        .iter()
        .filter_map(|r| r.get(0))
        .map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()))
        .collect())
}

fn sql_dot(opts: &SqlOptions, name: &str, arg: Option<&str>) -> Res<u8> {
    match name {
        ".tables" => {
            let names = sql_column(opts, &format!("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND {HIDDEN} ORDER BY name"), &[])?;
            println!("{}", names.join("  "));
        }
        ".schema" => {
            let (filter, params) = match arg {
                Some(t) => (" AND (name = ? OR tbl_name = ?)", vec![t.to_string(), t.to_string()]),
                None => ("", vec![]),
            };
            let sql = format!("SELECT sql || ';' FROM sqlite_master WHERE sql IS NOT NULL AND {HIDDEN}{filter} ORDER BY type DESC, name");
            for stmt in sql_column(opts, &sql, &params)? {
                println!("{stmt}");
            }
        }
        ".help" => print!(
            ".tables              list tables\n.schema [TABLE]      show CREATE statements\n\
             .mode MODE           table | json | jsonl | csv | tsv | line (in the shell)\n.quit                leave the shell\n"
        ),
        _ => return Err(usage_error(format!("unknown command {name} (try .help)"))),
    }
    Ok(0)
}

fn cmd_sql(args: &[String]) -> Res<u8> {
    let mut opts = SqlOptions { db: None, format: "table".into(), dry_run: false, verbose: false };
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let value = |i: usize| args.get(i + 1).cloned().ok_or_else(|| usage_error(format!("chronolog sql: {a} needs a value")));
        match a {
            "-h" | "--help" => {
                print!("{SQL_USAGE}");
                return Ok(0);
            }
            "-d" | "--db" => {
                opts.db = Some(value(i)?);
                i += 1;
            }
            "--mode" => {
                opts.format = value(i)?;
                i += 1;
            }
            "-n" | "--dry-run" => opts.dry_run = true,
            "-v" | "--verbose" => opts.verbose = true,
            "--" => {
                i += 1;
                break;
            }
            _ if a.starts_with("--db=") => opts.db = Some(a["--db=".len()..].into()),
            _ if a.starts_with("--") && FORMATS.contains(&&a[2..]) => opts.format = a[2..].into(),
            _ if a.starts_with('-') && a.len() > 1 && param(a).is_string() => {
                return Err(usage_error(format!("chronolog sql: unknown option {a} (see chronolog sql -h)")));
            }
            _ => break,
        }
        i += 1;
    }
    if !FORMATS.contains(&opts.format.as_str()) {
        return Err(usage_error(format!("chronolog sql: unknown format {} ({})", opts.format, FORMATS.join(", "))));
    }
    let rest = &args[i..];
    if rest.is_empty() {
        if io::stdin().is_terminal() {
            // The interactive shell wants readline: hand over to it.
            let mut shell = Command::new(SQL_SHELL);
            shell.args(&args[..i]);
            let err = shell.exec();
            return Err(fail("chronolog:shell", format!("{SQL_SHELL}: {err}")));
        }
        let mut script = String::new();
        io::stdin().read_to_string(&mut script).map_err(|e| fail("chronolog:io", e.to_string()))?;
        if script.trim().is_empty() {
            return Err(Fail { code: "sql:invalid".into(), message: "no SQL given".into(), exit: 2 });
        }
        return sql_run(&opts, &script, &[]);
    }
    if rest[0].starts_with('.') {
        return sql_dot(&opts, &rest[0], rest.get(1).map(String::as_str));
    }
    sql_run(&opts, &rest[0], &rest[1..])
}

// --- the rest -------------------------------------------------------------------------------

fn cmd_who() -> Res<u8> {
    let mut names: Vec<_> = match fs::read_dir(SESSIONS_DIR) {
        Ok(dir) => dir.filter_map(|e| e.ok()).map(|e| e.path()).collect(),
        Err(_) => return Ok(0),
    };
    names.sort();
    let mut out = io::stdout().lock();
    for path in names {
        let Ok(text) = fs::read_to_string(&path) else { continue };
        let Ok(r) = serde_json::from_str::<Value>(&text) else { continue };
        let since = r["since"].as_f64().unwrap_or(0.0) as i64;
        let day = since.rem_euclid(86_400);
        let tty = r["tty"].as_str().unwrap_or("");
        let _ = writeln!(
            out,
            "{:<16} {:<12} {:02}:{:02} {}",
            r["user"].as_str().unwrap_or("?"),
            tty.strip_prefix("/dev/").unwrap_or(tty),
            day / 3600,
            (day / 60) % 60,
            r["from"].as_str().unwrap_or("")
        );
    }
    Ok(0)
}

fn json_arg(text: Option<&String>, what: &str) -> Res<Value> {
    match text {
        None => Ok(Value::Null),
        Some(t) => serde_json::from_str(t).map_err(|e| usage_error(format!("chronolog: {what} is not JSON: {e}"))),
    }
}

// --- shared machines, queues, channels ----------------------------------------------------

fn sleep_ms(ms: u64) {
    std::thread::sleep(std::time::Duration::from_millis(ms));
}

/// Print a shared machine's reply and exit with its code.
fn print_vm_reply(r: &Value) -> u8 {
    print!("{}", r["stdout"].as_str().unwrap_or(""));
    eprint!("{}", r["stderr"].as_str().unwrap_or(""));
    let _ = io::stdout().flush();
    r["exitCode"].as_i64().map(|c| c.clamp(0, 255) as u8).unwrap_or(1)
}

fn wait_vm(name: &str, operation: &str) -> Res<u8> {
    let mut delay = 100;
    loop {
        let (r, _) = rpc_json("vm/result", &json!({ "name": name, "operationId": operation }))?;
        if r["status"] == "done" {
            return Ok(print_vm_reply(&r));
        }
        sleep_ms(delay);
        delay = (delay * 3 / 2).min(1000);
    }
}

fn cmd_vm(rest: &[String]) -> Res<u8> {
    let usage = || usage_error("usage: chronolog vm NAME [--no-wait] [--write TOPIC]... COMMAND [ARG...]");
    let name = rest.first().ok_or_else(usage)?;
    let mut argv: Vec<String> = rest[1..].to_vec();
    let mut no_wait = false;
    let mut writes: Vec<String> = Vec::new();
    loop {
        match argv.first().map(String::as_str) {
            Some("--no-wait") => {
                no_wait = true;
                argv.remove(0);
            }
            Some("--write") if argv.len() > 1 => {
                writes.push(argv[1].clone());
                argv.drain(..2);
            }
            _ => break,
        }
    }
    if argv.is_empty() {
        return Err(usage());
    }
    let mut request = json!({ "name": name, "argv": argv });
    if !writes.is_empty() {
        request["writes"] = json!(writes);
    }
    if !io::stdin().is_terminal() && env::var("CHRONOLOG_VM_STDIN").as_deref() != Ok("0") {
        let mut stdin = Vec::new();
        let _ = io::stdin().read_to_end(&mut stdin);
        if !stdin.is_empty() {
            request["stdin"] = json!(String::from_utf8_lossy(&stdin));
        }
    }
    let (asked, _) = rpc_json("vm/request", &request)?;
    let operation = asked["operationId"].as_str().unwrap_or("").to_string();
    if no_wait {
        println!("{operation}");
        return Ok(0);
    }
    wait_vm(name, &operation)
}

fn cmd_queue(rest: &[String]) -> Res<u8> {
    let usage = || usage_error("usage: chronolog queue push NAME [JSON] | take NAME | done NAME SEQ");
    let (op, name) = match (rest.first(), rest.get(1)) {
        (Some(op), Some(name)) => (op.as_str(), name),
        _ => return Err(usage()),
    };
    match op {
        "push" => {
            rpc_json("ipc/push", &json!({ "queue": name, "data": json_arg(rest.get(2), "the item")? }))?;
            Ok(0)
        }
        "take" => {
            let (r, _) = rpc_json("ipc/take", &json!({ "queue": name }))?;
            if r["item"].is_null() {
                return Ok(1);
            }
            println!("{}", r["item"]);
            Ok(0)
        }
        "done" => {
            let seq: u64 = rest.get(2).and_then(|t| t.parse().ok()).ok_or_else(usage)?;
            rpc_json("ipc/done", &json!({ "queue": name, "seq": seq }))?;
            Ok(0)
        }
        _ => Err(usage()),
    }
}

fn cmd_send(rest: &[String]) -> Res<u8> {
    let usage = || usage_error("usage: chronolog send CHANNEL [JSON] [--to KEY]");
    let channel = rest.first().ok_or_else(usage)?;
    let mut data = Value::Null;
    let mut to = Value::Null;
    let mut i = 1;
    while i < rest.len() {
        if rest[i] == "--to" {
            to = json!(rest.get(i + 1).ok_or_else(usage)?);
            i += 2;
        } else {
            data = json_arg(Some(&rest[i]), "the message")?;
            i += 1;
        }
    }
    rpc_json("ipc/send", &json!({ "channel": channel, "data": data, "to": to }))?;
    Ok(0)
}

fn cmd_recv(rest: &[String]) -> Res<u8> {
    let channel = rest.first().ok_or_else(|| usage_error("usage: chronolog recv CHANNEL [--follow]"))?;
    let follow = rest.iter().any(|a| a == "--follow" || a == "-f");
    loop {
        let (r, _) = rpc_json("ipc/recv", &json!({ "channel": channel }))?;
        let messages = r["messages"].as_array().cloned().unwrap_or_default();
        for m in &messages {
            println!("{m}");
        }
        let _ = io::stdout().flush();
        if !follow {
            return Ok(0);
        }
        if messages.is_empty() {
            sleep_ms(200);
        }
    }
}

fn run(args: &[String]) -> Res<u8> {
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    let rest = args.get(1..).unwrap_or(&[]);
    match cmd {
        "sql" => cmd_sql(rest),
        "query" => {
            let topic = rest.first().ok_or_else(|| usage_error("usage: chronolog query TOPIC [JSON]"))?;
            let (answer, _) = rpc_json("log/query", &json!({ "topic": topic, "query": json_arg(rest.get(1), "the query")? }))?;
            println!("{}", answer["value"]);
            Ok(0)
        }
        "intent" | "utc" => {
            print!("{}", read_control(cmd)?);
            Ok(0)
        }
        "sync-clock" => {
            let utc = read_control("utc")?;
            let epoch = utc.split_whitespace().next().unwrap_or("0").to_string();
            let _ = Command::new("date").args(["-u", "-s", &format!("@{epoch}")]).output();
            println!("synced_utc={epoch}");
            Ok(0)
        }
        "who" => cmd_who(),
        "nscd" => nscd::cmd_nscd(&mount(), rest).map_err(|e| fail("chronolog:nscd", e.to_string())),
        "serve" => match (rest.first(), rest.get(1)) {
            (Some(name), Some(port)) => {
                let port: u16 = port.parse().map_err(|_| usage_error("usage: chronolog serve NAME PORT [DESCRIPTION]"))?;
                let mut req = json!({ "name": name, "port": port });
                if let Some(d) = rest.get(2) {
                    req["description"] = json!(d);
                }
                rpc_json("svc/offer", &req)?;
                println!("serving {name} from port {port}");
                Ok(0)
            }
            _ => Err(usage_error("usage: chronolog serve NAME PORT [DESCRIPTION]")),
        },
        "unserve" => {
            let name = rest.first().ok_or_else(|| usage_error("usage: chronolog unserve NAME"))?;
            rpc_json("svc/withdraw", &json!({ "name": name }))?;
            Ok(0)
        }
        "services" => {
            let (r, _) = rpc_json("svc/list", &json!({}))?;
            print!("{}", svc::render_services(&r["services"]));
            Ok(0)
        }
        "connect" => svc::cmd_connect(rest).map_err(|e| fail("chronolog:connect", e.to_string())),
        "sign" => {
            let message = rest.first().ok_or_else(|| usage_error("usage: chronolog sign MESSAGE [PURPOSE]"))?;
            let purpose = rest.get(1).map(String::as_str).unwrap_or("guest-cli");
            let (_, text) = rpc_json("secrets/sign", &json!({ "message": message, "purpose": purpose }))?;
            println!("{text}");
            Ok(0)
        }
        "effect" => {
            let destination = rest.first().ok_or_else(|| usage_error("usage: chronolog effect DESTINATION [JSON]"))?;
            let (_, text) = rpc_json("effects/submit", &json!({ "destination": destination, "payload": json_arg(rest.get(1), "the payload")? }))?;
            println!("{text}");
            Ok(0)
        }
        "vm" => cmd_vm(rest),
        "vm-result" => match (rest.first(), rest.get(1)) {
            (Some(name), Some(op)) => wait_vm(name, op),
            _ => Err(usage_error("usage: chronolog vm-result NAME OPERATION")),
        },
        "queue" => cmd_queue(rest),
        "send" => cmd_send(rest),
        "recv" => cmd_recv(rest),
        "help" | "-h" | "--help" => {
            print!("{USAGE}");
            Ok(0)
        }
        _ => {
            eprint!("{USAGE}");
            Ok(2)
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(code) => ExitCode::from(code),
        Err(f) => {
            if f.code.is_empty() {
                eprintln!("{}", f.message);
            } else {
                eprintln!("Error: {} [{}]", f.message, f.code);
            }
            ExitCode::from(f.exit)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::param;
    use serde_json::json;

    #[test]
    fn params_are_numbers_only_when_they_read_as_numbers() {
        assert_eq!(param("42"), json!(42));
        assert_eq!(param("-7"), json!(-7));
        assert_eq!(param("0"), json!(0));
        assert_eq!(param("3.5"), json!(3.5));
        assert_eq!(param("1e3"), json!(1000.0));
        assert_eq!(param("9007199254740993"), json!(9007199254740993_i64));
        for text in ["007", "0x10", "1.", ".5", "1e", "+", "", "abc", "12abc", "NaN", "inf", "1_000", "-"] {
            assert_eq!(param(text), json!(text), "{text:?} stays text");
        }
    }
}
