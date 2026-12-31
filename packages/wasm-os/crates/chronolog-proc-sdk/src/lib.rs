//! Safe Rust bindings for the `chronolog_proc` Wasm host import surface provided by
//! Chronolog's `wasi-proc-v3` derivation runtime.
//!
//! Zero 9P, zero vsock, zero subprocesses: every call invokes the host jet or
//! log query/staging surface directly across linear memory.

use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use serde_json::{json, Value};

pub mod content_list;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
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
    fn ext_pipe(fds: i32, flags: i32) -> i32;
    #[link_name = "posix_spawn"]
    fn ext_posix_spawn(path: i32, path_len: i32, argv: i32, argv_len: i32, actions: i32, count: i32, pid_out: i32) -> i32;
    #[link_name = "proc_exec"]
    fn ext_proc_exec(path: i32, path_len: i32, argv: i32, argv_len: i32, actions: i32, count: i32) -> i32;
    #[link_name = "waitpid"]
    fn ext_waitpid(pid: i32, status_out: i32, options: i32) -> i32;
    #[link_name = "proc_kill"]
    fn ext_proc_kill(pid: i32, signal: i32) -> i32;
    #[link_name = "proc_ids"]
    fn ext_proc_ids(out: i32) -> i32;
    #[link_name = "dup2"]
    fn ext_dup2(from: i32, to: i32, flags: i32) -> i32;
    #[link_name = "proc_chdir"]
    fn ext_chdir(dir: i32, path: i32, len: i32) -> i32;
    #[link_name = "path_hold"]
    fn ext_path_hold(dir: i32, flags: i32, path: i32, len: i32, out: i32) -> i32;
    #[link_name = "proc_getcwd"]
    fn ext_getcwd(out: i32, cap: i32, len: i32) -> i32;
    #[link_name = "proc_umask"]
    fn ext_umask(mask: i32, before: i32) -> i32;
    #[link_name = "fork"]
    fn ext_fork(flags: i32, pid_out: i32) -> i32;
    #[link_name = "fifo_opened"]
    fn ext_fifo_opened(fd: i32) -> i32;
    #[link_name = "sig_catch"]
    fn ext_sig_catch(low: i32, high: i32, ignored_low: i32, ignored_high: i32) -> i32;
    #[link_name = "sig_state"]
    fn ext_sig_state(out: i32) -> i32;
    #[link_name = "sig_next"]
    fn ext_sig_next(out: i32) -> i32;
    #[link_name = "tty_get"]
    fn ext_tty_get(fd: i32, record: i32) -> i32;
    #[link_name = "tty_set"]
    fn ext_tty_set(fd: i32, action: i32, record: i32) -> i32;
    #[link_name = "tty_group"]
    fn ext_tty_group(fd: i32, out: i32) -> i32;
    #[link_name = "tty_set_group"]
    fn ext_tty_set_group(fd: i32, group: i32) -> i32;
    #[link_name = "tty_info"]
    fn ext_tty_info(fd: i32, out: i32) -> i32;
    #[link_name = "tty_size_set"]
    fn ext_tty_size_set(fd: i32, cols: i32, rows: i32) -> i32;
    #[link_name = "proc_group"]
    fn ext_proc_group(pid: i32, out: i32) -> i32;
    #[link_name = "setpgid"]
    fn ext_setpgid(pid: i32, group: i32) -> i32;
}

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    #[link_name = "poll_oneoff"]
    fn wasi_poll(subscriptions: i32, events: i32, count: i32, found: i32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_dup2(_from: i32, _to: i32, _flags: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_fork(_flags: i32, _out: i32) -> i32 { 52 }

#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_pipe(_fds: i32, _flags: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_posix_spawn(_p: i32, _pl: i32, _a: i32, _al: i32, _ac: i32, _c: i32, _o: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_proc_exec(_p: i32, _pl: i32, _a: i32, _al: i32, _ac: i32, _c: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_waitpid(_pid: i32, _out: i32, _options: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_proc_kill(_pid: i32, _signal: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_proc_ids(_out: i32) -> i32 { 52 }

#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_tty_get(_fd: i32, _record: i32) -> i32 { 59 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_tty_set(_fd: i32, _action: i32, _record: i32) -> i32 { 59 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_tty_group(_fd: i32, _out: i32) -> i32 { 59 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_tty_info(_fd: i32, _out: i32) -> i32 { 59 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_tty_size_set(_fd: i32, _cols: i32, _rows: i32) -> i32 { 59 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_tty_set_group(_fd: i32, _group: i32) -> i32 { 59 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_proc_group(_pid: i32, _out: i32) -> i32 { 52 }
#[cfg(not(target_arch = "wasm32"))]
unsafe fn ext_setpgid(_pid: i32, _group: i32) -> i32 { 52 }

/// A terminal's mode, as `tty_get` and `tty_set` have it, with Linux's flags; and its size.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct TtyMode {
    pub iflag: u32,
    pub oflag: u32,
    pub cflag: u32,
    pub lflag: u32,
    pub cc: [u8; 32],
    pub cols: u16,
    pub rows: u16,
}

pub const ISIG: u32 = 0o1;
pub const ICANON: u32 = 0o2;
pub const ECHO: u32 = 0o10;
pub const ECHONL: u32 = 0o100;
pub const IEXTEN: u32 = 0o100000;
pub const ICRNL: u32 = 0o400;
pub const INLCR: u32 = 0o100;
pub const IGNCR: u32 = 0o200;
pub const IXON: u32 = 0o2000;
pub const VTIME: usize = 5;
pub const VMIN: usize = 6;

/// The mode of the terminal at `fd`; None where that is none.
pub fn tty_get(fd: i32) -> Option<TtyMode> {
    let mut mode = TtyMode::default();
    (unsafe { ext_tty_get(fd, &mut mode as *mut TtyMode as i32) } == 0).then_some(mode)
}

/// Set it, discarding unread input with `flush`.
pub fn tty_set(fd: i32, mode: &TtyMode, flush: bool) -> bool {
    loop {
        match unsafe { ext_tty_set(fd, if flush { 2 } else { 1 }, mode as *const TtyMode as i32) } {
            // It stopped this process from the background, and is made again
            27 => { fetch_signals(); }
            rc => return rc == 0,
        }
    }
}

/// The process group in the foreground of the terminal at `fd`.
/// What the terminal at `fd` is called.
pub fn tty_name(fd: i32) -> Option<String> {
    let mut out = [0u32; 2];
    if unsafe { ext_tty_info(fd, out.as_mut_ptr() as i32) } != 0 { return None; }
    Some(if out[0] == u32::MAX { "/dev/tty".into() } else if out[1] != 0 { "/dev/ptmx".into() } else { format!("/dev/pts/{}", out[0]) })
}

/// Give a terminal this size. The job's own is its window's, and takes only the size it has.
pub fn tty_set_size(fd: i32, cols: u16, rows: u16) -> bool {
    (unsafe { ext_tty_size_set(fd, i32::from(cols), i32::from(rows)) } == 0)
        || tty_get(fd).is_some_and(|mode| mode.cols == cols && mode.rows == rows)
}

pub fn tty_group(fd: i32) -> Option<i32> {
    let mut group = 0;
    (unsafe { ext_tty_group(fd, &mut group as *mut i32 as i32) } == 0).then_some(group)
}

pub fn tty_set_group(fd: i32, group: i32) -> bool {
    loop {
        match unsafe { ext_tty_set_group(fd, group) } {
            27 => { fetch_signals(); }
            rc => return rc == 0,
        }
    }
}

/// This process's group.
pub fn process_group() -> Option<i32> {
    let mut out = [0i32; 2];
    (unsafe { ext_proc_group(0, out.as_mut_ptr() as i32) } == 0).then_some(out[0])
}

/// Put a process (0: this one) into a group (0: one of its own).
pub fn set_process_group(pid: i32, group: i32) -> bool {
    unsafe { ext_setpgid(pid, group) == 0 }
}

/// A pipe, each end closed when dropped. A program that starts gets an end only as one of its own descriptors.
pub fn pipe() -> Result<(std::fs::File, std::fs::File), String> { pipe_pair() }

/// Make `to` another descriptor for what `from` is.
pub fn dup2(from: i32, to: i32) -> bool {
    unsafe { ext_dup2(from, to, 0) == 0 }
}

/// Whether the signal `number` came and nothing has taken it yet.
pub fn pending(number: i32) -> bool {
    if TAKEN.load(Relaxed) != 0 { fetch_signals(); }
    CAME.load(Relaxed) & (1 << (number - 1)) != 0
}

/// Forget that the signal `number` came: whether it had.
pub fn forget(number: i32) -> bool {
    let bit = 1u64 << (number - 1);
    CAME.fetch_and(!bit, Relaxed) & bit != 0
}

/// Which signals end or stop a program that does not take them: the stop signals.
pub fn stops(number: i32) -> bool { matches!(number, 19..=22) }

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
    spawn_request(json!({ "package": package, "args": args, "env": env, "stdinBase64": b64_encode(stdin) }), cwd)
}

pub fn spawn_program(
    program_ref: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: &[u8],
) -> Result<SpawnResult, String> {
    spawn_request(json!({ "program": program_ref, "args": args, "env": env, "stdinBase64": b64_encode(stdin) }), cwd)
}

/// WASI errno values `spawn_path` reports as `Err("errno:<n>")`.
pub const ERRNO_ACCES: i32 = 2;
pub const ERRNO_AGAIN: i32 = 6;
pub const ERRNO_NOENT: i32 = 44;
pub const ERRNO_NOEXEC: i32 = 45;
pub const ERRNO_RANGE: i32 = 68;
pub const ERRNO_ROFS: i32 = 69;

/// The flag of what closes with another program.
const CLOEXEC: i32 = 0x80000;

fn pipe_pair() -> Result<(std::fs::File, std::fs::File), String> {
    let mut fds = [0i32; 2];
    let rc = unsafe { ext_pipe(fds.as_mut_ptr() as i32, CLOEXEC) };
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
/// A temporary spool file in `/tmp` whose backing path is removed on drop.
pub struct Spool {
    file: std::fs::File,
    path: String,
}

impl Spool {
    pub fn new() -> std::io::Result<Self> {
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

    pub fn file(&self) -> &std::fs::File { &self.file }

    pub fn file_mut(&mut self) -> &mut std::fs::File { &mut self.file }

    /// Opened once more, to be read from the beginning.
    fn reader(&self) -> std::io::Result<std::fs::File> {
        std::fs::File::open(&self.path)
    }

    /// All that was written; its cursor is also that of who wrote.
    pub fn read(&mut self) -> std::io::Result<Vec<u8>> {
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
    /// The end of a pipe, which both read from.
    Shared(&'a std::fs::File),
    /// This program's own, which both read from the same place on.
    Own,
}

/// What a running program reads, kept to see how much of it it has left.
enum Given {
    Pipe(std::fs::File, usize),
    Spool(#[allow(dead_code)] Spool, std::fs::File),
    /// And where the program began in it.
    File(std::fs::File, u64),
    /// Its number.
    Shared(i32),
    Own,
}

impl Given {
    fn fd(&self) -> Option<i32> {
        match self {
            Self::Pipe(file, _) | Self::Spool(_, file) | Self::File(file, _) => Some(raw(file)),
            Self::Shared(fd) => Some(*fd),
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
            Self::Shared(_) | Self::Own => None,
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

/// The signals this program takes, those that do nothing to it nor to a program it starts, those that do nothing to
/// it alone, and those that came: bit n-1 for signal n.
static TAKEN: AtomicU64 = AtomicU64::new(0);
static IGNORED: AtomicU64 = AtomicU64::new(0);
static OWN_IGNORED: AtomicU64 = AtomicU64::new(0);
static CAME: AtomicU64 = AtomicU64::new(0);
/// What the programs that this one starts ignore: `IGNORED`, if nothing else was said.
static STARTS_IGNORE: AtomicU64 = AtomicU64::new(0);

/// What this program was started to ignore, which goes on to those that it starts.
fn born_deaf_to() -> u64 {
    static BORN: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *BORN.get_or_init(|| {
        #[allow(unused_mut)]
        let mut state = [0u64; 2];
        #[cfg(target_arch = "wasm32")]
        unsafe { ext_sig_state(state.as_mut_ptr() as i32); }
        state[1]
    })
}

/// Take the signals `taken` from here on. `ignored` do nothing, also to the programs this one starts, and `own` do nothing
/// to this one alone. Any other does what it does by itself.
pub fn take_signals(taken: u64, ignored: u64, own: u64) {
    let ignored = (ignored | born_deaf_to()) & !taken;
    TAKEN.store(taken, Relaxed);
    IGNORED.store(ignored, Relaxed);
    OWN_IGNORED.store(own & !ignored, Relaxed);
    STARTS_IGNORE.store(ignored, Relaxed);
    catch(taken, ignored | own);
}

/// The programs started from here on ignore `ignored`, whatever this one does: a part of a shell may have traps of its own.
pub fn starts_ignore(ignored: u64) {
    STARTS_IGNORE.store(ignored | born_deaf_to() & !TAKEN.load(Relaxed), Relaxed);
}

fn catch(taken: u64, ignored: u64) {
    #[cfg(target_arch = "wasm32")]
    unsafe { ext_sig_catch(taken as i32, (taken >> 32) as i32, ignored as i32, (ignored >> 32) as i32); }
    #[cfg(not(target_arch = "wasm32"))]
    let _ = (taken, ignored);
}

/// The directory this program is in, or `None` when the current directory has been detached/removed.
pub fn try_directory() -> Option<String> {
    #[cfg(target_arch = "wasm32")]
    {
        let (mut room, mut len) = (vec![0u8; 1024], 0u32);
        loop {
            let rc = unsafe { ext_getcwd(room.as_mut_ptr() as i32, room.len() as i32, &mut len as *mut u32 as i32) };
            if rc == 0 {
                room.truncate(len as usize);
                return Some(String::from_utf8_lossy(&room).into_owned());
            }
            if rc != ERRNO_RANGE { return None; }
            room.resize(len as usize, 0);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    std::env::current_dir().ok().map(|dir| dir.to_string_lossy().into_owned())
}

/// The directory this program is in.
pub fn directory() -> String {
    try_directory().unwrap_or_else(|| "/".into())
}

/// The directory this program begins in. Every run begins in `/`, wherever its session is: its first program goes where `PWD` says, or to
/// `otherwise`. Any other begins where the one is that started it.
pub fn start_directory(otherwise: &str) -> String {
    let own = directory();
    if own != "/" || process_ids().is_some_and(|[_, parent]| parent != 0) { return own; }
    let named = std::env::var("PWD").ok().filter(|path| path.starts_with('/'));
    if change_directory(named.as_deref().unwrap_or(otherwise)).is_ok() { directory() } else { own }
}

/// Go to a directory: the errno where there is none.
pub fn change_directory(path: &str) -> Result<(), i32> {
    #[cfg(target_arch = "wasm32")]
    match unsafe { ext_chdir(-100, path.as_ptr() as i32, path.len() as i32) } {
        0 if !path.is_empty() => Ok(()),
        0 => Err(ERRNO_NOENT),
        errno => Err(errno),
    }
    #[cfg(not(target_arch = "wasm32"))]
    std::env::set_current_dir(path).map_err(|_| ERRNO_NOENT)
}

/// Go to the directory open on `fd`, whatever its current name is.
pub fn change_directory_fd(fd: i32) -> Result<(), i32> {
    if fd < 0 { return Err(8); }
    #[cfg(target_arch = "wasm32")]
    match unsafe { ext_chdir(fd, 0, 0) } {
        0 => Ok(()),
        errno => Err(errno),
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = fd;
        Err(52)
    }
}

/// Saves the process's current directory identity on `wasm32` (preserving identity across renames
/// via `path_hold` with `O_CLOEXEC`) and restores it on drop. No-op on non-`wasm32` hosts where
/// unit tests run multiple shells concurrently inside one process.
pub struct DirGuard {
    #[cfg(target_arch = "wasm32")]
    saved_fd: Option<std::fs::File>,
    #[cfg(target_arch = "wasm32")]
    saved_path: Option<String>,
}

impl DirGuard {
    /// Save the current process directory so it is restored when this guard drops.
    pub fn save() -> Self {
        #[cfg(target_arch = "wasm32")]
        {
            const HOLD_DIRECTORY: i32 = 2;
            const CLOEXEC: i32 = 524_288;
            let mut fd = -1i32;
            let dot = b".";
            let rc = unsafe { ext_path_hold(-100, HOLD_DIRECTORY | CLOEXEC, dot.as_ptr() as i32, dot.len() as i32, &mut fd as *mut i32 as i32) };
            if rc == 0 && fd >= 0 {
                return Self { saved_fd: Some(fd_file(fd)), saved_path: None };
            }
            return Self { saved_fd: None, saved_path: try_directory() };
        }
        #[cfg(not(target_arch = "wasm32"))]
        Self {}
    }

    /// Save the current process directory, then enter `path`.
    pub fn enter(path: &str) -> Self {
        let guard = Self::save();
        #[cfg(target_arch = "wasm32")]
        let _ = change_directory(path);
        #[cfg(not(target_arch = "wasm32"))]
        let _ = path;
        guard
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        #[cfg(target_arch = "wasm32")]
        {
            if let Some(ref file) = self.saved_fd {
                let _ = change_directory_fd(raw(file));
            } else if let Some(ref path) = self.saved_path {
                let _ = change_directory(path);
            }
        }
    }
}

/// The bits that what this program makes, and what it starts, does not get, and other ones from here on. 022 where a run keeps none.
#[cfg(target_arch = "wasm32")]
pub fn umask(next: Option<u32>) -> u32 {
    let mut before = 0u32;
    if unsafe { ext_umask(next.map_or(-1, |mask| mask as i32), &mut before as *mut u32 as i32) } == 0 { before } else { 0o022 }
}

/// The signal `number` came. It is called wherever the program may just be, so it only notes it.
pub fn signal_came(number: i32) {
    if !(1..=64).contains(&number) { return; }
    let bit = 1u64 << (number - 1);
    if TAKEN.load(Relaxed) & bit != 0 { CAME.fetch_or(bit, Relaxed); }
    // SIGSTOP stops it as the terminal's signal would
    else if stops(number) { if let Some([own, _]) = process_ids() { kill(own, 19); } }
    else if !harmless(number) { die(number); }
}

/// Whether a signal that nobody takes changes nothing: CHLD, CONT, URG and WINCH. The stop signals do (`stops`).
pub fn harmless(number: i32) -> bool { matches!(number, 17 | 18 | 23 | 28) }

/// Take from the runtime what came. Until then nothing that this program does waits. Whether there was any.
fn fetch_signals() -> bool {
    #[allow(unused_mut)]
    let mut any = false;
    #[cfg(target_arch = "wasm32")]
    loop {
        let mut number = 0i32;
        if unsafe { ext_sig_next(&mut number as *mut i32 as i32) } != 0 || number <= 0 { break; }
        signal_came(number);
        any = true;
    }
    any
}

/// The next signal that came and is taken.
pub fn next_signal() -> Option<i32> {
    if TAKEN.load(Relaxed) != 0 { fetch_signals(); }
    let came = CAME.load(Relaxed);
    if came == 0 { return None; }
    CAME.store(came & (came - 1), Relaxed);
    Some(came.trailing_zeros() as i32 + 1)
}

/// A signal for this program from itself, which it finds with `next_signal` also when it does not take it.
pub fn leave_signal(number: i32) {
    if (1..=64).contains(&number) { CAME.fetch_or(1 << (number - 1), Relaxed); }
}

/// Reads as `R` does; a signal that comes meanwhile is noted and does not end it.
pub struct Patient<R>(pub R);

impl<R: std::io::Read> std::io::Read for Patient<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        loop {
            match self.0.read(out) {
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && fetch_signals() => {}
                other => return other,
            }
        }
    }
}

/// Sleep. With `ends` a signal that this program takes ends it: whether the time went by.
pub fn sleep(seconds: f64, ends: bool) -> bool {
    let from = std::time::Instant::now();
    loop {
        if ends && CAME.load(Relaxed) != 0 { return false; }
        let left = seconds - from.elapsed().as_secs_f64();
        if left <= 0.0 { return true; }
        #[cfg(not(target_arch = "wasm32"))]
        std::thread::sleep(std::time::Duration::from_secs_f64(left));
        #[cfg(target_arch = "wasm32")]
        {
            // One subscription to the monotonic clock: its id at 16, the time from now at 24
            let (mut subscription, mut event, mut found) = ([0u64; 6], [0u64; 4], 0i32);
            subscription[2] = 1;
            subscription[3] = (left * 1e9).ceil() as u64;
            let rc = unsafe { wasi_poll(subscription.as_ptr() as i32, event.as_mut_ptr() as i32, 1, &mut found as *mut i32 as i32) };
            if rc != 0 && !(rc == ERRNO_AGAIN && fetch_signals()) { return true; }
        }
    }
}

/// End this program by a signal, as one that does not take it.
pub fn die(signal: i32) -> ! {
    let (bit, ignored) = (1u64 << (signal - 1), IGNORED.load(Relaxed) | OWN_IGNORED.load(Relaxed));
    catch(TAKEN.load(Relaxed) & !bit, ignored & !bit);
    if let Some([own, _]) = process_ids() { kill(own, signal); }
    std::process::exit(128 + signal)
}

/// What `Running::change` tells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    /// waitpid's status of its end.
    Ended(i32),
    /// The signal that stopped it.
    Stopped(i32),
    Continued,
}

impl Change {
    pub fn of(status: i32) -> Self {
        if status == 0xffff { Self::Continued }
        else if status & 0xff == 0x7f { Self::Stopped((status >> 8) & 0xff) }
        else { Self::Ended(status) }
    }
}

/// Where the standard outputs of a started program go, any extra inherited descriptors (`>= 4`), and its process group.
#[derive(Clone, Default)]
pub struct Io {
    /// This program's descriptor that is its 1 and 2; without one they are files that `Running::wait` reads.
    pub out: Option<i32>,
    pub err: Option<i32>,
    /// Extra `(source_fd, target_fd)` pairs (`target_fd >= 4`, keeping WASI's preopen fd 3 intact) to inherit via `dup2`.
    pub extra_fds: Vec<(i32, i32)>,
    /// A group that is there, or 0 for one of its own.
    pub group: Option<i32>,
    /// It begins once this program waits. Else a program that is started runs before the one that starts it.
    pub behind: bool,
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

    /// What became of it since it was last asked: with `waits` once something has, else at once. A signal that
    /// this program takes ends the wait with None.
    pub fn change(&mut self, waits: bool) -> Result<Option<Change>, String> {
        if let Some(status) = self.status { return Ok(Some(Change::of(status))); }
        // WUNTRACED and WCONTINUED, and WNOHANG
        let options = 2 | if waits { 0 } else { 1 | 8 };
        let mut status = 0i32;
        match unsafe { ext_waitpid(self.pid, &mut status as *mut i32 as i32, options) } {
            0 => {
                let change = Change::of(status);
                if matches!(change, Change::Ended(_)) { self.status = Some(status); }
                Ok(Some(change))
            }
            ERRNO_AGAIN => {
                if waits { fetch_signals(); }
                Ok(None)
            }
            rc => Err(format!("errno:{rc}")),
        }
    }

    /// Send it a signal: whether it took it.
    pub fn kill(&self, signal: i32) -> bool {
        kill(self.pid, signal)
    }

    /// Wait for its end. With `ends` a signal that this program takes ends the wait: whether it did not.
    pub fn wait_end(&mut self, ends: bool) -> Result<bool, String> {
        while self.status.is_none() {
            if ends && CAME.load(Relaxed) != 0 { return Ok(false); }
            let mut status = 0i32;
            match unsafe { ext_waitpid(self.pid, &mut status as *mut i32 as i32, 0) } {
                0 => self.status = Some(status),
                ERRNO_AGAIN if fetch_signals() => {}
                rc => return Err(format!("errno:{rc}")),
            }
        }
        Ok(true)
    }

    /// Wait for its end: its status and all it wrote.
    pub fn wait(mut self) -> Result<SpawnResult, String> {
        self.wait_end(false)?;
        let status = self.status.unwrap_or(0);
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
    start_with(path, args, env, cwd, stdin, Io::default())
}

/// `start_path` for a program that has what `io` says.
pub fn start_with(
    path: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: Stdin,
    io: Io,
) -> Result<Running, String> {
    use std::io::Write;
    let given = match stdin {
        Stdin::File(mut file) => {
            let from = std::io::Seek::stream_position(&mut file).unwrap_or(0);
            Given::File(file, from)
        }
        Stdin::Shared(file) => Given::Shared(raw(file)),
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
    let mut actions = build_fd_actions(
        given.fd(),
        io.out,
        io.err,
        raw(&out.file),
        raw(&err.file),
        &io.extra_fds,
        envs.as_ptr() as i32,
        envs.len() as i32,
        cwd.as_ptr() as i32,
        cwd.len() as i32,
    );
    // It ignores what this program does, except these, and `more`
    let (taken, ignored, starts) = (TAKEN.load(Relaxed), IGNORED.load(Relaxed) | OWN_IGNORED.load(Relaxed), STARTS_IGNORE.load(Relaxed));
    let (except, more) = (ignored & !starts, starts & !ignored);
    if except != 0 { actions.extend([8, except as i32, (except >> 32) as i32]); }
    let mut pid = 0i32;
    if io.behind && unsafe { ext_fork(0, &mut pid as *mut i32 as i32) } == 0 {
        if pid != 0 { return Ok(Running { pid, status: None, out, err, given }) }
        // What comes for it meanwhile is not this program's to take
        take_signals(0, starts, 0);
        if let Some(group) = io.group { set_process_group(0, group); }
        std::thread::yield_now();
        let rc = unsafe {
            ext_proc_exec(path.as_ptr() as i32, path.len() as i32, argv.as_ptr() as i32, argv.len() as i32, actions.as_ptr() as i32, (actions.len() / 3) as i32)
        };
        unsafe { ext_dup2(io.err.unwrap_or_else(|| raw(&err.file)), 2, 0) };
        let (why, status) = match rc {
            ERRNO_NOENT => ("No such file or directory".into(), 127),
            ERRNO_NOEXEC | ERRNO_ACCES => ("cannot execute: not a Wasm program".into(), 126),
            rc => (format!("errno:{rc}"), 126),
        };
        let _ = writeln!(std::io::stderr(), "sh: {}: {why}", args.first().map_or(path, String::as_str));
        std::process::exit(status);
    }
    if let Some(group) = io.group { actions.extend([6, group, 0]); }
    if more != 0 { catch(taken & !more, ignored | more); }
    let rc = unsafe {
        ext_posix_spawn(path.as_ptr() as i32, path.len() as i32, argv.as_ptr() as i32, argv.len() as i32,
            actions.as_ptr() as i32, (actions.len() / 3) as i32, &mut pid as *mut i32 as i32)
    };
    if more != 0 { catch(taken, ignored); }
    if rc != 0 { return Err(format!("errno:{rc}")) }
    Ok(Running { pid, status: None, out, err, given })
}

/// Build ordered `posix_spawn` / `proc_exec` file actions, staging every distinct extra-fd source
/// above all sources and targets before stdio setup so overlapping sources/targets and descriptors
/// shared with stdin/stdout/stderr never clobber or close a required source prematurely.
#[allow(clippy::too_many_arguments)]
fn build_fd_actions(
    given_fd: Option<i32>,
    io_out: Option<i32>,
    io_err: Option<i32>,
    out_spool_fd: i32,
    err_spool_fd: i32,
    extra_fds: &[(i32, i32)],
    envs_ptr: i32,
    envs_len: i32,
    cwd_ptr: i32,
    cwd_len: i32,
) -> Vec<i32> {
    let valid_extras: Vec<(i32, i32)> = extra_fds
        .iter()
        .copied()
        .filter(|&(from_fd, target_fd)| target_fd >= 4 && from_fd >= 0)
        .collect();
    let mut actions: Vec<i32> = Vec::new();
    let mut staged: Vec<(i32, i32)> = Vec::new();
    if !valid_extras.is_empty() {
        let mut max_fd = 3i32.max(out_spool_fd).max(err_spool_fd);
        for fd in [given_fd, io_out, io_err].into_iter().flatten() {
            max_fd = max_fd.max(fd);
        }
        for &(from_fd, target_fd) in &valid_extras {
            max_fd = max_fd.max(from_fd).max(target_fd);
        }
        let mut next_temp = max_fd + 1;
        for &(from_fd, _) in &valid_extras {
            if !staged.iter().any(|&(src, _)| src == from_fd) {
                staged.push((from_fd, next_temp));
                actions.extend([1, from_fd, next_temp]);
                next_temp += 1;
            }
        }
    }
    if let Some(fd) = given_fd { actions.extend([1, fd, 0, 2, fd, 0]); }
    let mut outputs = [[1, io_out.unwrap_or(out_spool_fd), 1], [1, io_err.unwrap_or(err_spool_fd), 2]];
    // `2>&1 >file`: what is 1 now goes to 2 before 1 is another
    if outputs[1][1] == 1 && outputs[0][1] != 1 { outputs.swap(0, 1); }
    actions.extend(outputs.as_flattened());
    actions.extend([
        2, out_spool_fd, 0, 2, err_spool_fd, 0,
        3, envs_ptr, envs_len,
        4, cwd_ptr, cwd_len,
    ]);
    for fd in [io_out, io_err].into_iter().flatten().filter(|fd| *fd > 2) { actions.extend([2, fd, 0]); }
    if io_out.is_some() && io_out == io_err && io_out.is_some_and(|fd| fd > 2) { actions.truncate(actions.len() - 3); }
    for &(from_fd, target_fd) in &valid_extras {
        if let Some(&(_, temp_fd)) = staged.iter().find(|&&(src, _)| src == from_fd) {
            actions.extend([1, temp_fd, target_fd]);
        }
    }
    for &(_, temp_fd) in &staged {
        actions.extend([2, temp_fd, 0]);
    }
    for &(from_fd, _) in &staged {
        let closed_by_stdio = given_fd == Some(from_fd)
            || io_out == Some(from_fd)
            || io_err == Some(from_fd)
            || from_fd == out_spool_fd
            || from_fd == err_spool_fd;
        if from_fd > 3 && !closed_by_stdio && !valid_extras.iter().any(|&(_, t)| t == from_fd) {
            actions.extend([2, from_fd, 0]);
        }
    }
    actions
}

/// Put the program at `path` in the place of this one, with all it has open. Comes back only with why it couldn't.
pub fn exec(path: &str, args: &[String]) -> String {
    let argv: Vec<u8> = args.iter().flat_map(|arg| arg.bytes().chain([0])).collect();
    match unsafe { ext_proc_exec(path.as_ptr() as i32, path.len() as i32, argv.as_ptr() as i32, argv.len() as i32, 0, 0) } {
        ERRNO_NOENT => "No such file or directory".into(),
        ERRNO_ACCES => "Permission denied".into(),
        ERRNO_NOEXEC => "not a program".into(),
        rc => format!("errno:{rc}"),
    }
}

/// Go on as two processes: the copy gets None. Its two outputs are the descriptors of this program that `shares` tells, or
/// else files that the other one's `Running::wait` reads.
pub fn fork(shares: [Option<i32>; 2]) -> Result<Option<Running>, String> {
    let failed = |e: std::io::Error| format!("fork:{e}");
    let (out, err) = (Spool::new().map_err(failed)?, Spool::new().map_err(failed)?);
    let mut pid = 0i32;
    let rc = unsafe { ext_fork(0, &mut pid as *mut i32 as i32) };
    if rc != 0 { return Err(format!("errno:{rc}")) }
    if pid != 0 { return Ok(Some(Running { pid, status: None, out, err, given: Given::Own })) }
    CAME.store(0, Relaxed);
    let mut leads = [(shares[0].unwrap_or(raw(&out.file)), 1), (shares[1].unwrap_or(raw(&err.file)), 2)];
    // What is 1 now goes to 2 before 1 is another
    if leads[1].0 == 1 { leads.swap(0, 1); }
    for (from, to) in leads { if from != to { unsafe { ext_dup2(from, to, 0) }; } }
    for spool in [out, err] {
        drop(fd_file(raw(&spool.file)));
        // Its path is the other process's to remove
        std::mem::forget(spool);
    }
    Ok(None)
}

/// Wait until the FIFO `file` has somebody at its other end, as opening one does elsewhere.
pub fn fifo_opened(file: &std::fs::File) {
    #[cfg(target_arch = "wasm32")]
    while unsafe { ext_fifo_opened(raw(file)) } == ERRNO_AGAIN && fetch_signals() {}
    #[cfg(not(target_arch = "wasm32"))]
    let _ = file;
}

/// The most of a stream that an answer to `spawn` holds.
const SPAWN_ANSWER_BYTES: usize = 4 << 20;

/// Run a job of its own, which begins in `/`: a shell, as others may, goes to its `PWD`.
fn spawn_request(mut req: Value, cwd: &str) -> Result<SpawnResult, String> {
    req["env"]["PWD"] = cwd.into();
    let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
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

    /// Simulate ordered `[op, a, b]` spawn actions on a virtual descriptor table mapping fd -> tag.
    fn simulate_actions(initial: &[(i32, &str)], actions: &[i32]) -> std::collections::BTreeMap<i32, String> {
        let mut table: std::collections::BTreeMap<i32, String> = initial.iter().map(|&(fd, tag)| (fd, tag.to_string())).collect();
        for chunk in actions.chunks_exact(3) {
            match chunk[0] {
                1 => {
                    let src = table.get(&chunk[1]).unwrap_or_else(|| panic!("dup2 from closed fd {}", chunk[1])).clone();
                    table.insert(chunk[2], src);
                }
                2 => { table.remove(&chunk[1]); }
                3 | 4 => {}
                other => panic!("unexpected action {other}"),
            }
        }
        table
    }

    #[test]
    fn build_fd_actions_stages_overlapping_and_stdio_shared_extra_fds() {
        // Overlapping targets: (4 -> 5) and (5 -> 6) must each receive their original file.
        let actions = build_fd_actions(None, None, None, 8, 9, &[(4, 5), (5, 6)], 0, 0, 0, 0);
        let after = simulate_actions(&[(0, "in"), (1, "out"), (2, "err"), (3, "root"), (4, "f4"), (5, "f5"), (8, "sout"), (9, "serr")], &actions);
        assert_eq!(after.get(&5).map(String::as_str), Some("f4"));
        assert_eq!(after.get(&6).map(String::as_str), Some("f5"));
        assert!(!after.contains_key(&4));
        assert!(!after.contains_key(&10) && !after.contains_key(&11));

        // Swap: (4 -> 5) and (5 -> 4).
        let actions = build_fd_actions(None, None, None, 8, 9, &[(4, 5), (5, 4)], 0, 0, 0, 0);
        let after = simulate_actions(&[(0, "in"), (1, "out"), (2, "err"), (3, "root"), (4, "f4"), (5, "f5"), (8, "sout"), (9, "serr")], &actions);
        assert_eq!(after.get(&4).map(String::as_str), Some("f5"));
        assert_eq!(after.get(&5).map(String::as_str), Some("f4"));

        // Source shared with stdin (e.g. `exec 4<fifo; prog <&4`): stdin closes fd 7, but staged copy installs fd 4.
        let actions = build_fd_actions(Some(7), None, None, 8, 9, &[(7, 4)], 0, 0, 0, 0);
        let after = simulate_actions(&[(0, "in"), (1, "out"), (2, "err"), (3, "root"), (7, "fifo"), (8, "sout"), (9, "serr")], &actions);
        assert_eq!(after.get(&0).map(String::as_str), Some("fifo"));
        assert_eq!(after.get(&4).map(String::as_str), Some("fifo"));
        assert!(!after.contains_key(&7));

        // Source copied from stdout before `> file`: fd 5 keeps original stdout while fd 1 is redirected.
        let actions = build_fd_actions(None, Some(7), None, 8, 9, &[(1, 5)], 0, 0, 0, 0);
        let after = simulate_actions(&[(0, "in"), (1, "orig_out"), (2, "err"), (3, "root"), (7, "redir"), (8, "sout"), (9, "serr")], &actions);
        assert_eq!(after.get(&1).map(String::as_str), Some("redir"));
        assert_eq!(after.get(&5).map(String::as_str), Some("orig_out"));
        assert!(!after.contains_key(&7));
    }

}
