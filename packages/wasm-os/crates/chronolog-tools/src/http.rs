use flate2::read::GzDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use serde_json::{json, Value};
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use tar::Archive;

#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

/// Direct `/dev/chronolog` HTTP receipt exchange (zero Python dependency).
/// Protocol: open `/dev/chronolog` RW, write `{"call":"http","request":{...}}\n`, read
/// `{"value":{"status":...,"headers":...,"length":N}}\n<N bytes>` (retrying `WouldBlock`
/// until the owner's signed receipt arrives).
pub fn chronolog_http(url: &str, method: &str, body: Option<&[u8]>) -> Result<HttpResponse, String> {
    let mut req = json!({ "method": method, "url": url });
    if let Some(b) = body {
        req["body"] = json!(String::from_utf8_lossy(b));
    }
    let (value, mut rest) = ask(req)?;
    response(&value, &mut rest)
}

/// Send a request and wait for its answer: what its first line says, and the bodies after it.
fn ask(request: Value) -> Result<(Value, impl BufRead), String> {
    let line = format!("{}\n", json!({ "call": "http", "request": request }));
    let mut dev = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/chronolog")
        .map_err(|e| format!("http:unavailable ({e})"))?;
    dev.write_all(line.as_bytes()).map_err(|e| format!("http:write:{e}"))?;
    let mut rest = BufReader::with_capacity(65536, Awaited(dev));
    let mut head = Vec::new();
    rest.read_until(b'\n', &mut head).map_err(|e| format!("http:read:{e}"))?;
    if head.last() != Some(&b'\n') { return Err("http:truncated".to_string()); }
    let mut reply: Value = serde_json::from_slice(&head).map_err(|_| "chronolog:invalid_answer".to_string())?;
    if let Some(err) = reply.get("error").and_then(Value::as_str) {
        return Err(err.to_string());
    }
    match reply["value"].take() {
        Value::Null => Err("chronolog:invalid_answer".to_string()),
        value => Ok((value, rest)),
    }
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

/// One answer: what `about` says of it, and its body, the next bytes of `rest`.
fn response(about: &Value, rest: &mut impl Read) -> Result<HttpResponse, String> {
    if let Some(error) = about.get("error").and_then(Value::as_str) { return Err(error.to_string()); }
    let length = about.get("length").and_then(Value::as_u64).unwrap_or(0) as usize;
    let mut body = vec![0; length];
    rest.read_exact(&mut body).map_err(|_| "http:truncated".to_string())?;
    let headers = about.get("headers").and_then(Value::as_object).map(|all| all.iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default();
    Ok(HttpResponse { status: about.get("status").and_then(Value::as_u64).unwrap_or(0) as u16, headers, body })
}

/// Takes the answer to the URL at an index of those asked for. An error stops the asking.
pub type Each<'a> = dyn FnMut(usize, Result<HttpResponse, String>) -> Result<(), String> + 'a;

/// The addresses one request names at most, and the bytes they take in it.
const BATCH: (usize, usize) = (64, 7_500);

/// GET many URLs, each named once, as few requests as their sites allow: the owner's device fetches
/// those of a request beside each other, and one receipt answers it. One body is held at a time.
pub fn chronolog_get_all(urls: &[String], accept: &str, each: &mut Each) -> Result<(), String> {
    let mut sites: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (at, url) in urls.iter().enumerate() {
        let site = url.match_indices('/').nth(2).map_or(url.as_str(), |(end, _)| &url[..end]);
        sites.entry(site).or_default().push(at);
    }
    let mut batches: Vec<Vec<usize>> = Vec::new();
    for asked in sites.into_values() {
        let mut bytes = BATCH.1;
        for at in asked {
            let more = urls[at].len() + 3;
            if bytes + more > BATCH.1 || batches.last().is_some_and(|b| b.len() == BATCH.0) { batches.push(Vec::new()); bytes = 0; }
            bytes += more;
            batches.last_mut().unwrap().push(at);
        }
    }
    batches.reverse();
    while let Some(batch) = batches.pop() {
        let also: Vec<&str> = batch[1..].iter().map(|at| urls[*at].as_str()).collect();
        let mut request = json!({ "method": "GET", "url": urls[batch[0]], "accept": accept });
        if !also.is_empty() { request["also"] = json!(also); }
        let (value, mut rest) = match ask(request) {
            Ok(answer) => answer,
            // A step could not take in all of them; it may take half
            Err(error) if error == "http:undeliverable" && batch.len() > 1 => {
                let (first, second) = batch.split_at(batch.len() / 2);
                batches.extend([second.to_vec(), first.to_vec()]);
                continue;
            }
            Err(error) => {
                for at in batch { each(at, Err(error.clone()))?; }
                continue;
            }
        };
        let one = [value.clone()];
        let parts = value.get("parts").and_then(Value::as_array).map_or(&one[..], Vec::as_slice);
        if parts.len() != batch.len() { return Err("chronolog:invalid_answer".to_string()); }
        let mut left = Vec::new();
        for (at, part) in batch.into_iter().zip(parts) {
            match response(part, &mut rest) {
                // The body of the receipt was full
                Err(error) if error == "http:deferred" => left.push(at),
                answer => each(at, answer)?,
            }
        }
        if !left.is_empty() { batches.push(left); }
    }
    Ok(())
}

pub fn run_curl_with<F>(args: &[String], cwd: &Path, mut http_fn: F) -> i32
where
    F: FnMut(&str, &str, Option<&[u8]>) -> Result<HttpResponse, String>,
{
    let mut method: Option<String> = None;
    let mut data: Option<Vec<u8>> = None;
    let mut out_file: Option<String> = None;
    let (mut remote_name, mut include_headers, mut head_only, mut fail_on_error) = (false, false, false, false);
    let mut write_out: Option<String> = None;
    let mut url: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "-h" || a == "--help" {
            println!("Usage: curl [-sSfIiOL] [-X METHOD] [-H \"K: V\"] [-d DATA] [-o FILE] [-w FMT] URL");
            return 0;
        }
        match a.as_str() {
            "-s" | "--silent" | "-S" | "--show-error" | "-L" | "--location" => {}
            "-f" | "--fail" => fail_on_error = true,
            "-i" | "--include" => include_headers = true,
            "-I" | "--head" => { head_only = true; method = Some("HEAD".to_string()); }
            "-O" | "--remote-name" => remote_name = true,
            "-X" | "--request" if i + 1 < args.len() => { i += 1; method = Some(args[i].to_uppercase()); }
            "-H" | "--header" if i + 1 < args.len() => { i += 1; }
            "-d" | "--data" | "--data-raw" | "--data-binary" if i + 1 < args.len() => {
                i += 1;
                let val = &args[i];
                if let Some(fp) = val.strip_prefix('@').filter(|_| a != "--data-raw") {
                    let p = if Path::new(fp).is_absolute() { PathBuf::from(fp) } else { cwd.join(fp) };
                    match fs::read(&p) {
                        Ok(b) => data = Some(b),
                        Err(e) => { eprintln!("curl: {fp}: {e}"); return 26; }
                    }
                } else {
                    data = Some(val.as_bytes().to_vec());
                }
                if method.is_none() { method = Some("POST".to_string()); }
            }
            "-o" | "--output" if i + 1 < args.len() => { i += 1; out_file = Some(args[i].clone()); }
            "-w" | "--write-out" if i + 1 < args.len() => { i += 1; write_out = Some(args[i].clone()); }
            s if s.starts_with('-') && s.len() > 2 && !s.starts_with("--") => {
                for ch in s[1..].chars() {
                    match ch {
                        'f' => fail_on_error = true,
                        'i' => include_headers = true,
                        'I' => { head_only = true; method = Some("HEAD".to_string()); }
                        'O' => remote_name = true,
                        _ => {}
                    }
                }
            }
            s if !s.starts_with('-') => url = Some(s.to_string()),
            _ => {}
        }
        i += 1;
    }
    let Some(mut target_url) = url else {
        eprintln!("curl: no URL specified");
        return 2;
    };
    if !target_url.starts_with("http://") && !target_url.starts_with("https://") {
        target_url = format!("https://{target_url}");
    }
    let m = method.as_deref().unwrap_or("GET");
    let res = match http_fn(&target_url, m, data.as_deref()) {
        Ok(r) => r,
        Err(e) => { eprintln!("curl: {e}"); return 7; }
    };
    if fail_on_error && res.status >= 400 {
        eprintln!("curl: (22) The requested URL returned error: {}", res.status);
        return 22;
    }
    if remote_name && out_file.is_none() {
        let base = target_url.split('?').next().unwrap_or("").trim_end_matches('/').rsplit('/').next().unwrap_or("index.html");
        out_file = Some(if base.is_empty() { "index.html".to_string() } else { base.to_string() });
    }
    if include_headers || head_only {
        let _ = write!(std::io::stdout(), "HTTP/1.1 {}\r\n", res.status);
        for (k, v) in &res.headers {
            let _ = write!(std::io::stdout(), "{k}: {v}\r\n");
        }
        let _ = write!(std::io::stdout(), "\r\n");
    }
    if !head_only {
        if let Some(fp) = out_file {
            let p = if Path::new(&fp).is_absolute() { PathBuf::from(&fp) } else { cwd.join(&fp) };
            if let Err(e) = fs::write(&p, &res.body) {
                eprintln!("curl: write {fp}: {e}");
                return 23;
            }
        } else {
            let _ = std::io::stdout().write_all(&res.body);
        }
    }
    if let Some(fmt) = write_out {
        let out = fmt.replace("%{http_code}", &res.status.to_string()).replace("%{size_download}", &res.body.len().to_string());
        let _ = write!(std::io::stdout(), "{out}");
    }
    0
}

pub fn run_wget_with<F>(args: &[String], cwd: &Path, mut http_fn: F) -> i32
where
    F: FnMut(&str, &str, Option<&[u8]>) -> Result<HttpResponse, String>,
{
    let (mut quiet, mut show_headers) = (false, false);
    let mut out_file: Option<String> = None;
    let mut dir_prefix: Option<PathBuf> = None;
    let mut url: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        match a.as_str() {
            "-h" | "--help" => { println!("Usage: wget [-qS] [-O file|-] [-P dir] URL"); return 0; }
            "-q" | "--quiet" => quiet = true,
            "-S" | "--server-response" => show_headers = true,
            "-O" | "--output-document" if i + 1 < args.len() => { i += 1; out_file = Some(args[i].clone()); }
            "-P" | "--directory-prefix" if i + 1 < args.len() => {
                i += 1;
                dir_prefix = Some(if Path::new(&args[i]).is_absolute() { PathBuf::from(&args[i]) } else { cwd.join(&args[i]) });
            }
            "--header" if i + 1 < args.len() => { i += 1; }
            s if s.starts_with("-O") => out_file = Some(s[2..].to_string()),
            s if !s.starts_with('-') => url = Some(s.to_string()),
            _ => {}
        }
        i += 1;
    }
    let Some(mut target_url) = url else { eprintln!("wget: missing URL"); return 1; };
    if !target_url.starts_with("http://") && !target_url.starts_with("https://") {
        target_url = format!("https://{target_url}");
    }
    let res = match http_fn(&target_url, "GET", None) {
        Ok(r) => r,
        Err(e) => { eprintln!("wget: {e}"); return 4; }
    };
    if show_headers {
        eprintln!("  HTTP/1.1 {}", res.status);
        for (k, v) in &res.headers { eprintln!("  {k}: {v}"); }
    }
    if res.status >= 400 {
        eprintln!("wget: server returned HTTP {}", res.status);
        return 8;
    }
    if out_file.as_deref() == Some("-") {
        let _ = std::io::stdout().write_all(&res.body);
    } else {
        let name = out_file.unwrap_or_else(|| {
            let b = target_url.split('?').next().unwrap_or("").trim_end_matches('/').rsplit('/').next().unwrap_or("index.html");
            if b.is_empty() { "index.html".to_string() } else { b.to_string() }
        });
        let base_dir = dir_prefix.unwrap_or_else(|| cwd.to_path_buf());
        let p = if Path::new(&name).is_absolute() { PathBuf::from(&name) } else { base_dir.join(&name) };
        if let Some(parent) = p.parent() { let _ = fs::create_dir_all(parent); }
        if let Err(e) = fs::write(&p, &res.body) { eprintln!("wget: write: {e}"); return 3; }
        if !quiet { eprintln!("Saved '{}' ({} bytes)", p.display(), res.body.len()); }
    }
    0
}

// --- Git HTTPS (clone tarball + Smart-HTTP v2 pkt-line fetch & packfile push) -------------------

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

/// Encode Git objects `(obj_type: 1=commit, 2=tree, 3=blob, raw_bytes)` into a valid Git v2 packfile.
pub fn encode_git_packfile(objects: &[(u8, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    out.extend_from_slice(b"PACK");
    out.extend_from_slice(&2u32.to_be_bytes());
    out.extend_from_slice(&(objects.len() as u32).to_be_bytes());
    for (obj_type, raw) in objects {
        let mut size = raw.len();
        let mut first = ((*obj_type & 0x07) << 4) | ((size & 0x0f) as u8);
        size >>= 4;
        if size > 0 { first |= 0x80; }
        out.push(first);
        while size > 0 {
            let mut b = (size & 0x7f) as u8;
            size >>= 7;
            if size > 0 { b |= 0x80; }
            out.push(b);
        }
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).map_err(|e| e.to_string())?;
        out.extend_from_slice(&enc.finish().map_err(|e| e.to_string())?);
    }
    let mut h = Sha1::new();
    h.update(&out);
    out.extend_from_slice(&h.finalize());
    Ok(out)
}

pub fn git_https_clone_with<F, R>(args: &[String], cwd: &Path, mut http_fn: F, mut run_shell: R) -> Result<(), String>
where
    F: FnMut(&str, &str, Option<&[u8]>) -> Result<HttpResponse, String>,
    R: FnMut(&str, &Path) -> Result<i32, String>,
{
    let pos: Vec<&str> = args.iter().filter(|a| !a.starts_with('-')).map(String::as_str).collect();
    if pos.is_empty() { return Err("usage: git clone <https://...> [directory]".to_string()); }
    let url = pos[0];
    let (archive_url, default_dir) = parse_github_archive_url(url);
    let dest_raw = pos.get(1).copied().unwrap_or(&default_dir);
    let dest = if Path::new(dest_raw).is_absolute() { PathBuf::from(dest_raw) } else { cwd.join(dest_raw) };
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

pub fn git_https_fetch_with<F>(args: &[String], cwd: &Path, mut http_fn: F) -> Result<(), String>
where
    F: FnMut(&str, &str, Option<&[u8]>) -> Result<HttpResponse, String>,
{
    let url = args.iter().find(|a| a.starts_with("http://") || a.starts_with("https://"))
        .ok_or_else(|| "usage: git fetch <https://...>".to_string())?;
    let refs_url = format!("{}/info/refs?service=git-upload-pack", url.trim_end_matches('/'));
    let res = http_fn(&refs_url, "GET", None)?;
    if res.status < 200 || res.status >= 300 {
        return Err(format!("HTTP {} fetching {refs_url}", res.status));
    }
    let mut remote_refs = BTreeMap::new();
    for line in parse_pkt_lines(&res.body) {
        let s = String::from_utf8_lossy(&line);
        let s = s.trim_end_matches('\n');
        if s.starts_with('#') || s.is_empty() { continue; }
        let clean = s.split('\0').next().unwrap_or(s);
        if let Some((sha, name)) = clean.split_once(' ') {
            if sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                remote_refs.insert(name.to_string(), sha.to_string());
                println!("{sha}\t{name}");
            }
        }
    }
    // Persist fetched remote refs into .git/chronolog.json if inside a native Chronolog Git repo
    let meta_path = cwd.join(".git/chronolog.json");
    if let Ok(raw) = fs::read(&meta_path) {
        if let Ok(mut meta) = serde_json::from_slice::<Value>(&raw) {
            if let Some(branches) = meta.get_mut("branches").and_then(Value::as_object_mut) {
                for (name, sha) in &remote_refs {
                    if let Some(b) = name.strip_prefix("refs/heads/") {
                        branches.insert(format!("refs/remotes/upstream/{b}"), json!(sha));
                    } else if name.starts_with("refs/tags/") {
                        branches.insert(name.clone(), json!(sha));
                    }
                }
            }
            let _ = fs::write(&meta_path, serde_json::to_vec(&meta).unwrap_or_default());
        }
    }
    Ok(())
}

pub fn git_https_push_with<F>(args: &[String], cwd: &Path, mut http_fn: F) -> Result<(), String>
where
    F: FnMut(&str, &str, Option<&[u8]>) -> Result<HttpResponse, String>,
{
    let url = args.iter().find(|a| a.starts_with("http://") || a.starts_with("https://"))
        .ok_or_else(|| "usage: git push <https://...> [branch]".to_string())?;
    let branch = args.iter().filter(|a| !a.starts_with('-') && *a != url).next().map(String::as_str).unwrap_or("main");
    let ref_name = if branch.starts_with("refs/") { branch.to_string() } else { format!("refs/heads/{branch}") };
    let meta_path = cwd.join(".git/chronolog.json");
    let meta: Value = serde_json::from_slice(&fs::read(&meta_path).map_err(|_| "fatal: not a git repository".to_string())?)
        .map_err(|e| format!("bad repo json: {e}"))?;
    let tip_sha = meta.get("branches").and_then(|b| b.get(&ref_name)).and_then(Value::as_str)
        .ok_or_else(|| format!("error: src refspec {branch} does not match any"))?;
    let commit = meta.get("commits").and_then(|c| c.get(tip_sha))
        .ok_or_else(|| format!("fatal: missing commit {tip_sha}"))?;
    let raw_b64 = commit.get("raw").and_then(Value::as_str).unwrap_or("");
    let commit_bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw_b64)
        .map_err(|e| format!("bad commit raw: {e}"))?;
    let pack = encode_git_packfile(&[(1, commit_bytes)])?;
    let old_sha = "0000000000000000000000000000000000000000";
    let mut body = pkt_line(format!("{old_sha} {tip_sha} {ref_name}\0report-status\n").as_bytes());
    body.extend_from_slice(b"0000");
    body.extend_from_slice(&pack);
    let push_url = format!("{}/git-receive-pack", url.trim_end_matches('/'));
    let res = http_fn(&push_url, "POST", Some(&body))?;
    if res.status < 200 || res.status >= 300 {
        return Err(format!("HTTP {} pushing to {push_url}", res.status));
    }
    println!("To {url}\n   -> {ref_name} ({})", &tip_sha[..7.min(tip_sha.len())]);
    Ok(())
}

pub fn run_curl(args: &[String], cwd: &Path) -> i32 {
    run_curl_with(args, cwd, chronolog_http)
}

pub fn run_wget(args: &[String], cwd: &Path) -> i32 {
    run_wget_with(args, cwd, chronolog_http)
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
        "fetch" | "ls-remote" => git_https_fetch_with(rest, cwd, chronolog_http),
        "push" => git_https_push_with(rest, cwd, chronolog_http),
        _ => Err(format!("git-https: unsupported subcommand '{sub}'")),
    };
    match res {
        Ok(()) => 0,
        Err(e) => { eprintln!("git {sub}: {e}"); 128 }
    }
}
