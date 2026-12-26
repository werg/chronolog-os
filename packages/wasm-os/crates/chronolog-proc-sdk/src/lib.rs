//! Safe Rust bindings for the `chronolog_proc` Wasm host import surface provided by
//! Chronolog's `wasi-proc-v3` derivation runtime.
//!
//! Zero 9P, zero vsock, zero subprocesses: every call invokes the host jet or
//! log query/staging surface directly across linear memory.

use serde_json::{json, Value};

pub mod content_list;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    #[link_name = "await_http"]
    fn host_await_http(ptr: i32, len: i32) -> i32;
    #[link_name = "await_input"]
    fn host_await_input(timeout: i32) -> i32;
    #[link_name = "poll_event"]
    fn host_poll_event(ptr: i32, cap: i32) -> i32;
    #[link_name = "tty_size"]
    fn host_tty_size() -> i32;
    #[link_name = "present_frame"]
    fn host_present_frame(ptr: i32, len: i32) -> i32;
    fn last_out_len() -> i32;
    fn read_last_out(out_ptr: i32, out_cap: i32) -> i32;
    fn sha256(ptr: i32, len: i32, out_hex_ptr: i32) -> i32;
    fn sha1(ptr: i32, len: i32, out_hex_ptr: i32) -> i32;
    fn deflate_raw(ptr: i32, len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn inflate_raw(ptr: i32, len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn cas_get(hash_ptr: i32, hash_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn cas_put(bytes_ptr: i32, bytes_len: i32, links_ptr: i32, links_len: i32, out_hash_ptr: i32) -> i32;
    fn log_query(topic_ptr: i32, topic_len: i32, q_ptr: i32, q_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn user_lookup(name_ptr: i32, name_len: i32, uid: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn topic_write(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32) -> i32;
    fn sql_query(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn sql_exec(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32) -> i32;
    fn source_query(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn source_push(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32) -> i32;
    fn spawn(req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
mod host_stub {
    pub unsafe fn host_present_frame(_ptr: i32, _len: i32) -> i32 { -1 }
    pub unsafe fn host_tty_size() -> i32 { 0 }
    pub unsafe fn host_poll_event(_ptr: i32, _cap: i32) -> i32 { 0 }
    pub unsafe fn host_await_input(_timeout: i32) -> i32 { -1 }
    pub unsafe fn host_await_http(_ptr: i32, _len: i32) -> i32 { -1 }
    pub unsafe fn last_out_len() -> i32 { 0 }
    pub unsafe fn read_last_out(_out_ptr: i32, _out_cap: i32) -> i32 { 0 }
    pub unsafe fn sha256(_ptr: i32, _len: i32, _out_hex_ptr: i32) -> i32 { -1 }
    pub unsafe fn sha1(_ptr: i32, _len: i32, _out_hex_ptr: i32) -> i32 { -1 }
    pub unsafe fn deflate_raw(_ptr: i32, _len: i32, _out_ptr: i32, _out_cap: i32) -> i32 { -1 }
    pub unsafe fn inflate_raw(_ptr: i32, _len: i32, _out_ptr: i32, _out_cap: i32) -> i32 { -1 }
    pub unsafe fn cas_get(_hash_ptr: i32, _hash_len: i32, _out_ptr: i32, _out_cap: i32) -> i32 { -1 }
    pub unsafe fn cas_put(_bytes_ptr: i32, _bytes_len: i32, _links_ptr: i32, _links_len: i32, _out_hash_ptr: i32) -> i32 { -1 }
    pub unsafe fn log_query(_tp: i32, _tl: i32, _qp: i32, _ql: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn user_lookup(_np: i32, _nl: i32, _uid: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn topic_write(_tp: i32, _tl: i32, _rp: i32, _rl: i32) -> i32 { -1 }
    pub unsafe fn sql_query(_tp: i32, _tl: i32, _rp: i32, _rl: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn sql_exec(_tp: i32, _tl: i32, _rp: i32, _rl: i32) -> i32 { -1 }
    pub unsafe fn source_query(_tp: i32, _tl: i32, _rp: i32, _rl: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn source_push(_tp: i32, _tl: i32, _rp: i32, _rl: i32) -> i32 { -1 }
    pub unsafe fn spawn(_rp: i32, _rl: i32, _op: i32, _oc: i32) -> i32 { -1 }
}

#[cfg(not(target_arch = "wasm32"))]
use host_stub::*;

// libchronolog-posix's process calls (docs/WASI_PROCESSES.md in Chronolog): a program file on the
// drive runs only through posix_spawn, which takes its absolute path.
#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "wasi_ext")]
extern "C" {
    #[link_name = "pipe"]
    fn ext_pipe(fds: i32) -> i32;
    #[link_name = "posix_spawn"]
    fn ext_posix_spawn(path: i32, path_len: i32, argv: i32, argv_len: i32, actions: i32, count: i32, pid_out: i32) -> i32;
    #[link_name = "waitpid"]
    fn ext_waitpid(pid: i32, status_out: i32, options: i32) -> i32;
    #[link_name = "proc_kill"]
    fn ext_proc_kill(pid: i32, signal: i32) -> i32;
    #[link_name = "proc_ids"]
    fn ext_proc_ids(out: i32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_pipe(_fds: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_posix_spawn(_p: i32, _pl: i32, _a: i32, _al: i32, _ac: i32, _c: i32, _o: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_waitpid(_pid: i32, _out: i32, _options: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_proc_kill(_pid: i32, _signal: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_proc_ids(_out: i32) -> i32 { 52 }

const INITIAL_BUF: usize = 8192;

fn read_result_buf(first_len: i32, mut buf: Vec<u8>) -> Result<Vec<u8>, String> {
    if first_len < 0 {
        return Err(match first_len {
            -2 => "chronolog_proc:invalid_argument".to_string(),
            -3 => "chronolog_proc:unauthorized_or_undeclared".to_string(),
            _ => format!("chronolog_proc:host_error:{first_len}"),
        });
    }
    let total = first_len as usize;
    if total <= buf.len() {
        buf.truncate(total);
        return Ok(buf);
    }
    let mut full = vec![0u8; total];
    let n = unsafe { read_last_out(full.as_mut_ptr() as i32, full.len() as i32) };
    if n < 0 {
        return Err(format!("chronolog_proc:read_last_out_failed:{n}"));
    }
    full.truncate(n as usize);
    Ok(full)
}

pub fn last_output_len() -> usize {
    let n = unsafe { last_out_len() };
    if n < 0 { 0 } else { n as usize }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut out = [0u8; 64];
    let n = unsafe { sha256(data.as_ptr() as i32, data.len() as i32, out.as_mut_ptr() as i32) };
    if n == 64 {
        String::from_utf8_lossy(&out).into_owned()
    } else {
        String::new()
    }
}

pub fn sha1_hex(data: &[u8]) -> String {
    let mut out = [0u8; 40];
    let n = unsafe { sha1(data.as_ptr() as i32, data.len() as i32, out.as_mut_ptr() as i32) };
    if n == 40 {
        String::from_utf8_lossy(&out).into_owned()
    } else {
        String::new()
    }
}

pub fn deflate(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; (data.len() + 64).max(INITIAL_BUF)];
    let n = unsafe {
        deflate_raw(
            data.as_ptr() as i32,
            data.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    read_result_buf(n, buf)
}

pub fn inflate(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; (data.len() * 4).max(INITIAL_BUF)];
    let n = unsafe {
        inflate_raw(
            data.as_ptr() as i32,
            data.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    read_result_buf(n, buf)
}

pub fn cas_read(hash: &str) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; INITIAL_BUF];
    let n = unsafe {
        cas_get(
            hash.as_ptr() as i32,
            hash.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    read_result_buf(n, buf)
}

pub fn cas_write(bytes: &[u8], links: &[String]) -> Result<String, String> {
    let links_json = if links.is_empty() {
        String::new()
    } else {
        serde_json::to_string(links).map_err(|e| e.to_string())?
    };
    let mut out = [0u8; 64];
    let n = unsafe {
        cas_put(
            bytes.as_ptr() as i32,
            bytes.len() as i32,
            links_json.as_ptr() as i32,
            links_json.len() as i32,
            out.as_mut_ptr() as i32,
        )
    };
    if n == 64 {
        Ok(String::from_utf8_lossy(&out).into_owned())
    } else {
        Err(match n {
            -2 => "cas_put:invalid_links".to_string(),
            -3 => "cas_put:unadmitted_link".to_string(),
            _ => format!("cas_put:error:{n}"),
        })
    }
}

fn parse_rpc_envelope(raw: Vec<u8>) -> Result<Value, String> {
    let v: Value = serde_json::from_slice(&raw).map_err(|e| format!("bad_json:{e}"))?;
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(v.get("value").cloned().unwrap_or(Value::Null))
    } else {
        let code = v
            .get("code")
            .or_else(|| v.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("chronolog:error");
        Err(code.to_string())
    }
}

pub fn query_topic(topic: &str, query: &Value) -> Result<Value, String> {
    let q_bytes = serde_json::to_vec(query).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; INITIAL_BUF];
    let n = unsafe {
        log_query(
            topic.as_ptr() as i32,
            topic.len() as i32,
            q_bytes.as_ptr() as i32,
            q_bytes.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    parse_rpc_envelope(read_result_buf(n, buf)?)
}

/// Resolve an account by name or UID; only `All` records a read of the entire account list.
pub enum UserLookup<'a> {
    Name(&'a str),
    Uid(i32),
    All,
}

pub fn lookup_users(selector: UserLookup<'_>) -> Result<Value, String> {
    let (name, uid) = match selector {
        UserLookup::Name(name) if !name.is_empty() => (name, -1),
        UserLookup::Uid(uid) if uid >= 0 => ("", uid),
        UserLookup::All => ("", -1),
        _ => return Err("chronolog_proc:invalid_user_lookup".into()),
    };
    let mut buf = vec![0u8; INITIAL_BUF];
    let n = unsafe {
        user_lookup(name.as_ptr() as i32, name.len() as i32, uid,
            buf.as_mut_ptr() as i32, buf.len() as i32)
    };
    parse_rpc_envelope(read_result_buf(n, buf)?)
}

/// Stage a command for a declared topic. Its reducer still authorizes it at applyFrom.
pub fn stage_topic_write(topic: &str, command: &str, arguments: &Value) -> Result<(), String> {
    let req = serde_json::to_vec(&json!({ "command": command, "arguments": arguments })).map_err(|e| e.to_string())?;
    match unsafe { topic_write(topic.as_ptr() as i32, topic.len() as i32, req.as_ptr() as i32, req.len() as i32) } {
        0 => Ok(()),
        -3 => Err(format!("declare {topic} in the run's writes")),
        n => Err(format!("chronolog_proc:topic_write_failed:{n}")),
    }
}

pub fn query_sql(topic: &str, sql: &str, params: &[Value]) -> Result<Value, String> {
    let req = serde_json::to_vec(&json!({ "sql": sql, "params": params })).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; INITIAL_BUF];
    let n = unsafe {
        sql_query(
            topic.as_ptr() as i32,
            topic.len() as i32,
            req.as_ptr() as i32,
            req.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    parse_rpc_envelope(read_result_buf(n, buf)?)
}

pub fn exec_sql(topic: &str, req: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(req).map_err(|e| e.to_string())?;
    let rc = unsafe {
        sql_exec(
            topic.as_ptr() as i32,
            topic.len() as i32,
            body.as_ptr() as i32,
            body.len() as i32,
        )
    };
    match rc {
        0 => Ok(()),
        -2 => Err("db:invalid_topic".to_string()),
        -3 => Err("vm:undeclared_write".to_string()),
        other => Err(format!("sql_exec:error:{other}")),
    }
}

pub fn query_source(topic: &str, req: &Value) -> Result<Value, String> {
    let body = serde_json::to_vec(req).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; INITIAL_BUF];
    let n = unsafe {
        source_query(
            topic.as_ptr() as i32,
            topic.len() as i32,
            body.as_ptr() as i32,
            body.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    parse_rpc_envelope(read_result_buf(n, buf)?)
}

pub fn push_source(topic: &str, req: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(req).map_err(|e| e.to_string())?;
    let rc = unsafe {
        source_push(
            topic.as_ptr() as i32,
            topic.len() as i32,
            body.as_ptr() as i32,
            body.len() as i32,
        )
    };
    match rc {
        0 => Ok(()),
        -2 => Err("source:invalid_topic".to_string()),
        -3 => Err("vm:undeclared_write".to_string()),
        other => Err(format!("source_push:error:{other}")),
    }
}

pub struct SpawnResult {
    /// The exit status, or 128 plus the signal for a child a signal ended (as a shell reports it).
    pub exit_code: i32,
    /// The signal that ended the child: SIGXCPU (24) when it used its own fuel budget.
    pub signal: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// How much it read of the bytes or the file it was given; None where nobody can tell.
    pub read: Option<usize>,
}

/// SIGXCPU: a child that used its own fuel budget (its package's `maxFuel`) ends with it.
pub const SIGXCPU: i32 = 24;

/// The plain description of a signal that ended a child, as `strsignal` words it.
pub fn signal_description(signal: i32) -> String {
    match signal {
        1 => "Hangup".to_string(),
        2 => "Interrupt".to_string(),
        3 => "Quit".to_string(),
        6 => "Aborted".to_string(),
        9 => "Killed".to_string(),
        13 => "Broken pipe".to_string(),
        15 => "Terminated".to_string(),
        24 => "CPU time limit exceeded".to_string(),
        other => format!("Killed by signal {other}"),
    }
}

/// Run the command `package` of an installed package. An unknown one is `proc:unknown_package`.
pub fn spawn_package(
    package: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: Stdin,
) -> Result<SpawnResult, String> {
    if package.contains('/') { return Err("proc:unknown_package".to_string()); }
    spawn_path(&format!("/pkg/{package}"), args, env, cwd, stdin).map_err(|e| {
        if e == format!("errno:{ERRNO_NOENT}") { "proc:unknown_package".to_string() }
        else if e == format!("errno:{ERRNO_NOEXEC}") { "proc:not_executable".to_string() }
        else if e == format!("errno:{ERRNO_AGAIN}") { "proc:spawn_limit".to_string() }
        else { e }
    })
}

/// `spawn_package` for a program whose exit code may be more than the 8 bits that `waitpid` tells.
/// It refuses an output of 4 MiB or more, as `spawn_program` does.
pub fn spawn_package_answering(
    package: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: &[u8],
) -> Result<SpawnResult, String> {
    spawn_request(&json!({ "package": package, "args": args, "env": env, "cwd": cwd, "stdinBase64": b64_encode(stdin) }))
}

pub fn spawn_program(
    program_ref: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: &[u8],
) -> Result<SpawnResult, String> {
    let req = json!({
        "program": program_ref,
        "args": args,
        "env": env,
        "cwd": cwd,
        "stdinBase64": b64_encode(stdin),
    });
    spawn_request(&req)
}

/// WASI errno values `spawn_path` reports as `Err("errno:<n>")`.
pub const ERRNO_ACCES: i32 = 2;
pub const ERRNO_AGAIN: i32 = 6;
pub const ERRNO_NOENT: i32 = 44;
pub const ERRNO_NOEXEC: i32 = 45;
pub const ERRNO_ROFS: i32 = 69;

/// A pipe's read and write ends, each closed when dropped.
fn pipe_pair() -> Result<(std::fs::File, std::fs::File), String> {
    let mut fds = [0i32; 2];
    let rc = unsafe { ext_pipe(fds.as_mut_ptr() as i32) };
    if rc != 0 { return Err(format!("errno:{rc}")) }
    Ok((fd_file(fds[0]), fd_file(fds[1])))
}

#[cfg(target_os = "wasi")]
fn raw(file: &std::fs::File) -> i32 {
    use std::os::fd::AsRawFd;
    file.as_raw_fd()
}

#[cfg(not(target_os = "wasi"))]
fn raw(_file: &std::fs::File) -> i32 {
    unreachable!("spawn_path runs only on WASI")
}

#[cfg(target_os = "wasi")]
fn fd_file(fd: i32) -> std::fs::File {
    use std::os::fd::FromRawFd;
    unsafe { std::fs::File::from_raw_fd(fd) }
}

#[cfg(not(target_os = "wasi"))]
fn fd_file(_fd: i32) -> std::fs::File {
    unreachable!("spawn_path runs only on WASI")
}

/// A file of the run's own for what a pipe has no room for. It keeps its name as long as it is used:
/// a runtime may find an open file by it, and nobody else may take it.
struct Spool {
    file: std::fs::File,
    path: String,
}

impl Spool {
    fn new() -> std::io::Result<Self> {
        let mut n = 0;
        loop {
            let path = format!("/tmp/.spawn-{n}");
            match std::fs::OpenOptions::new().read(true).write(true).create_new(true).open(&path) {
                Ok(file) => return Ok(Self { file, path }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => n += 1,
                Err(e) => return Err(e),
            }
        }
    }

    /// Opened once more, to be read from the beginning.
    fn reader(&self) -> std::io::Result<std::fs::File> {
        std::fs::File::open(&self.path)
    }

    /// All that was written; its cursor is also that of who wrote.
    fn read(&mut self) -> std::io::Result<Vec<u8>> {
        use std::io::{Read, Seek};
        let mut bytes = Vec::new();
        self.file.rewind()?;
        self.file.read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

impl Drop for Spool {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// What a pipe surely takes before anybody reads from it.
const PIPE_ROOM: usize = 65_536;

/// What a program reads as its standard input.
pub enum Stdin<'a> {
    /// Through a pipe, or a file when they are many.
    Bytes(&'a [u8]),
    /// From where the open file is, and the program can seek in it.
    File(std::fs::File),
    /// This program's own, which both read from the same place on.
    Own,
}

/// What a running program reads, kept to see how much of it it has left.
enum Given {
    Pipe(std::fs::File, usize),
    Spool(#[allow(dead_code)] Spool, std::fs::File),
    /// And where the program began in it.
    File(std::fs::File, u64),
    Own,
}

impl Given {
    fn file(&self) -> Option<&std::fs::File> {
        match self {
            Self::Pipe(file, _) | Self::Spool(_, file) | Self::File(file, _) => Some(file),
            Self::Own => None,
        }
    }

    /// `SpawnResult::read`, once it has ended.
    fn read(self) -> Option<usize> {
        use std::io::{Read, Seek};
        match self {
            // Nobody writes to it any more
            Self::Pipe(mut file, all) => {
                let mut rest = Vec::new();
                file.read_to_end(&mut rest).ok()?;
                all.checked_sub(rest.len())
            }
            Self::Spool(_, mut file) => file.stream_position().ok().map(|at| at as usize),
            Self::File(mut file, from) => file.stream_position().ok()?.checked_sub(from).map(|read| read as usize),
            Self::Own => None,
        }
    }
}

/// Run the Wasm program file at the absolute `path` (`./hello` after the caller resolved it, or a
/// package file such as `/pkg/python3/bin/python3.wasm`) with `stdin`, capturing its output, as
/// `spawn_package` does for a package's command.
pub fn spawn_path(
    path: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: Stdin,
) -> Result<SpawnResult, String> {
    start_path(path, args, env, cwd, stdin)?.wait()
}

/// The number of this process and that of the one that started it (0: none did), where processes have numbers.
pub fn process_ids() -> Option<[i32; 2]> {
    let mut ids = [0i32; 2];
    (unsafe { ext_proc_ids(ids.as_mut_ptr() as i32) } == 0).then_some(ids)
}

/// Send the process `pid` a signal; 0 only asks. Whether it is there.
pub fn kill(pid: i32, signal: i32) -> bool {
    unsafe { ext_proc_kill(pid, signal) == 0 }
}

/// End this program by a signal, as one that does not take it.
pub fn die(signal: i32) -> ! {
    if let Some([own, _]) = process_ids() { kill(own, signal); }
    std::process::exit(128 + signal)
}

/// A program that was started and runs beside this one.
pub struct Running {
    pid: i32,
    status: Option<i32>,
    out: Spool,
    err: Spool,
    given: Given,
}

impl Running {
    /// Whether it has ended, without waiting for it.
    pub fn ended(&mut self) -> bool {
        if self.status.is_none() {
            let mut status = 0i32;
            // WNOHANG: `ERRNO_AGAIN` while it runs, and any other refusal is for `wait` to tell
            match unsafe { ext_waitpid(self.pid, &mut status as *mut i32 as i32, 1) } {
                0 => self.status = Some(status),
                rc => return rc != ERRNO_AGAIN,
            }
        }
        true
    }

    pub fn pid(&self) -> i32 { self.pid }

    /// Send it a signal: whether it took it.
    pub fn kill(&self, signal: i32) -> bool {
        kill(self.pid, signal)
    }

    /// Wait for its end: its status and all it wrote.
    pub fn wait(mut self) -> Result<SpawnResult, String> {
        let status = match self.status {
            Some(status) => status,
            None => {
                let mut status = 0i32;
                let rc = unsafe { ext_waitpid(self.pid, &mut status as *mut i32 as i32, 0) };
                if rc != 0 { return Err(format!("errno:{rc}")) }
                status
            }
        };
        let stdout = self.out.read().map_err(|e| format!("spawn_stdout:{e}"))?;
        let stderr = self.err.read().map_err(|e| format!("spawn_stderr:{e}"))?;
        // waitpid's status: the exit code in the second byte, or the signal in the low seven bits.
        let (signal, read) = (status & 0x7f, self.given.read());
        if signal != 0 {
            return Ok(SpawnResult { exit_code: 128 + signal, signal: Some(signal), stdout, stderr, read });
        }
        Ok(SpawnResult { exit_code: (status >> 8) & 255, signal: None, stdout, stderr, read })
    }
}

/// Start what `spawn_path` runs, and go on beside it. What it writes goes to files of the run, of
/// any size, which `Running::wait` reads once it has ended.
pub fn start_path(
    path: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: Stdin,
) -> Result<Running, String> {
    use std::io::Write;
    let given = match stdin {
        Stdin::File(mut file) => {
            let from = std::io::Seek::stream_position(&mut file).unwrap_or(0);
            Given::File(file, from)
        }
        Stdin::Own => Given::Own,
        // Nobody writes to the child once it runs, so all its input waits there first
        Stdin::Bytes(bytes) if bytes.len() <= PIPE_ROOM => {
            let (in_r, mut in_w) = pipe_pair()?;
            in_w.write_all(bytes).map_err(|e| format!("spawn_stdin:{e}"))?;
            Given::Pipe(in_r, bytes.len())
        }
        Stdin::Bytes(bytes) => {
            let failed = |e: std::io::Error| format!("spawn_stdin:{e}");
            let mut spool = Spool::new().map_err(failed)?;
            spool.file.write_all(bytes).map_err(failed)?;
            let reader = spool.reader().map_err(failed)?;
            Given::Spool(spool, reader)
        }
    };
    let out = Spool::new().map_err(|e| format!("spawn_stdout:{e}"))?;
    let err = Spool::new().map_err(|e| format!("spawn_stderr:{e}"))?;
    let mut argv = Vec::new();
    for a in args { argv.extend_from_slice(a.as_bytes()); argv.push(0); }
    let mut envs = Vec::new();
    for (k, v) in env { envs.extend_from_slice(k.as_bytes()); envs.push(b'='); envs.extend_from_slice(v.as_bytes()); envs.push(0); }
    let mut actions: Vec<i32> = Vec::new();
    if let Some(file) = given.file() { actions.extend([1, raw(file), 0, 2, raw(file), 0]); }
    actions.extend([
        1, raw(&out.file), 1, 1, raw(&err.file), 2,
        2, raw(&out.file), 0, 2, raw(&err.file), 0,
        3, envs.as_ptr() as i32, envs.len() as i32,
        4, cwd.as_ptr() as i32, cwd.len() as i32,
    ]);
    let mut pid = 0i32;
    let rc = unsafe {
        ext_posix_spawn(path.as_ptr() as i32, path.len() as i32, argv.as_ptr() as i32, argv.len() as i32,
            actions.as_ptr() as i32, (actions.len() / 3) as i32, &mut pid as *mut i32 as i32)
    };
    if rc != 0 { return Err(format!("errno:{rc}")) }
    Ok(Running { pid, status: None, out, err, given })
}

/// The most of a stream that an answer to `spawn` holds.
const SPAWN_ANSWER_BYTES: usize = 4 << 20;

fn spawn_request(req: &Value) -> Result<SpawnResult, String> {
    let body = serde_json::to_vec(req).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; INITIAL_BUF];
    let n = unsafe {
        spawn(
            body.as_ptr() as i32,
            body.len() as i32,
            buf.as_mut_ptr() as i32,
            buf.len() as i32,
        )
    };
    let raw = read_result_buf(n, buf)?;
    let v: Value = serde_json::from_slice(&raw).map_err(|e| format!("spawn_bad_json:{e}"))?;
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        let code = v.get("code").and_then(Value::as_str).unwrap_or("proc:spawn_failed");
        return Err(code.to_string());
    }
    let signal = v.get("signal").and_then(Value::as_i64).map(|s| s as i32);
    let exit_code = match signal {
        Some(s) => 128 + s,
        None => v.get("exitCode").and_then(Value::as_i64).unwrap_or(1) as i32,
    };
    let stdout = v
        .get("stdoutBase64")
        .and_then(Value::as_str)
        .map(b64_decode)
        .transpose()?
        .unwrap_or_default();
    let stderr = v
        .get("stderrBase64")
        .and_then(Value::as_str)
        .map(b64_decode)
        .transpose()?
        .unwrap_or_default();
    // The runtime answers with no more than this and doesn't say what is missing
    if stdout.len().max(stderr.len()) >= SPAWN_ANSWER_BYTES { return Err("proc:output_too_large".to_string()); }
    Ok(SpawnResult { exit_code, signal, stdout, stderr, read: None })
}

// --- Zero-dep Base64 helpers (shared by SDK, shell, and git) ------------------------------------

const B64_ENC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(data: &[u8]) -> String {
    let four = |a: u8, b: u8, c: u8| {
        let n = u32::from(a) << 16 | u32::from(b) << 8 | u32::from(c);
        [18, 12, 6, 0].map(|shift| B64_ENC[(n >> shift & 63) as usize])
    };
    let mut out = vec![b'='; data.len().div_ceil(3) * 4];
    let whole = data.chunks_exact(3);
    let rest = whole.remainder();
    for (to, from) in out.chunks_exact_mut(4).zip(whole) { to.copy_from_slice(&four(from[0], from[1], from[2])); }
    if !rest.is_empty() {
        // One byte makes two characters, and two make three
        let (at, last) = (data.len() / 3 * 4, four(rest[0], rest.get(1).copied().unwrap_or(0), 0));
        out[at..=at + rest.len()].copy_from_slice(&last[..=rest.len()]);
    }
    String::from_utf8(out).expect("base64 is ASCII")
}

pub fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("base64:invalid_length".to_string());
    }
    let val = |b: u8| -> Result<u32, String> {
        match b {
            b'A'..=b'Z' => Ok((b - b'A') as u32),
            b'a'..=b'z' => Ok((b - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((b - b'0' + 52) as u32),
            b'+' => Ok(62),
            b'/' => Ok(63),
            b'=' => Ok(0),
            _ => Err("base64:invalid_char".to_string()),
        }
    };
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = val(chunk[2])?;
        let d = val(chunk[3])?;
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xff) as u8);
        if chunk[2] != b'=' {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if chunk[3] != b'=' {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

/// Cooperatively suspend until the matching committed HTTP receipt is available.
pub fn await_http(request: &Value) -> Result<Value, String> {
    let body = serde_json::to_vec(request).map_err(|err| err.to_string())?;
    if body.len() > 8192 {
        return Err("await_http:request_too_large".into());
    }
    loop {
        match unsafe { host_await_http(body.as_ptr() as i32, body.len() as i32) } {
            0 => continue,
            n if n < 0 => return Err(format!("await_http:error:{n}")),
            n => {
                let bytes = read_result_buf(n, Vec::new())?;
                return serde_json::from_slice(&bytes).map_err(|err| err.to_string());
            }
        }
    }
}

pub fn await_input(timeout_ms: u32) -> i32 {
    unsafe { host_await_input(timeout_ms.min(i32::MAX as u32) as i32) }
}

pub fn poll_event() -> Option<String> {
    let mut buffer = vec![0; INITIAL_BUF];
    let n = unsafe { host_poll_event(buffer.as_mut_ptr() as i32, buffer.len() as i32) };
    if n <= 0 {
        return None;
    }
    String::from_utf8(read_result_buf(n, buffer).ok()?).ok()
}

pub fn tty_size() -> (u16, u16) {
    let size = unsafe { host_tty_size() } as u32;
    ((size >> 16) as u16, size as u16)
}

pub fn present_frame(frame: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(frame).map_err(|err| err.to_string())?;
    if body.len() > 256 * 1024 {
        return Err("present_frame:frame_too_large".into());
    }
    let n = unsafe { host_present_frame(body.as_ptr() as i32, body.len() as i32) };
    if n == body.len() as i32 {
        Ok(())
    } else {
        Err(format!("present_frame:error:{n}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips_partial_and_full_groups() {
        for (bytes, encoded) in [(b"".as_slice(), ""), (b"f", "Zg=="), (b"fo", "Zm8="), (b"foo", "Zm9v"), (b"foob", "Zm9vYg=="), (b"\xff\x00\xfe\x10\x83", "/wD+EIM=")] {
            assert_eq!(b64_encode(bytes), encoded);
            assert_eq!(b64_decode(encoded).unwrap(), bytes);
        }
        assert!(b64_decode("!m9v").is_err());
    }

}
