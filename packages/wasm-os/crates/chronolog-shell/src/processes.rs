//! The processes of the OS beside this one's own job: a game in a window, somebody else's editor. Each stands in a tree
//! of its own, and the OS topic makes the list from the trees (packages/wasm-os/src/processes.ts). Two questions to the
//! log, asked only by who wants to know: a list of what is there, as it was when this run began.
use chronolog_proc_sdk as sdk;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ops::Range;

/// Their numbers: past those of a job's own processes, and below those of the shell's own jobs.
pub const NUMBERS: Range<i32> = 1 << 20..1 << 22;
/// Where a signal for one goes. It leaves with what the run writes, and the process's tree says whether its author may.
const SIGNALS_TOPIC: &str = "chronolog/signals";
/// The signals that a tree knows.
const SIGNALS: [(i32, &str); 8] = [(1, "SIGHUP"), (2, "SIGINT"), (3, "SIGQUIT"), (9, "SIGKILL"), (10, "SIGUSR1"), (12, "SIGUSR2"), (15, "SIGTERM"), (28, "SIGWINCH")];

pub struct Process {
    pub number: i32,
    pub parent: i32,
    pub topic: String,
    /// Its name in the tree.
    pub pid: String,
    pub user: String,
    pub state: String,
    pub args: String,
    /// Whether this user may send it a signal.
    may: bool,
}

/// All of them but the one that this run is, if it is one.
pub fn others(env: &BTreeMap<String, String>) -> Result<Vec<Process>, String> {
    let Some(os) = env.get("CHRONOLOG_OS_TOPIC") else { return Ok(Vec::new()) };
    let own = env.get("CHRONOLOG_PROCESS").and_then(|own| own.split_once(' '));
    let listed = list(os, env)?;
    let text = |process: &Value, field: &str| process[field].as_str().unwrap_or_default().to_string();
    let number = |process: &Value, field: &str| process[field].as_i64().and_then(|n| i32::try_from(n).ok()).unwrap_or(0);
    Ok(listed.as_array().map(Vec::as_slice).unwrap_or_default().iter().map(|process| Process {
        number: number(process, "number"),
        parent: number(process, "ppid"),
        topic: text(process, "topic"),
        pid: text(process, "pid"),
        user: text(process, "user"),
        state: text(process, "state"),
        args: text(process, "args"),
        may: process["may"] == true,
    }).filter(|process| own != Some((&process.topic, &process.pid))).collect())
}

/// The OS's own answer.
pub fn list(os: &str, env: &BTreeMap<String, String>) -> Result<Value, String> {
    let topics = sdk::query_topic("$topics", &Value::Null)?;
    let is_tree = |topic: &&str| *topic == "procs" || topic.starts_with("procs/") || topic.starts_with("proc-tree/");
    let trees: Vec<&str> = topics.as_array().map(Vec::as_slice).unwrap_or_default().iter().filter_map(Value::as_str).filter(is_tree).collect();
    if trees.is_empty() { return Ok(json!([])); }
    let who = json!({ "principal": env.get("CHRONOLOG_PRINCIPAL"), "identity": env.get("CHRONOLOG_IDENTITY"), "admin": env.contains_key("CHRONOLOG_ADMIN") });
    sdk::query_topic(os, &json!({ "query": "processes", "trees": trees, "as": who }))
}

/// Send the process with this number, or name in its tree, the signal `signal`; 0 asks only whether that could be done.
/// The error is what `kill` says.
pub fn signal(env: &BTreeMap<String, String>, target: &str, signal: i32) -> Result<(), String> {
    let number = target.parse::<i32>().ok();
    let mut found = others(env)?.into_iter().filter(|process| number.map_or(process.pid == target, |number| process.number == number));
    let Some(process) = found.next() else { return Err("No such process".into()) };
    if found.next().is_some() { return Err("More than one process has this number".into()); }
    if !process.may { return Err("Operation not permitted".into()); }
    if signal == 0 { return Ok(()); }
    let Some((_, name)) = SIGNALS.iter().find(|(number, _)| *number == signal) else { return Err("This signal goes only to processes of one's own job".into()) };
    // A run that may send none has no right to
    sdk::stage_topic_write(SIGNALS_TOPIC, "signal", &json!({ "topic": process.topic, "pid": process.pid, "signal": name })).map_err(|_| "Operation not permitted".into())
}

/// The number of the signal that is called `name`, of those a tree knows.
pub fn signal_number(name: &str) -> Option<i32> {
    SIGNALS.iter().find(|(number, known)| *known == name || known.strip_prefix("SIG") == Some(name) || number.to_string() == name).map(|(number, _)| *number)
}
