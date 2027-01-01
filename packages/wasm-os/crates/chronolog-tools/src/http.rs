use flate2::read::GzDecoder;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use crate::git_push::{is_sha, push_with, Store};
use tar::Archive;

#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
    /// Where the answer came from, after redirects.
    pub url: Option<String>,
}

impl HttpResponse {
    /// An error where a Git server at `url` did not do what it was asked.
    pub(crate) fn good(&self, url: &str) -> Result<(), String> {
        match self.status {
            200..=299 => Ok(()),
            401 | 403 => Err(format!("{url} wants other credentials (HTTP {}): give them as https://<user>:<token>@..., or with `git config http.extraHeader`", self.status)),
            status => Err(format!("HTTP {status} from {url}")),
        }
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

/// The body of a request, read as it is sent.
pub struct Upload<'a> {
    pub length: u64,
    pub body: &'a mut dyn Read,
}

impl Upload<'static> {
    pub fn none() -> Self { Upload { length: 0, body: Box::leak(Box::new(std::io::empty())) } }
}

/// What performs a request: its URL, method, headers and body.
pub type HttpFn<'a> = dyn FnMut(&str, &str, &[(String, String)], Upload) -> Result<HttpResponse, String> + 'a;

/// Direct `/dev/http` streaming HTTP exchange (zero Python dependency; works in both
/// resident jobs and one-shot runs with `answers`).
/// Protocol (docs/PROC_HTTP.md): open `/dev/http` RW, write
/// `{"method":...,"url":...,"headers":[[k,v],...],"length":N}\n` followed by N body bytes,
/// then read `{"status":...,"headers":[[k,v],...],"url":...}\n` (or `{"error":...}\n`)
/// followed by the response body until EOF (retrying `WouldBlock`).
pub fn chronolog_http_upload(url: &str, method: &str, headers: &[(String, String)], upload: Upload) -> Result<HttpResponse, String> {
    let header_pairs: Vec<[&str; 2]> = headers.iter().map(|(k, v)| [k.as_str(), v.as_str()]).collect();
    let mut req = json!({ "method": method, "url": url, "headers": header_pairs });
    if upload.length > 0 {
        req["length"] = json!(upload.length);
    }
    let line = format!("{req}\n");
    let mut dev = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/http")
        .map_err(|e| format!("http:unavailable ({e})"))?;
    dev.write_all(line.as_bytes()).map_err(|e| format!("http:write:{e}"))?;
    if std::io::copy(upload.body, &mut dev).map_err(|e| format!("http:write:{e}"))? != upload.length {
        return Err("http:write:the body is shorter than it was said to be".to_string());
    }
    let mut rest = BufReader::with_capacity(65536, Awaited(dev));
    let mut head = Vec::new();
    rest.read_until(b'\n', &mut head).map_err(|e| format!("http:read:{e}"))?;
    if head.last() != Some(&b'\n') {
        return Err("http:truncated".to_string());
    }
    let reply: Value = serde_json::from_slice(&head).map_err(|_| "http:invalid_answer".to_string())?;
    if let Some(err) = reply.get("error").and_then(Value::as_str) {
        return match reply.get("detail").and_then(Value::as_str) {
            Some(detail) if !detail.is_empty() => Err(format!("http:{err} ({detail})")),
            _ => Err(format!("http:{err}")),
        };
    }
    let status = reply.get("status").and_then(Value::as_u64).ok_or_else(|| "http:invalid_answer".to_string())? as u16;
    let mut resp_headers = BTreeMap::new();
    if let Some(pairs) = reply.get("headers").and_then(Value::as_array) {
        for pair in pairs {
            if let Some(arr) = pair.as_array() {
                if let (Some(k), Some(v)) = (arr.first().and_then(Value::as_str), arr.get(1).and_then(Value::as_str)) {
                    resp_headers.insert(k.to_string(), v.to_string());
                }
            }
        }
    }
    let mut resp_body = Vec::new();
    rest.read_to_end(&mut resp_body).map_err(|e| format!("http:read:{e}"))?;
    let url = reply.get("url").and_then(Value::as_str).map(str::to_string);
    Ok(HttpResponse { status, headers: resp_headers, body: resp_body, url })
}

pub fn chronolog_http_headers(url: &str, method: &str, headers: &[(String, String)], body: Option<&[u8]>) -> Result<HttpResponse, String> {
    let mut body = body.unwrap_or(&[]);
    chronolog_http_upload(url, method, headers, Upload { length: body.len() as u64, body: &mut body })
}

pub fn chronolog_http(url: &str, method: &str, body: Option<&[u8]>) -> Result<HttpResponse, String> {
    chronolog_http_headers(url, method, &[], body)
}

/// The device, read again until the answer is there.
struct Awaited(fs::File);
impl Read for Awaited {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        loop {
            match self.0.read(into) {
                Err(e) if e.kind() == ErrorKind::WouldBlock => continue,
                other => return other,
            }
        }
    }
}

// --- Command lines -------------------------------------------------------------------------------

/// An option of a command: its letter (`\0` for none), its long name, and whether it takes a value.
pub(crate) type OptionOf = (char, &'static str, bool);

/// The options of a command line by their long names, each with its value, and its operands under the name "".
/// Letters may stand together and the last may have its value attached (`-sSLo out`, `-oout`). What the command does
/// not know is an error: its value would be taken for an address.
pub(crate) fn split_args(args: &[String], options: &[OptionOf]) -> Result<Vec<(&'static str, String)>, String> {
    let mut out = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            out.extend(args.by_ref().map(|a| ("", a.clone())));
        } else if let Some(long) = arg.strip_prefix("--") {
            let (name, attached) = long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value.to_string())));
            let &(_, name, takes) = options.iter().find(|o| o.1 == name).ok_or_else(|| format!("option --{name}: is not supported"))?;
            out.push((name, match (takes, attached) {
                (true, Some(value)) => value,
                (true, None) => args.next().cloned().ok_or_else(|| format!("option --{name}: requires a value"))?,
                (false, None) => String::new(),
                (false, Some(_)) => return Err(format!("option --{name}: takes no value")),
            }));
        } else if arg.len() > 1 && arg.starts_with('-') {
            let mut letters = arg[1..].chars();
            while let Some(letter) = letters.next() {
                let &(_, name, takes) = options.iter().find(|o| o.0 == letter && letter != '\0')
                    .ok_or_else(|| format!("option -{letter}: is not supported"))?;
                if !takes { out.push((name, String::new())); continue; }
                let attached = letters.as_str();
                out.push((name, if attached.is_empty() {
                    args.next().cloned().ok_or_else(|| format!("option -{letter}: requires a value"))?
                } else { attached.to_string() }));
                break;
            }
        } else {
            out.push(("", arg.clone()));
        }
    }
    Ok(out)
}

fn with_scheme(url: &str) -> String {
    if url.starts_with("http://") || url.starts_with("https://") { url.to_string() } else { format!("https://{url}") }
}

/// The name a download gets from its address.
fn name_in(url: &str) -> String {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let path = path.split_once("://").map_or(path, |(_, rest)| rest);
    match path.trim_end_matches('/').split_once('/').and_then(|(_, path)| path.rsplit('/').next()) {
        Some(name) if !name.is_empty() && name != "." && name != ".." => name.to_string(),
        _ => "index.html".to_string(),
    }
}

fn header_of(line: &str) -> Option<(String, String)> {
    let (name, value) = line.split_once(':')?;
    (!name.trim().is_empty()).then(|| (name.trim().to_string(), value.trim().to_string()))
}

/// The bytes of a file, or those of standard input for `-`.
fn read_input(name: &str, cwd: &Path) -> std::io::Result<Vec<u8>> {
    if name != "-" { return fs::read(cwd.join(name)); }
    let mut all = Vec::new();
    std::io::stdin().read_to_end(&mut all).map(|_| all)
}

// --- curl ----------------------------------------------------------------------------------------

const CURL_OPTIONS: &[OptionOf] = &[
    ('h', "help", false), ('f', "fail", false), ('\0', "fail-with-body", false), ('i', "include", false), ('I', "head", false),
    ('O', "remote-name", false), ('o', "output", true), ('D', "dump-header", true), ('\0', "create-dirs", false), ('w', "write-out", true),
    ('X', "request", true), ('H', "header", true), ('A', "user-agent", true), ('e', "referer", true), ('u', "user", true), ('r', "range", true),
    ('d', "data", true), ('\0', "data-ascii", true), ('\0', "data-raw", true), ('\0', "data-binary", true), ('\0', "data-urlencode", true),
    ('\0', "json", true), ('G', "get", false), ('\0', "url", true),
    // Whoever performs the request decides these: redirects are followed, certificates checked, and time is theirs
    ('s', "silent", false), ('S', "show-error", false), ('L', "location", false), ('k', "insecure", false), ('v', "verbose", false),
    ('#', "progress-bar", false), ('\0', "no-progress-meter", false), ('N', "no-buffer", false), ('g', "globoff", false), ('q', "disable", false),
    ('4', "ipv4", false), ('6', "ipv6", false), ('\0', "compressed", false), ('\0', "http1.1", false), ('\0', "http2", false), ('\0', "http3", false),
    ('\0', "tlsv1.2", false), ('\0', "tlsv1.3", false), ('\0', "proto", true), ('\0', "proto-redir", true), ('\0', "max-redirs", true),
    ('m', "max-time", true), ('\0', "connect-timeout", true), ('\0', "retry", true), ('\0', "retry-delay", true), ('\0', "retry-max-time", true),
    ('\0', "retry-all-errors", false), ('\0', "retry-connrefused", false), ('y', "speed-time", true), ('Y', "speed-limit", true),
];

fn percent_encoded(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// The data that one option adds to a request.
fn curl_data(option: &str, value: &str, cwd: &Path) -> Result<Vec<u8>, String> {
    let file = |name: &str| read_input(name, cwd).map_err(|e| format!("{name}: {e}"));
    if option == "data-urlencode" {
        // `content`, `=content`, `name=content`, `@file` or `name@file`
        let (name, content) = match value.find('=').or_else(|| value.find('@')) {
            Some(at) if value.as_bytes()[at] == b'=' => (&value[..at], value.as_bytes()[at + 1..].to_vec()),
            Some(at) => (&value[..at], file(&value[at + 1..])?),
            None => ("", value.as_bytes().to_vec()),
        };
        let encoded = percent_encoded(&content);
        return Ok(if name.is_empty() { encoded } else { format!("{name}={encoded}") }.into_bytes());
    }
    let Some(name) = value.strip_prefix('@').filter(|_| option != "data-raw") else { return Ok(value.as_bytes().to_vec()) };
    let mut bytes = file(name)?;
    if matches!(option, "data" | "data-ascii") { bytes.retain(|b| !matches!(b, b'\r' | b'\n' | 0)); }
    Ok(bytes)
}

/// What `-w` prints.
fn curl_write_out(format: &str, url: &str, method: &str, res: &HttpResponse) -> String {
    let mut out = String::new();
    let mut rest = format;
    while let Some(c) = rest.chars().next() {
        rest = &rest[c.len_utf8()..];
        match c {
            '\\' => {
                let Some(escaped) = rest.chars().next() else { out.push('\\'); break };
                rest = &rest[escaped.len_utf8()..];
                match escaped { 'n' => out.push('\n'), 'r' => out.push('\r'), 't' => out.push('\t'), '\\' => out.push('\\'), other => { out.push('\\'); out.push(other); } }
            }
            '%' if rest.starts_with('%') => { out.push('%'); rest = &rest[1..]; }
            '%' if rest.starts_with('{') && rest.contains('}') => {
                let (name, after) = rest[1..].split_once('}').unwrap_or_default();
                rest = after;
                match name {
                    "http_code" | "response_code" => out.push_str(&format!("{:03}", res.status)),
                    "size_download" => out.push_str(&res.body.len().to_string()),
                    "content_type" => out.push_str(res.header("content-type").unwrap_or("")),
                    "url_effective" => out.push_str(res.url.as_deref().unwrap_or(url)),
                    "url" => out.push_str(url),
                    "method" => out.push_str(method),
                    other => eprintln!("curl: unknown --write-out variable: '{other}'"),
                }
            }
            c => out.push(c),
        }
    }
    out
}

pub fn run_curl_with<F>(args: &[String], cwd: &Path, mut http_fn: F) -> i32
where
    F: FnMut(&str, &str, &[(String, String)], Option<&[u8]>) -> Result<HttpResponse, String>,
{
    let options = match split_args(args, CURL_OPTIONS) {
        Ok(options) => options,
        Err(e) => { eprintln!("curl: {e}"); return 2; }
    };
    let mut method: Option<String> = None;
    let mut headers: Vec<(String, String)> = Vec::new();
    // Headers that `-H 'Name:'` keeps out of the request
    let mut without: Vec<String> = Vec::new();
    let mut data: Option<Vec<u8>> = None;
    let (mut out_file, mut head_file, mut write_out): (Option<String>, Option<String>, Option<String>) = (None, None, None);
    let (mut remote_name, mut include_headers, mut head_only, mut fail, mut fail_with_body) = (false, false, false, false, false);
    let (mut in_query, mut is_json, mut create_dirs) = (false, false, false);
    let mut urls: Vec<String> = Vec::new();
    for (option, value) in options {
        match option {
            "help" => {
                println!("Usage: curl [-fiIOG] [-X METHOD] [-H \"K: V\"] [-d DATA] [-u USER:PASSWORD] [-o FILE] [-w FMT] URL");
                return 0;
            }
            "" | "url" => urls.push(value),
            "fail" => fail = true,
            "fail-with-body" => fail_with_body = true,
            "include" => include_headers = true,
            "head" => head_only = true,
            "remote-name" => remote_name = true,
            "output" => out_file = Some(value),
            "dump-header" => head_file = Some(value),
            "create-dirs" => create_dirs = true,
            "write-out" => write_out = Some(value),
            "request" => method = Some(value.to_uppercase()),
            "header" => match header_of(&value) {
                Some((name, value)) if value.is_empty() => without.push(name),
                Some(header) => headers.push(header),
                // `Name;` is a header without a value
                None => if let Some(name) = value.strip_suffix(';') { headers.push((name.trim().to_string(), String::new())) },
            },
            "user-agent" => headers.push(("User-Agent".to_string(), value)),
            "referer" => headers.push(("Referer".to_string(), value)),
            "range" => headers.push(("Range".to_string(), format!("bytes={value}"))),
            "user" => {
                let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, value);
                headers.push(("Authorization".to_string(), format!("Basic {encoded}")));
            }
            "get" => in_query = true,
            "data" | "data-ascii" | "data-raw" | "data-binary" | "data-urlencode" | "json" => {
                let more = match curl_data(option, &value, cwd) {
                    Ok(more) => more,
                    Err(e) => { eprintln!("curl: {e}"); return 26; }
                };
                match &mut data {
                    None => data = Some(more),
                    Some(all) => {
                        if option != "json" { all.push(b'&'); }
                        all.extend(more);
                    }
                }
                is_json |= option == "json";
            }
            // (what is for whoever performs the request)
            _ => {}
        }
    }
    let target = match urls.as_slice() {
        [] => { eprintln!("curl: no URL specified"); return 2; }
        [url] => with_scheme(url),
        _ => { eprintln!("curl: one URL at a time: {}", urls.join(" ")); return 2; }
    };
    let address = target.split('#').next().unwrap_or("");
    let url = match data.take_if(|_| in_query) {
        Some(query) => format!("{address}{}{}", if address.contains('?') { '&' } else { '?' }, String::from_utf8_lossy(&query)),
        None => address.to_string(),
    };
    if data.is_some() {
        let mut default = |name: &str, value: &str| {
            if !headers.iter().map(|(k, _)| k).chain(&without).any(|k| k.eq_ignore_ascii_case(name)) { headers.push((name.to_string(), value.to_string())); }
        };
        default("Content-Type", if is_json { "application/json" } else { "application/x-www-form-urlencoded" });
        if is_json { default("Accept", "application/json"); }
    }
    let usual = if head_only { "HEAD" } else if data.is_some() { "POST" } else { "GET" };
    let method = method.unwrap_or_else(|| usual.to_string());
    let res = match http_fn(&url, &method, &headers, data.as_deref()) {
        Ok(r) => r,
        Err(e) => { eprintln!("curl: {e}"); return 7; }
    };
    let put = |name: &str, bytes: &[u8]| -> Result<(), String> {
        if name == "-" { return std::io::stdout().write_all(bytes).map_err(|e| e.to_string()); }
        let path = cwd.join(name);
        if let Some(parent) = path.parent().filter(|_| create_dirs) { fs::create_dir_all(parent).map_err(|e| format!("{name}: {e}"))?; }
        fs::write(&path, bytes).map_err(|e| format!("write {name}: {e}"))
    };
    let mut head = format!("HTTP/1.1 {}\r\n", res.status);
    for (k, v) in &res.headers { head.push_str(&format!("{k}: {v}\r\n")); }
    head.push_str("\r\n");
    let failed = (fail || fail_with_body) && res.status >= 400;
    let written = (|| -> Result<(), String> {
        if let Some(name) = &head_file { put(name, head.as_bytes())?; }
        if failed && !fail_with_body { return Ok(()); }
        let mut out = if include_headers || head_only { head.into_bytes() } else { Vec::new() };
        if !head_only { out.extend_from_slice(&res.body); }
        let name = out_file.or_else(|| remote_name.then(|| name_in(&target)));
        put(name.as_deref().unwrap_or("-"), &out)
    })();
    if let Err(e) = written { eprintln!("curl: {e}"); return 23; }
    if let Some(format) = write_out { let _ = std::io::stdout().write_all(curl_write_out(&format, &url, &method, &res).as_bytes()); }
    if failed {
        eprintln!("curl: (22) The requested URL returned error: {}", res.status);
        return 22;
    }
    0
}

// --- wget ----------------------------------------------------------------------------------------

const WGET_OPTIONS: &[OptionOf] = &[
    ('h', "help", false), ('q', "quiet", false), ('S', "server-response", false), ('O', "output-document", true), ('P', "directory-prefix", true),
    ('\0', "header", true), ('U', "user-agent", true), ('\0', "post-data", true), ('\0', "no-clobber", false), ('\0', "no-verbose", false),
    // `-nc` and `-nv` have two letters
    ('n', "no", true),
    // Whoever performs the request decides these, and a file is always fetched whole
    ('v', "verbose", false), ('c', "continue", false), ('N', "timestamping", false), ('4', "inet4-only", false), ('6', "inet6-only", false),
    ('T', "timeout", true), ('t', "tries", true), ('\0', "connect-timeout", true), ('\0', "read-timeout", true), ('\0', "waitretry", true),
    ('\0', "retry-connrefused", false), ('\0', "max-redirect", true), ('\0', "no-check-certificate", false), ('\0', "no-cache", false),
    ('\0', "show-progress", false), ('\0', "progress", true), ('\0', "no-directories", false), ('\0', "no-host-directories", false),
    ('\0', "https-only", false), ('\0', "secure-protocol", true),
];

pub fn run_wget_with<F>(args: &[String], cwd: &Path, mut http_fn: F) -> i32
where
    F: FnMut(&str, &str, &[(String, String)], Option<&[u8]>) -> Result<HttpResponse, String>,
{
    let options = match split_args(args, WGET_OPTIONS) {
        Ok(options) => options,
        Err(e) => { eprintln!("wget: {e}"); return 2; }
    };
    let (mut quiet, mut show_headers, mut keep) = (false, false, false);
    let mut headers: Vec<(String, String)> = Vec::new();
    let (mut out_file, mut data): (Option<String>, Option<String>) = (None, None);
    let mut dir = cwd.to_path_buf();
    let mut urls: Vec<String> = Vec::new();
    for (option, value) in options {
        match option {
            "help" => { println!("Usage: wget [-qS] [-nc] [-O FILE|-] [-P DIR] [--header \"K: V\"] [--post-data DATA] URL..."); return 0; }
            "" => urls.push(with_scheme(&value)),
            "quiet" | "no-verbose" => quiet = true,
            "server-response" => show_headers = true,
            "output-document" => out_file = Some(value),
            "directory-prefix" => dir = cwd.join(value),
            "header" => match header_of(&value) {
                Some(header) => headers.push(header),
                None => { eprintln!("wget: header '{value}' is no 'Name: value'"); return 2; }
            },
            "user-agent" => headers.push(("User-Agent".to_string(), value)),
            "post-data" => data = Some(value),
            "no-clobber" => keep = true,
            "no" => match value.as_str() {
                "c" => keep = true,
                "v" => quiet = true,
                "d" | "H" => {}
                other => { eprintln!("wget: option -n{other}: is not supported"); return 2; }
            },
            _ => {}
        }
    }
    if urls.is_empty() { eprintln!("wget: missing URL"); return 1; }
    if data.is_some() && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
        headers.push(("Content-Type".to_string(), "application/x-www-form-urlencoded".to_string()));
    }
    let method = if data.is_some() { "POST" } else { "GET" };
    let save = |path: &Path, bytes: &[u8]| {
        if let Some(parent) = path.parent() { let _ = fs::create_dir_all(parent); }
        if let Err(e) = fs::write(path, bytes) { eprintln!("wget: {}: {e}", path.display()); return false; }
        if !quiet { eprintln!("Saved '{}' ({} bytes)", path.display(), bytes.len()); }
        true
    };
    // With -O, everything goes into one file
    let mut all = Vec::new();
    let mut rc = 0;
    for url in &urls {
        let path = dir.join(name_in(url));
        if keep && out_file.is_none() && path.exists() {
            if !quiet { eprintln!("File '{}' already there; not retrieving.", path.display()); }
            continue;
        }
        let res = match http_fn(url, method, &headers, data.as_deref().map(str::as_bytes)) {
            Ok(r) => r,
            Err(e) => { eprintln!("wget: {e}"); rc = 4; continue; }
        };
        if show_headers {
            eprintln!("  HTTP/1.1 {}", res.status);
            for (k, v) in &res.headers { eprintln!("  {k}: {v}"); }
        }
        if res.status >= 400 {
            eprintln!("wget: server returned HTTP {}", res.status);
            rc = 8;
        } else if out_file.is_some() {
            all.extend_from_slice(&res.body);
        } else if !save(&path, &res.body) {
            return 3;
        }
    }
    match out_file.as_deref() {
        Some("-") => if std::io::stdout().write_all(&all).is_err() { return 3; },
        // (a failure leaves the file that is there)
        Some(name) if rc == 0 || !all.is_empty() => if !save(&dir.join(name), &all) { return 3; },
        _ => {}
    }
    rc
}

// --- Git HTTPS (clone from a tarball, and the refs of a server; pushes are in git_push.rs) ------

fn safe_tar_rel(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim_start_matches("./");
    let rel = trimmed.split_once('/').map(|(_, r)| r).unwrap_or(trimmed);
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\0') {
        return Err(format!("Unsafe archive path: {rel}"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            _ => return Err(format!("Unsafe archive path: {rel}")),
        }
    }
    if out.as_os_str().is_empty() { return Err(format!("Unsafe archive path: {rel}")); }
    Ok(out)
}

pub fn parse_github_archive_url(url: &str) -> (String, String) {
    let clean = url.trim().trim_end_matches('/');
    if let Some(rest) = clean.strip_prefix("https://github.com/").or_else(|| clean.strip_prefix("http://github.com/")) {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() >= 2 {
            let owner = parts[0];
            let repo = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
            let git_ref = if parts.len() >= 4 && parts[2] == "tree" { parts[3] } else { "HEAD" };
            return (format!("https://codeload.github.com/{owner}/{repo}/tar.gz/{git_ref}"), repo.to_string());
        }
    }
    let base = clean.split('?').next().unwrap_or("").rsplit('/').next().unwrap_or("repo");
    let dir = base.strip_suffix(".git").or_else(|| base.strip_suffix(".tar.gz")).or_else(|| base.strip_suffix(".tgz")).unwrap_or(base);
    (clean.to_string(), if dir.is_empty() { "repo".to_string() } else { dir.to_string() })
}

pub fn pkt_line(payload: &[u8]) -> Vec<u8> {
    let len = payload.len() + 4;
    let mut out = format!("{len:04x}").into_bytes();
    out.extend_from_slice(payload);
    out
}

pub fn parse_pkt_lines(data: &[u8]) -> Vec<Vec<u8>> {
    let mut lines = Vec::new();
    let mut i = 0;
    while i + 4 <= data.len() {
        let Ok(hdr) = std::str::from_utf8(&data[i..i + 4]) else { break };
        let Ok(len) = usize::from_str_radix(hdr, 16) else { break };
        if len == 0 { i += 4; continue; }
        if len < 4 || i + len > data.len() { break; }
        lines.push(data[i + 4..i + len].to_vec());
        i += len;
    }
    lines
}

/// A clone is one commit of the files as they are now, so a depth or a single branch is what it has anyway.
const CLONE_OPTIONS: &[OptionOf] = &[
    ('b', "branch", true), ('\0', "depth", true), ('\0', "single-branch", false), ('\0', "no-single-branch", false), ('\0', "no-tags", false),
    ('q', "quiet", false), ('v', "verbose", false), ('\0', "progress", false), ('\0', "filter", true),
];

pub fn git_https_clone_with<F, R>(args: &[String], cwd: &Path, mut http_fn: F, mut run_shell: R) -> Result<(), String>
where
    F: FnMut(&str, &str, Option<&[u8]>) -> Result<HttpResponse, String>,
    R: FnMut(&str, &Path) -> Result<i32, String>,
{
    let usage = || "usage: git clone [-b <branch>] [--depth <n>] <https://...> [directory]".to_string();
    let (mut pos, mut branch) = (Vec::new(), None);
    for (option, value) in split_args(args, CLONE_OPTIONS)? {
        match option {
            "" => pos.push(value),
            "branch" => branch = Some(value),
            _ => {}
        }
    }
    let (url, dest_raw) = match pos.as_slice() {
        [url] => (url.as_str(), None),
        [url, dest] => (url.as_str(), Some(dest.as_str())),
        _ => return Err(usage()),
    };
    let (mut archive_url, default_dir) = parse_github_archive_url(url);
    if let Some(branch) = branch {
        let Some(base) = archive_url.strip_prefix("https://codeload.github.com/").and(archive_url.rsplit_once("/tar.gz/")).map(|(base, _)| base) else {
            return Err(format!("only a repository of GitHub has branches to choose here, and {url} is none"));
        };
        archive_url = format!("{base}/tar.gz/{branch}");
    }
    let dest = cwd.join(dest_raw.unwrap_or(&default_dir));
    if fs::symlink_metadata(&dest).is_ok() && !fs::read_dir(&dest).is_ok_and(|mut entries| entries.next().is_none()) {
        return Err(format!("fatal: destination path '{}' already exists and is not an empty directory.", dest_raw.unwrap_or(&default_dir)));
    }
    let res = http_fn(&archive_url, "GET", None)?;
    if res.status < 200 || res.status >= 300 {
        return Err(format!("HTTP {} fetching {archive_url}", res.status));
    }
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let gz = GzDecoder::new(&res.body[..]);
    let mut ar = Archive::new(gz);
    for entry in ar.entries().map_err(|e| format!("tar: {e}"))? {
        let mut entry = entry.map_err(|e| format!("tar entry: {e}"))?;
        if !entry.header().entry_type().is_file() { continue; }
        let raw_name = entry.path().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
        let rel = safe_tar_rel(&raw_name)?;
        let target = dest.join(rel);
        if let Some(p) = target.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        fs::write(&target, &buf).map_err(|e| e.to_string())?;
    }
    let quoted_url = format!("'{}'", url.replace('\'', "'\\''"));
    let quoted_msg = format!("'Import {}'", url.replace('\'', "'\\''"));
    let cmd = format!("git init && git remote add upstream {quoted_url} && git add . && git commit -m {quoted_msg}");
    let rc = run_shell(&cmd, &dest)?;
    if rc != 0 { return Err(format!("git init/commit exited with {rc}")); }
    println!("Cloned {url} into {} (native Chronolog Git)", dest.display());
    Ok(())
}

/// Where a Git server is asked, and the headers it gets: credentials that stand in the address, and those of `http.extraHeader`.
pub(crate) fn connect(address: &str, config: &Value) -> (String, Vec<(String, String)>) {
    let mut headers = Vec::new();
    let mut url = address.trim_end_matches('/').to_string();
    if let Some((scheme, rest)) = address.trim_end_matches('/').split_once("://") {
        let host_end = rest.find('/').unwrap_or(rest.len());
        if let Some(at) = rest[..host_end].rfind('@') {
            let (user, password) = rest[..at].split_once(':').unwrap_or((&rest[..at], ""));
            let said = [percent_decoded(user), b":".to_vec(), percent_decoded(password)].concat();
            headers.push(("Authorization".to_string(), format!("Basic {}", base64::Engine::encode(&base64::engine::general_purpose::STANDARD, said))));
            url = format!("{scheme}://{}", &rest[at + 1..]);
        }
    }
    let extra = config.as_object().into_iter().flatten().find(|(key, _)| key.eq_ignore_ascii_case("http.extraheader"));
    headers.extend(extra.and_then(|(_, value)| header_of(value.as_str()?)));
    (url, headers)
}

fn percent_decoded(text: &str) -> Vec<u8> {
    let (mut out, mut rest) = (Vec::new(), text.as_bytes());
    while let Some((&byte, after)) = rest.split_first() {
        let coded = after.get(..2).and_then(|hex| std::str::from_utf8(hex).ok()).and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match coded.filter(|_| byte == b'%') {
            Some(byte) => { out.push(byte); rest = &after[2..]; }
            None => { out.push(byte); rest = after; }
        }
    }
    out
}

/// The branches and tags that the server has, by name.
fn remote_refs(address: &str, config: &Value, http: &mut HttpFn) -> Result<BTreeMap<String, String>, String> {
    let (url, headers) = connect(address, config);
    let res = http(&format!("{url}/info/refs?service=git-upload-pack"), "GET", &headers, Upload::none())?;
    res.good(&url)?;
    let mut refs = BTreeMap::new();
    for line in parse_pkt_lines(&res.body) {
        let line = String::from_utf8_lossy(&line);
        let clean = line.trim_end_matches('\n').split('\0').next().unwrap_or("");
        if let Some((sha, name)) = clean.split_once(' ').filter(|(sha, _)| is_sha(sha)) { refs.insert(name.to_string(), sha.to_string()); }
    }
    Ok(refs)
}

pub(crate) fn url_in<'a>(args: &'a [String], usage: &str) -> Result<&'a String, String> {
    args.iter().find(|a| a.starts_with("http://") || a.starts_with("https://")).ok_or_else(|| usage.to_string())
}

pub fn git_https_ls_remote_with(args: &[String], cwd: &Path, http: &mut HttpFn) -> Result<(), String> {
    // (works outside a repository too)
    let config = Store::open(cwd).map_or(Value::Null, |store| store.meta["config"].clone());
    for (name, sha) in remote_refs(url_in(args, "usage: git ls-remote <https://...>")?, &config, http)? { println!("{sha}\t{name}"); }
    Ok(())
}

/// Records where the branches and tags of the server are. It brings no objects, so only those whose commit is here are
/// recorded: a name for a commit that is missing would break every command that follows it.
pub fn git_https_fetch_with(args: &[String], cwd: &Path, http: &mut HttpFn) -> Result<(), String> {
    let url = url_in(args, "usage: git fetch <https://...>")?;
    let mut store = Store::open(cwd)?;
    let (mut known, mut missing) = (Vec::new(), Vec::new());
    for (name, sha) in remote_refs(url, &store.meta["config"], http)? {
        let local = match name.strip_prefix("refs/heads/") {
            Some(branch) => format!("refs/remotes/upstream/{branch}"),
            None if name.starts_with("refs/tags/") && !name.ends_with("^{}") => name,
            None => continue,
        };
        if store.has_commit(&sha) || store.meta["tags"].get(&sha).is_some() { known.push((local, sha)); } else { missing.push(local); }
    }
    for (name, sha) in &known {
        println!("{sha}\t{name}");
        store.meta["branches"][name.as_str()] = json!(sha);
    }
    if !known.is_empty() { store.save()?; }
    if missing.is_empty() { return Ok(()); }
    Err(format!("fetching commits over HTTPS is not supported here, and the commits of {} are not in this repository; `git clone` has the files as they are now", missing.join(", ")))
}

pub fn run_curl(args: &[String], cwd: &Path) -> i32 {
    run_curl_with(args, cwd, chronolog_http_headers)
}

pub fn run_wget(args: &[String], cwd: &Path) -> i32 {
    run_wget_with(args, cwd, chronolog_http_headers)
}

pub fn run_git_https(args: &[String], cwd: &Path) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    let run_shell = |cmd: &str, dir: &Path| -> Result<i32, String> {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let argv = vec!["sh".to_string(), "-c".to_string(), cmd.to_string()];
        let r = chronolog_proc_sdk::spawn_package("sh", &argv, &env, &dir.to_string_lossy(), chronolog_proc_sdk::Stdin::Bytes(&[]))?;
        if !r.stdout.is_empty() { let _ = std::io::stdout().write_all(&r.stdout); }
        if !r.stderr.is_empty() { let _ = std::io::stderr().write_all(&r.stderr); }
        Ok(r.exit_code)
    };
    let res = match sub {
        "clone" => git_https_clone_with(rest, cwd, chronolog_http, run_shell),
        "ls-remote" => git_https_ls_remote_with(rest, cwd, &mut chronolog_http_upload),
        "fetch" => git_https_fetch_with(rest, cwd, &mut chronolog_http_upload),
        "push" => match push_with(rest, cwd, &mut chronolog_http_upload) {
            Ok((said, good)) => {
                eprint!("{said}");
                return if good { 0 } else { 1 };
            }
            Err(e) => Err(e),
        },
        _ => Err(format!("git-https: unsupported subcommand '{sub}'")),
    };
    match res {
        Ok(()) => 0,
        Err(e) => { eprintln!("git {sub}: {e}"); 128 }
    }
}
