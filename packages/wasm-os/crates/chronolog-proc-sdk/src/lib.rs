//! Safe Rust bindings for the `chronolog_proc` Wasm host import surface provided by
//! Chronolog's `wasi-proc-v3` derivation runtime.
//!
//! Zero 9P, zero vsock, zero subprocesses: every call invokes the host jet or
//! log query/staging surface directly across linear memory.

use serde_json::{json, Value};

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn last_out_len() -> i32;
    fn read_last_out(out_ptr: i32, out_cap: i32) -> i32;
    fn sha256(ptr: i32, len: i32, out_hex_ptr: i32) -> i32;
    fn sha1(ptr: i32, len: i32, out_hex_ptr: i32) -> i32;
    fn deflate_raw(ptr: i32, len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn inflate_raw(ptr: i32, len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn cas_get(hash_ptr: i32, hash_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn cas_put(bytes_ptr: i32, bytes_len: i32, links_ptr: i32, links_len: i32, out_hash_ptr: i32) -> i32;
    fn log_query(topic_ptr: i32, topic_len: i32, q_ptr: i32, q_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn sql_query(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn sql_exec(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32) -> i32;
    fn source_query(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn source_push(topic_ptr: i32, topic_len: i32, req_ptr: i32, req_len: i32) -> i32;
    fn spawn(req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
mod host_stub {
    pub unsafe fn last_out_len() -> i32 { 0 }
    pub unsafe fn read_last_out(_out_ptr: i32, _out_cap: i32) -> i32 { 0 }
    pub unsafe fn sha256(_ptr: i32, _len: i32, _out_hex_ptr: i32) -> i32 { -1 }
    pub unsafe fn sha1(_ptr: i32, _len: i32, _out_hex_ptr: i32) -> i32 { -1 }
    pub unsafe fn deflate_raw(_ptr: i32, _len: i32, _out_ptr: i32, _out_cap: i32) -> i32 { -1 }
    pub unsafe fn inflate_raw(_ptr: i32, _len: i32, _out_ptr: i32, _out_cap: i32) -> i32 { -1 }
    pub unsafe fn cas_get(_hash_ptr: i32, _hash_len: i32, _out_ptr: i32, _out_cap: i32) -> i32 { -1 }
    pub unsafe fn cas_put(_bytes_ptr: i32, _bytes_len: i32, _links_ptr: i32, _links_len: i32, _out_hash_ptr: i32) -> i32 { -1 }
    pub unsafe fn log_query(_tp: i32, _tl: i32, _qp: i32, _ql: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn sql_query(_tp: i32, _tl: i32, _rp: i32, _rl: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn sql_exec(_tp: i32, _tl: i32, _rp: i32, _rl: i32) -> i32 { -1 }
    pub unsafe fn source_query(_tp: i32, _tl: i32, _rp: i32, _rl: i32, _op: i32, _oc: i32) -> i32 { -1 }
    pub unsafe fn source_push(_tp: i32, _tl: i32, _rp: i32, _rl: i32) -> i32 { -1 }
    pub unsafe fn spawn(_rp: i32, _rl: i32, _op: i32, _oc: i32) -> i32 { -1 }
}

#[cfg(not(target_arch = "wasm32"))]
use host_stub::*;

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
    pub exit_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub fn spawn_package(
    package: &str,
    args: &[String],
    env: &std::collections::BTreeMap<String, String>,
    cwd: &str,
    stdin: &[u8],
) -> Result<SpawnResult, String> {
    let req = json!({
        "package": package,
        "args": args,
        "env": env,
        "cwd": cwd,
        "stdinBase64": b64_encode(stdin),
    });
    spawn_request(&req)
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
    let exit_code = v.get("exitCode").and_then(Value::as_i64).unwrap_or(1) as i32;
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
    Ok(SpawnResult { exit_code, stdout, stderr })
}

// --- Zero-dep Base64 helpers (shared by SDK, shell, and git) ------------------------------------

const B64_ENC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ENC[((n >> 18) & 63) as usize] as char);
        out.push(B64_ENC[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64_ENC[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64_ENC[(n & 63) as usize] as char } else { '=' });
    }
    out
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
