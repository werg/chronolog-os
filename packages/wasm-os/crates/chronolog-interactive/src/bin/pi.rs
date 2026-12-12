//! Minimalist `pi`-style interactive coding agent compiled natively to `wasm32-wasip1`.
//!
//! Runs as a deterministic Asyncify POSIX continuation inside `chronolog/proc-tree`:
//! - Real POSIX `/mnt` filesystem tools: `read`, `write`, `edit`, `ls`, `grep`
//! - Branching JSONL session log under `/mnt/shared/.pi/session.jsonl`
//! - Standard OpenAI Chat Completions requests (`POST http://llm.local/v1/chat/completions`)
//!   emitted via `chronolog-virtual-http/v1` frames and fulfilled by the browser page's
//!   in-tab WebGPU (`LFM3-1.7B`), Ollama, or custom OpenAI endpoint!
use chronolog_interactive::{dimensions, next_event, present, wait};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

const DEFAULT_MODEL: &str = "lfm3-1.7b";
const VIRTUAL_LLM_URL: &str = "http://llm.local/v1/chat/completions";
const MAX_TOOL_TURNS: usize = 6;
const MAX_READ_BYTES: usize = 16 * 1024;
const SESSION_LOG_PATH: &str = "/mnt/shared/.pi/session.jsonl";

const SYSTEM_PROMPT: &str = "\
You are pi, a concise POSIX coding agent running natively inside Chronolog OS.\n\
Workspace files live under /mnt/shared (for example /mnt/shared/notes.txt, /mnt/shared/app/page.tsx, /mnt/shared/sales.csv).\n\
You have 5 tools: read(path, offset?, limit?), write(path, content), edit(path, old_text, new_text), ls(path?), grep(pattern, path?).\n\
Use tools to inspect real files before answering or editing. Keep replies short, concrete, and accurate.";

#[derive(Clone, Debug)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }
    fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Obj(map) => map.get(key),
            _ => None,
        }
    }
    fn as_usize(&self) -> Option<usize> {
        match self {
            JsonVal::Num(n) => n.parse::<f64>().ok().map(|v| v.max(0.0) as usize),
            JsonVal::Str(s) => s.parse::<usize>().ok(),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self { s: input.as_bytes(), i: 0 }
    }
    fn skip_ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\r' | b'\n') {
            self.i += 1;
        }
    }
    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.s.get(self.i).copied()
    }
    fn parse(&mut self) -> Option<JsonVal> {
        match self.peek()? {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(JsonVal::Str),
            b't' if self.s[self.i..].starts_with(b"true") => {
                self.i += 4;
                Some(JsonVal::Bool(true))
            }
            b'f' if self.s[self.i..].starts_with(b"false") => {
                self.i += 5;
                Some(JsonVal::Bool(false))
            }
            b'n' if self.s[self.i..].starts_with(b"null") => {
                self.i += 4;
                Some(JsonVal::Null)
            }
            b'-' | b'0'..=b'9' => self.parse_num(),
            _ => None,
        }
    }
    fn parse_num(&mut self) -> Option<JsonVal> {
        let start = self.i;
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        while self.i < self.s.len()
            && matches!(self.s[self.i], b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
        {
            self.i += 1;
        }
        let text = std::str::from_utf8(&self.s[start..self.i]).ok()?;
        Some(JsonVal::Num(text.to_owned()))
    }
    fn parse_str(&mut self) -> Option<String> {
        self.skip_ws();
        if self.s.get(self.i) != Some(&b'"') {
            return None;
        }
        self.i += 1;
        let mut out = String::new();
        while self.i < self.s.len() {
            let b = self.s[self.i];
            if b == b'"' {
                self.i += 1;
                return Some(out);
            }
            if b == b'\\' {
                self.i += 1;
                let esc = *self.s.get(self.i)?;
                self.i += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0c'),
                    b'u' => {
                        if self.i + 4 > self.s.len() {
                            return None;
                        }
                        let hex = std::str::from_utf8(&self.s[self.i..self.i + 4]).ok()?;
                        let code = u16::from_str_radix(hex, 16).ok()?;
                        self.i += 4;
                        if (0xD800..=0xDBFF).contains(&code)
                            && self.s.get(self.i..self.i + 2) == Some(b"\\u")
                            && self.i + 6 <= self.s.len()
                        {
                            let low_hex = std::str::from_utf8(&self.s[self.i + 2..self.i + 6]).ok()?;
                            let low = u16::from_str_radix(low_hex, 16).ok()?;
                            if (0xDC00..=0xDFFF).contains(&low) {
                                self.i += 6;
                                let cp = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                if let Some(ch) = char::from_u32(cp) {
                                    out.push(ch);
                                    continue;
                                }
                            }
                        }
                        if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        }
                    }
                    _ => out.push(esc as char),
                }
            } else {
                let tail = std::str::from_utf8(&self.s[self.i..]).ok()?;
                let ch = tail.chars().next()?;
                out.push(ch);
                self.i += ch.len_utf8();
            }
        }
        None
    }
    fn parse_arr(&mut self) -> Option<JsonVal> {
        self.i += 1;
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.i += 1;
            return Some(JsonVal::Arr(items));
        }
        loop {
            items.push(self.parse()?);
            match self.peek()? {
                b',' => self.i += 1,
                b']' => {
                    self.i += 1;
                    return Some(JsonVal::Arr(items));
                }
                _ => return None,
            }
        }
    }
    fn parse_obj(&mut self) -> Option<JsonVal> {
        self.i += 1;
        let mut map = BTreeMap::new();
        if self.peek() == Some(b'}') {
            self.i += 1;
            return Some(JsonVal::Obj(map));
        }
        loop {
            let key = self.parse_str()?;
            if self.peek() != Some(b':') {
                return None;
            }
            self.i += 1;
            let val = self.parse()?;
            map.insert(key, val);
            match self.peek()? {
                b',' => self.i += 1,
                b'}' => {
                    self.i += 1;
                    return Some(JsonVal::Obj(map));
                }
                _ => return None,
            }
        }
    }
}

fn parse_json(s: &str) -> Option<JsonVal> {
    JsonParser::new(s).parse()
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[derive(Clone)]
struct ToolCall {
    id: String,
    name: String,
    arguments_json: String,
}

#[derive(Clone)]
struct Message {
    role: String,
    content: String,
    tool_calls: Vec<ToolCall>,
    tool_call_id: Option<String>,
    name: Option<String>,
}

impl Message {
    fn to_json(&self) -> String {
        let mut out = String::from("{");
        let _ = write!(out, "\"role\":{}", json_escape(&self.role));
        if !self.tool_calls.is_empty() {
            if self.content.is_empty() {
                out.push_str(",\"content\":null");
            } else {
                let _ = write!(out, ",\"content\":{}", json_escape(&self.content));
            }
            out.push_str(",\"tool_calls\":[");
            for (idx, tc) in self.tool_calls.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let _ = write!(
                    out,
                    "{{\"id\":{},\"type\":\"function\",\"function\":{{\"name\":{},\"arguments\":{}}}}}",
                    json_escape(&tc.id),
                    json_escape(&tc.name),
                    json_escape(&tc.arguments_json)
                );
            }
            out.push(']');
        } else {
            let _ = write!(out, ",\"content\":{}", json_escape(&self.content));
        }
        if let Some(id) = &self.tool_call_id {
            let _ = write!(out, ",\"tool_call_id\":{}", json_escape(id));
        }
        if let Some(name) = &self.name {
            let _ = write!(out, ",\"name\":{}", json_escape(name));
        }
        out.push('}');
        out
    }
}

#[derive(Clone, Copy)]
enum Tone {
    User,
    Assistant,
    Tool,
    ToolOut,
    System,
    Error,
}

struct Entry {
    tone: Tone,
    text: String,
}

struct PiApp {
    model: String,
    cwd: String,
    messages: Vec<Message>,
    entries: Vec<Entry>,
    input: Vec<char>,
    cursor: usize,
    history: Vec<String>,
    hist_idx: usize,
    scroll: usize,
    pending_req_id: Option<String>,
    req_seq: usize,
    tool_turns: usize,
    status: String,
    session_seq: usize,
    last_node_id: Option<String>,
    frame_buf: String,
}

impl PiApp {
    fn new(model: String, cwd: String) -> Self {
        let mut app = Self {
            model,
            cwd,
            messages: vec![Message {
                role: "system".into(),
                content: SYSTEM_PROMPT.into(),
                tool_calls: Vec::new(),
                tool_call_id: None,
                name: None,
            }],
            entries: Vec::new(),
            input: Vec::new(),
            cursor: 0,
            history: Vec::new(),
            hist_idx: 0,
            scroll: 0,
            pending_req_id: None,
            req_seq: 0,
            tool_turns: 0,
            status: "Ready · type a prompt or /help".into(),
            session_seq: 0,
            last_node_id: None,
            frame_buf: String::with_capacity(8192),
        };
        app.push_entry(
            Tone::System,
            "pi · POSIX coding agent on Chronolog OS (tools: read, write, edit, ls, grep)",
        );
        app.push_entry(
            Tone::System,
            "LLM bridge: http://llm.local/v1/chat/completions · Try: \"list /mnt/shared and summarize notes.txt\"",
        );
        app
    }

    fn push_entry(&mut self, tone: Tone, text: impl Into<String>) {
        self.entries.push(Entry { tone, text: text.into() });
        if self.entries.len() > 200 {
            self.entries.drain(..self.entries.len() - 200);
        }
        self.scroll = 0;
    }

    fn append_session_node(&mut self, role: &str, text: &str) {
        self.session_seq += 1;
        let id = format!("n{}", self.session_seq);
        let parent = self
            .last_node_id
            .as_deref()
            .map(json_escape)
            .unwrap_or_else(|| "null".into());
        let line = format!(
            "{{\"id\":{},\"parentId\":{},\"role\":{},\"model\":{},\"content\":{}}}\n",
            json_escape(&id),
            parent,
            json_escape(role),
            json_escape(&self.model),
            json_escape(text)
        );
        self.last_node_id = Some(id);
        let path = Path::new(SESSION_LOG_PATH);
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let mut existing = fs::read_to_string(path).unwrap_or_default();
        if existing.len() > 64 * 1024 {
            existing = existing[existing.len() - 32 * 1024..].to_owned();
        }
        existing.push_str(&line);
        let _ = fs::write(path, existing);
    }

    fn resolve_path(&self, raw: &str) -> Option<PathBuf> {
        let trimmed = raw.trim();
        let path = if trimmed.is_empty() || trimmed == "." {
            PathBuf::from(&self.cwd)
        } else if trimmed.starts_with("/mnt/") || trimmed == "/mnt" {
            PathBuf::from(trimmed)
        } else if trimmed.starts_with('/') {
            PathBuf::from(format!("/mnt{trimmed}"))
        } else {
            Path::new(&self.cwd).join(trimmed)
        };
        let mut clean = PathBuf::new();
        for comp in path.components() {
            match comp {
                Component::ParentDir => return None,
                Component::CurDir => {}
                other => clean.push(other.as_os_str()),
            }
        }
        clean.starts_with("/mnt").then_some(clean)
    }

    fn exec_tool(&self, name: &str, args_json: &str) -> String {
        let args = parse_json(args_json).unwrap_or(JsonVal::Obj(BTreeMap::new()));
        match name {
            "ls" => {
                let target = args.get("path").and_then(JsonVal::as_str).unwrap_or(&self.cwd);
                let Some(path) = self.resolve_path(target) else {
                    return "error: path must stay inside /mnt".into();
                };
                match fs::read_dir(&path) {
                    Ok(rd) => {
                        let mut rows = Vec::new();
                        for entry in rd.flatten() {
                            let name = entry.file_name().to_string_lossy().into_owned();
                            let meta = entry.metadata().ok();
                            if meta.as_ref().is_some_and(|m| m.is_dir()) {
                                rows.push(format!("{name}/"));
                            } else {
                                let sz = meta.map(|m| m.len()).unwrap_or(0);
                                rows.push(format!("{name} ({sz} B)"));
                            }
                        }
                        rows.sort();
                        if rows.is_empty() {
                            format!("{}: (empty directory)", path.display())
                        } else {
                            format!("{}:\n{}", path.display(), rows.join("\n"))
                        }
                    }
                    Err(err) => format!("error reading {}: {err}", path.display()),
                }
            }
            "read" => {
                let raw = args.get("path").and_then(JsonVal::as_str).unwrap_or("");
                let Some(path) = self.resolve_path(raw) else {
                    return "error: missing or invalid path under /mnt".into();
                };
                let offset = args.get("offset").and_then(JsonVal::as_usize).unwrap_or(1).max(1);
                let limit = args.get("limit").and_then(JsonVal::as_usize).unwrap_or(120).clamp(1, 300);
                match fs::read(&path) {
                    Ok(bytes) => {
                        let clipped = &bytes[..bytes.len().min(MAX_READ_BYTES)];
                        let text = String::from_utf8_lossy(clipped);
                        let lines: Vec<&str> = text.lines().collect();
                        let start = (offset - 1).min(lines.len());
                        let end = (start + limit).min(lines.len());
                        let mut out = format!("{} ({} lines):\n", path.display(), lines.len());
                        for (idx, line) in lines[start..end].iter().enumerate() {
                            let _ = writeln!(out, "{:>4} | {line}", start + idx + 1);
                        }
                        if bytes.len() > MAX_READ_BYTES {
                            out.push_str("... [truncated]\n");
                        }
                        out
                    }
                    Err(err) => format!("error reading {}: {err}", path.display()),
                }
            }
            "write" => {
                let raw = args.get("path").and_then(JsonVal::as_str).unwrap_or("");
                let content = args.get("content").and_then(JsonVal::as_str).unwrap_or("");
                let Some(path) = self.resolve_path(raw) else {
                    return "error: missing or invalid path under /mnt".into();
                };
                if let Some(dir) = path.parent() {
                    let _ = fs::create_dir_all(dir);
                }
                match fs::write(&path, content.as_bytes()) {
                    Ok(()) => format!("wrote {} bytes to {}", content.len(), path.display()),
                    Err(err) => format!("error writing {}: {err}", path.display()),
                }
            }
            "edit" => {
                let raw = args.get("path").and_then(JsonVal::as_str).unwrap_or("");
                let old_text = args.get("old_text").and_then(JsonVal::as_str).unwrap_or("");
                let new_text = args.get("new_text").and_then(JsonVal::as_str).unwrap_or("");
                let Some(path) = self.resolve_path(raw) else {
                    return "error: missing or invalid path under /mnt".into();
                };
                if old_text.is_empty() {
                    return "error: old_text must be non-empty".into();
                }
                let Ok(current) = fs::read_to_string(&path) else {
                    return format!("error: could not read {}", path.display());
                };
                if !current.contains(old_text) {
                    return format!("error: old_text not found in {}", path.display());
                }
                let updated = current.replacen(old_text, new_text, 1);
                match fs::write(&path, updated.as_bytes()) {
                    Ok(()) => format!(
                        "edited {} ({} -> {} bytes)",
                        path.display(),
                        current.len(),
                        updated.len()
                    ),
                    Err(err) => format!("error saving {}: {err}", path.display()),
                }
            }
            "grep" => {
                let pattern = args.get("pattern").and_then(JsonVal::as_str).unwrap_or("");
                if pattern.is_empty() {
                    return "error: pattern required".into();
                }
                let target = args.get("path").and_then(JsonVal::as_str).unwrap_or(&self.cwd);
                let Some(root) = self.resolve_path(target) else {
                    return "error: invalid search path".into();
                };
                let mut hits = Vec::new();
                grep_walk(&root, &pattern.to_lowercase(), &mut hits, 0);
                if hits.is_empty() {
                    format!("no matches for \"{pattern}\" under {}", root.display())
                } else {
                    hits.join("\n")
                }
            }
            other => format!("error: unknown tool \"{other}\""),
        }
    }

    fn tools_schema_json() -> &'static str {
        r#"[{"type":"function","function":{"name":"read","description":"Read a text file under /mnt with line numbers.","parameters":{"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"integer"},"limit":{"type":"integer"}},"required":["path"]}}},{"type":"function","function":{"name":"write","description":"Write or create a file under /mnt.","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}}},{"type":"function","function":{"name":"edit","description":"Replace the first occurrence of old_text with new_text in a file under /mnt.","parameters":{"type":"object","properties":{"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"}},"required":["path","old_text","new_text"]}}},{"type":"function","function":{"name":"ls","description":"List files and folders inside a directory under /mnt.","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}},{"type":"function","function":{"name":"grep","description":"Case-insensitive recursive text search under /mnt.","parameters":{"type":"object","properties":{"pattern":{"type":"string"},"path":{"type":"string"}},"required":["pattern"]}}}]"#
    }

    fn emit_llm_request(&mut self) {
        self.req_seq += 1;
        let id = format!("pi-req-{}", self.req_seq);
        let mut msgs_json = String::from("[");
        // Keep system + last 16 messages so small 1.7B context stays fast and sharp.
        let keep_tail = self.messages.len().saturating_sub(1);
        let start = if keep_tail > 16 { self.messages.len() - 16 } else { 1 };
        msgs_json.push_str(&self.messages[0].to_json());
        for m in &self.messages[start..] {
            msgs_json.push(',');
            msgs_json.push_str(&m.to_json());
        }
        msgs_json.push(']');

        let frame = format!(
            "{{\"format\":\"chronolog-virtual-http/v1\",\"request\":{{\"id\":{},\"method\":\"POST\",\"url\":{},\"headers\":{{\"content-type\":\"application/json\"}},\"body\":{{\"model\":{},\"messages\":{},\"tools\":{},\"temperature\":0.2,\"max_tokens\":512}}}}}}",
            json_escape(&id),
            json_escape(VIRTUAL_LLM_URL),
            json_escape(&self.model),
            msgs_json,
            Self::tools_schema_json()
        );
        self.pending_req_id = Some(id);
        self.status = format!("Thinking via {} ({})…  Ctrl+C cancel", self.model, VIRTUAL_LLM_URL);
        present(&frame);
    }

    fn clear_llm_request(&mut self) {
        self.pending_req_id = None;
        present("{\"format\":\"chronolog-virtual-http/v1\",\"request\":null}");
    }

    fn handle_http_response(&mut self, ev_id: &str, status: usize, body_raw: &str, err_msg: &str) {
        if self.pending_req_id.as_deref() != Some(ev_id) {
            return;
        }
        self.clear_llm_request();
        if status < 200 || status >= 300 || !err_msg.is_empty() {
            let msg = if !err_msg.is_empty() {
                err_msg.to_owned()
            } else {
                format!("HTTP {status}: {}", &body_raw[..body_raw.len().min(200)])
            };
            self.push_entry(Tone::Error, format!("LLM error: {msg}"));
            self.status = "LLM error · check model bar above".into();
            return;
        }

        let Some(root) = parse_json(body_raw) else {
            self.push_entry(Tone::Error, "LLM returned invalid JSON");
            self.status = "Invalid LLM JSON".into();
            return;
        };
        let msg_val = root
            .get("choices")
            .and_then(JsonVal::as_arr)
            .and_then(|arr| arr.first())
            .and_then(|c| c.get("message"));
        let content = msg_val
            .and_then(|m| m.get("content"))
            .and_then(JsonVal::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let mut calls = extract_tool_calls(msg_val, &content);
        if calls.len() > 4 {
            calls.truncate(4);
        }

        if !calls.is_empty() && self.tool_turns < MAX_TOOL_TURNS {
            self.tool_turns += 1;
            if !content.is_empty() && !content.starts_with("<|tool_call_start|>") {
                self.push_entry(Tone::Assistant, content.clone());
            }
            self.messages.push(Message {
                role: "assistant".into(),
                content,
                tool_calls: calls.clone(),
                tool_call_id: None,
                name: None,
            });
            for tc in calls {
                self.push_entry(
                    Tone::Tool,
                    format!("▸ {} {}", tc.name, compact_one_line(&tc.arguments_json, 90)),
                );
                let result = self.exec_tool(&tc.name, &tc.arguments_json);
                self.push_entry(Tone::ToolOut, truncate_lines(&result, 8));
                self.append_session_node("tool", &format!("{}: {}", tc.name, compact_one_line(&result, 160)));
                self.messages.push(Message {
                    role: "tool".into(),
                    content: result,
                    tool_calls: Vec::new(),
                    tool_call_id: Some(tc.id),
                    name: Some(tc.name),
                });
            }
            self.emit_llm_request();
            return;
        }

        let final_text = if content.is_empty() {
            "(empty response)".to_owned()
        } else {
            content
        };
        self.push_entry(Tone::Assistant, final_text.clone());
        self.append_session_node("assistant", &final_text);
        self.messages.push(Message {
            role: "assistant".into(),
            content: final_text,
            tool_calls: Vec::new(),
            tool_call_id: None,
            name: None,
        });
        self.tool_turns = 0;
        self.status = format!("Ready · {} · {} messages", self.model, self.messages.len() - 1);
    }

    fn submit_line(&mut self, line: String) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if self.history.last().map(String::as_str) != Some(trimmed) {
            self.history.push(trimmed.to_owned());
            if self.history.len() > 64 {
                self.history.remove(0);
            }
        }
        self.hist_idx = self.history.len();

        if trimmed.starts_with('/') {
            self.handle_slash(trimmed);
            return;
        }
        if self.pending_req_id.is_some() {
            self.push_entry(Tone::System, "Busy waiting for LLM response (Ctrl+C to cancel).");
            return;
        }
        self.push_entry(Tone::User, trimmed.to_owned());
        self.append_session_node("user", trimmed);
        self.messages.push(Message {
            role: "user".into(),
            content: trimmed.to_owned(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            name: None,
        });
        self.tool_turns = 0;
        self.emit_llm_request();
    }

    fn handle_slash(&mut self, cmd: &str) {
        let mut parts = cmd.splitn(2, ' ');
        let name = parts.next().unwrap_or("");
        let rest = parts.next().unwrap_or("").trim();
        match name {
            "/help" => {
                self.push_entry(
                    Tone::System,
                    "Commands: /help  /model <id>  /ls [dir]  /read <path>  /tree  /compact  /clear  /quit",
                );
            }
            "/model" => {
                if rest.is_empty() {
                    self.push_entry(Tone::System, format!("Current model: {}", self.model));
                } else {
                    self.model = rest.to_owned();
                    self.push_entry(Tone::System, format!("Switched model to {}", self.model));
                    self.status = format!("Model set to {}", self.model);
                }
            }
            "/ls" => {
                let arg = if rest.is_empty() {
                    "{}".to_owned()
                } else {
                    format!("{{\"path\":{}}}", json_escape(rest))
                };
                let out = self.exec_tool("ls", &arg);
                self.push_entry(Tone::ToolOut, out);
            }
            "/read" => {
                let arg = format!("{{\"path\":{}}}", json_escape(rest));
                let out = self.exec_tool("read", &arg);
                self.push_entry(Tone::ToolOut, truncate_lines(&out, 14));
            }
            "/tree" => {
                let raw = fs::read_to_string(SESSION_LOG_PATH).unwrap_or_default();
                let count = raw.lines().count();
                self.push_entry(
                    Tone::System,
                    format!(
                        "Session log {} ({count} nodes, head={})",
                        SESSION_LOG_PATH,
                        self.last_node_id.as_deref().unwrap_or("none")
                    ),
                );
            }
            "/compact" => {
                if self.messages.len() > 5 {
                    let tail = self.messages.split_off(self.messages.len() - 4);
                    self.messages.truncate(1);
                    self.messages.extend(tail);
                    self.push_entry(Tone::System, "Compacted context to latest 4 messages.");
                } else {
                    self.push_entry(Tone::System, "Context is already compact.");
                }
            }
            "/clear" => {
                self.clear_llm_request();
                self.messages.truncate(1);
                self.entries.clear();
                self.push_entry(Tone::System, "Cleared conversation.");
                self.status = "Cleared".into();
            }
            _ => self.push_entry(Tone::Error, format!("Unknown command: {name} (try /help)")),
        }
    }

    fn key(&mut self, k: &str) -> bool {
        match k {
            "\x11" => return false, // Ctrl+Q
            "\x03" => {
                if self.pending_req_id.is_some() {
                    self.clear_llm_request();
                    self.push_entry(Tone::System, "^C cancelled pending LLM request");
                    self.status = "Cancelled".into();
                } else {
                    self.input.clear();
                    self.cursor = 0;
                    self.status = "^C".into();
                }
            }
            "\r" | "\n" => {
                let line: String = self.input.drain(..).collect();
                self.cursor = 0;
                if line.trim() == "/quit" || line.trim() == "/exit" {
                    return false;
                }
                self.submit_line(line);
            }
            "\x7f" | "\x08" => {
                if self.cursor > 0 {
                    self.cursor -= 1;
                    self.input.remove(self.cursor);
                }
            }
            "\x1b[3~" => {
                if self.cursor < self.input.len() {
                    self.input.remove(self.cursor);
                }
            }
            "\x1b[D" => self.cursor = self.cursor.saturating_sub(1),
            "\x1b[C" => self.cursor = (self.cursor + 1).min(self.input.len()),
            "\x1b[H" | "\x01" => self.cursor = 0,
            "\x1b[F" | "\x05" => self.cursor = self.input.len(),
            "\x15" => {
                self.input.drain(..self.cursor);
                self.cursor = 0;
            }
            "\x1b[A" => {
                if !self.history.is_empty() && self.hist_idx > 0 {
                    self.hist_idx -= 1;
                    self.input = self.history[self.hist_idx].chars().collect();
                    self.cursor = self.input.len();
                }
            }
            "\x1b[B" => {
                if self.hist_idx + 1 < self.history.len() {
                    self.hist_idx += 1;
                    self.input = self.history[self.hist_idx].chars().collect();
                    self.cursor = self.input.len();
                } else {
                    self.hist_idx = self.history.len();
                    self.input.clear();
                    self.cursor = 0;
                }
            }
            "\x1b[5~" => self.scroll = self.scroll.saturating_add(5),
            "\x1b[6~" => self.scroll = self.scroll.saturating_sub(5),
            _ if !k.starts_with('\x1b') => {
                for ch in k.chars() {
                    if !ch.is_control() {
                        self.input.insert(self.cursor, ch);
                        self.cursor += 1;
                    }
                }
            }
            _ => {}
        }
        true
    }

    fn draw(&mut self) {
        let (cols, rows) = dimensions();
        self.render(cols, rows);
        let _ = io::stdout().write_all(self.frame_buf.as_bytes());
        let _ = io::stdout().flush();
    }

    fn render(&mut self, cols: usize, rows: usize) {
        // Some panes wrap immediately at the right edge, before the next CRLF.
        let width = cols.saturating_sub(1);
        let body_rows = rows.saturating_sub(3).max(1);

        let mut rendered: Vec<(&'static str, String)> = Vec::new();
        for entry in &self.entries {
            let (color, prefix) = match entry.tone {
                Tone::User => ("\x1b[1;36m", "you> "),
                Tone::Assistant => ("\x1b[38;2;238;243;239m", "pi>  "),
                Tone::Tool => ("\x1b[1;33m", "  "),
                Tone::ToolOut => ("\x1b[90m", "    "),
                Tone::System => ("\x1b[32m", "• "),
                Tone::Error => ("\x1b[31m", "! "),
            };
            let pfx_len = prefix.chars().count();
            let wrap_w = width.saturating_sub(pfx_len).max(1);
            for (li, raw_line) in entry.text.split('\n').enumerate() {
                let chars: Vec<char> = raw_line.chars().collect();
                if chars.is_empty() {
                    rendered.push((color, if li == 0 { prefix.to_owned() } else { " ".repeat(pfx_len) }));
                    continue;
                }
                let mut pos = 0;
                let mut first = li == 0;
                while pos < chars.len() {
                    let mut end = (pos + wrap_w).min(chars.len());
                    if matches!(entry.tone, Tone::System) && end < chars.len() {
                        if let Some(space) = chars[pos..=end].iter().rposition(|&ch| ch == ' ') {
                            if space > 0 {
                                end = pos + space;
                            }
                        }
                    }
                    let chunk: String = chars[pos..end].iter().collect();
                    let lead = if first {
                        prefix.to_owned()
                    } else {
                        " ".repeat(pfx_len)
                    };
                    rendered.push((color, format!("{lead}{chunk}")));
                    pos = end;
                    if matches!(entry.tone, Tone::System) && chars.get(pos) == Some(&' ') {
                        pos += 1;
                    }
                    first = false;
                }
            }
        }

        let max_scroll = rendered.len().saturating_sub(body_rows);
        if self.scroll > max_scroll {
            self.scroll = max_scroll;
        }
        let end_idx = rendered.len().saturating_sub(self.scroll);
        let start_idx = end_idx.saturating_sub(body_rows);

        self.frame_buf.clear();
        self.frame_buf.push_str("\x1b[?25l\x1b[2J\x1b[H");

        // Header row (Row 1)
        let header = format!(" pi  model:{}  cwd:{}", self.model, self.cwd);
        let size = format!("  {cols}x{rows} ");
        self.frame_buf.push_str("\x1b[7;32m");
        push_bar(&mut self.frame_buf, &header, &size, width);

        // Transcript rows
        let slice = &rendered[start_idx..end_idx];
        for r in 0..body_rows {
            if let Some((color, line)) = slice.get(r) {
                self.frame_buf.push_str(color);
                for ch in line.chars().take(width) {
                    self.frame_buf.push(if ch.is_control() { ' ' } else { ch });
                }
                self.frame_buf.push_str("\x1b[0m");
            }
            self.frame_buf.push_str("\r\n");
        }

        // Status row
        self.frame_buf.push_str("\x1b[7m");
        push_bar(&mut self.frame_buf, &format!(" {}", self.status), "", width);

        // Prompt input row (last row)
        let prompt = if self.pending_req_id.is_some() { "… " } else { "pi> " };
        let plen = prompt.chars().count();
        let avail = width.saturating_sub(plen);
        let vis_start = self.cursor.saturating_sub(avail);
        let vis_end = (vis_start + avail).min(self.input.len());
        self.frame_buf.push_str("\x1b[1;32m");
        self.frame_buf.extend(prompt.chars().take(width));
        self.frame_buf.push_str("\x1b[0m");
        for &ch in &self.input[vis_start..vis_end] {
            self.frame_buf.push(ch);
        }

        let cur_col = (plen + (self.cursor - vis_start) + 1).min(cols);
        let _ = write!(self.frame_buf, "\x1b[{};{}H\x1b[?25h", rows, cur_col);
    }
}

fn push_bar(frame: &mut String, text: &str, suffix: &str, width: usize) {
    let room = width.saturating_sub(suffix.len()); // ASCII size label
    let mut chars = text.chars().peekable();
    for i in 0..room {
        let ch = chars.next().unwrap_or(' ');
        frame.push(if i + 1 == room && chars.peek().is_some() {
            '…'
        } else if ch.is_control() {
            ' '
        } else {
            ch
        });
    }
    frame.extend(suffix.chars().take(width));
    frame.push_str("\x1b[0m\r\n");
}

fn grep_walk(path: &Path, needle: &str, hits: &mut Vec<String>, depth: usize) {
    if depth > 4 || hits.len() >= 30 {
        return;
    }
    if path.is_file() {
        if let Ok(text) = fs::read_to_string(path) {
            for (idx, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(needle) {
                    hits.push(format!("{}:{}: {}", path.display(), idx + 1, line.trim()));
                    if hits.len() >= 30 {
                        return;
                    }
                }
            }
        }
        return;
    }
    if let Ok(rd) = fs::read_dir(path) {
        let mut children: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        children.sort();
        for child in children {
            grep_walk(&child, needle, hits, depth + 1);
        }
    }
}

fn extract_tool_calls(msg_val: Option<&JsonVal>, content: &str) -> Vec<ToolCall> {
    let mut out = Vec::new();
    if let Some(arr) = msg_val.and_then(|m| m.get("tool_calls")).and_then(JsonVal::as_arr) {
        for (i, item) in arr.iter().enumerate() {
            let id = item
                .get("id")
                .and_then(JsonVal::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{i}"));
            let func = item.get("function").unwrap_or(item);
            let Some(name) = func.get("name").and_then(JsonVal::as_str) else {
                continue;
            };
            let args_json = match func.get("arguments") {
                Some(JsonVal::Str(s)) => s.clone(),
                Some(v) => serialize_val(v),
                None => "{}".into(),
            };
            out.push(ToolCall {
                id,
                name: name.to_owned(),
                arguments_json: args_json,
            });
        }
    }
    if !out.is_empty() {
        return out;
    }
    // Fallback for small models emitting `<tool_call>{"name":...,"arguments":...}</tool_call>`
    if let Some(start) = content.find("<tool_call>") {
        let rest = &content[start + 11..];
        let body = rest.split("</tool_call>").next().unwrap_or(rest).trim();
        if let Some(val) = parse_json(body) {
            if let Some(name) = val.get("name").and_then(JsonVal::as_str) {
                let args = val
                    .get("arguments")
                    .map(serialize_val)
                    .unwrap_or_else(|| "{}".into());
                out.push(ToolCall {
                    id: "call_0".into(),
                    name: name.to_owned(),
                    arguments_json: args,
                });
            }
        }
    }
    out
}

fn serialize_val(v: &JsonVal) -> String {
    match v {
        JsonVal::Null => "null".into(),
        JsonVal::Bool(b) => if *b { "true" } else { "false" }.into(),
        JsonVal::Num(n) => n.clone(),
        JsonVal::Str(s) => json_escape(s),
        JsonVal::Arr(a) => format!("[{}]", a.iter().map(serialize_val).collect::<Vec<_>>().join(",")),
        JsonVal::Obj(m) => {
            let parts: Vec<String> = m
                .iter()
                .map(|(k, val)| format!("{}:{}", json_escape(k), serialize_val(val)))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn compact_one_line(s: &str, max_chars: usize) -> String {
    let flat: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    if flat.chars().count() <= max_chars {
        flat
    } else {
        let mut cut: String = flat.chars().take(max_chars).collect();
        cut.push('…');
        cut
    }
}

fn truncate_lines(s: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = s.lines().collect();
    if lines.len() <= max_lines {
        s.to_owned()
    } else {
        format!(
            "{}\n… (+{} more lines)",
            lines[..max_lines].join("\n"),
            lines.len() - max_lines
        )
    }
}

fn next_key(bytes: &[u8]) -> Option<usize> {
    let &b = bytes.first()?;
    if b == 0x1b {
        if bytes.len() == 1 {
            return Some(1);
        }
        if bytes[1] == b'[' {
            for (i, &c) in bytes.iter().enumerate().skip(2) {
                if (0x40..=0x7e).contains(&c) {
                    return Some(i + 1);
                }
                if i > 10 {
                    return Some(2);
                }
            }
            return None;
        }
        return Some(2);
    }
    let width = match b {
        0..=127 => 1,
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        _ => 1,
    };
    (bytes.len() >= width).then_some(width)
}

fn main() {
    let mut model = DEFAULT_MODEL.to_owned();
    let mut cwd = "/mnt/shared".to_owned();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--model" {
            if let Some(m) = args.next() {
                model = m;
            }
        } else if arg.starts_with("/mnt") {
            cwd = arg;
        }
    }

    let mut app = PiApp::new(model, cwd);
    let mut pending = Vec::new();
    let mut chunk = [0u8; 1024];
    let mut previous_cr = false;
    print!("\x1b[?1049h");
    app.draw();

    'run: loop {
        wait();
        let mut redraw = false;
        while let Some(ev) = next_event() {
            match ev.signal() {
                "SIGTERM" | "SIGKILL" => break 'run,
                "SIGWINCH" => redraw = true,
                "SIGINT" => {
                    app.key("\x03");
                    redraw = true;
                }
                _ => {
                    if ev.action() == "http_response" {
                        let id = ev.get("id").to_owned();
                        let status = ev.number("status").unwrap_or(200.0) as usize;
                        let body = ev.get("body").to_owned();
                        let err = ev.get("error").to_owned();
                        app.handle_http_response(&id, status, &body, &err);
                        redraw = true;
                    } else if ev.action() == "set_model" {
                        let m = ev.get("model");
                        if !m.is_empty() {
                            app.model = m.to_owned();
                            app.status = format!("Model set to {}", app.model);
                            redraw = true;
                        }
                    }
                }
            }
        }
        if redraw {
            app.draw();
        }
        let n = match io::stdin().read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(_) => break,
        };
        pending.extend_from_slice(&chunk[..n]);
        let mut used = 0;
        while let Some(len) = next_key(&pending[used..]) {
            if let Ok(key) = std::str::from_utf8(&pending[used..used + len]) {
                if !(previous_cr && key == "\n") && !app.key(key) {
                    break 'run;
                }
                previous_cr = key == "\r";
            }
            used += len;
        }
        pending.drain(..used);
        if pending.len() > 32 {
            pending.clear();
        }
        app.draw();
    }
    app.clear_llm_request();
    print!("\x1b[?25h\x1b[?1049l");
    let _ = io::stdout().flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn visible(line: &str) -> String {
        let mut chars = line.chars();
        let mut text = String::new();
        while let Some(c) = chars.next() {
            if c == '\x1b' {
                assert_eq!(chars.next(), Some('['));
                chars.find(|c| ('@'..='~').contains(c)).unwrap();
            } else {
                text.push(c);
            }
        }
        text
    }

    #[test]
    fn welcome_fits_split_panes_without_triggering_autowrap() {
        let mut app = PiApp::new(DEFAULT_MODEL.into(), "/mnt/shared".into());
        for cols in [40, 60, 72, 80, 120] {
            app.render(cols, 24);
            let lines: Vec<_> = app.frame_buf.split("\r\n").map(visible).collect();
            assert_eq!(lines.len(), 24);
            for line in &lines {
                assert!(line.chars().count() < cols, "{cols} cols: {line:?}");
            }
            assert!(lines[0].contains(&format!("{cols}x24")));
            assert!(lines[1].starts_with("• pi · POSIX coding agent"));
            assert!(lines.iter().any(|line| line.contains("notes.txt")));
            assert!(lines[22].contains("Ready · type a prompt or /help"));
        }
    }

    #[test]
    fn long_status_and_header_are_clipped_on_resize() {
        let mut app = PiApp::new("model".repeat(40), "/mnt/shared".into());
        app.status = "Thinking… ".repeat(20);
        for cols in [120, 80, 72, 60, 40] {
            app.render(cols, 12);
            let lines: Vec<_> = app.frame_buf.split("\r\n").map(visible).collect();
            for row in [0, 10] {
                assert_eq!(lines[row].chars().count(), cols - 1);
                assert!(lines[row].contains('…'));
            }
            assert!(lines[0].ends_with(&format!("{cols}x12 ")));
        }
    }
}
