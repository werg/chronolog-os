//! Full-featured TOML 1.0 subset parser for `Cargo.toml` manifests (tables, dotted keys,
//! `[[array]]` tables, multi-line arrays, inline tables, quoted strings, booleans, integers)
//! plus SemVer version matching for `crates.io` dependency resolution.

use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Str(String),
    Bool(bool),
    Int(i64),
    Array(Vec<Value>),
    Table(BTreeMap<String, Value>),
}

impl Value {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Value::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }
    pub fn as_table(&self) -> Option<&BTreeMap<String, Value>> {
        match self {
            Value::Table(t) => Some(t),
            _ => None,
        }
    }
    pub fn as_table_mut(&mut self) -> Option<&mut BTreeMap<String, Value>> {
        match self {
            Value::Table(t) => Some(t),
            _ => None,
        }
    }
    #[allow(dead_code)]
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.as_table().and_then(|t| t.get(key))
    }
}

struct Parser<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(input: &'a str) -> Self {
        Self { src: input.as_bytes(), pos: 0 }
    }

    fn peek(&self) -> Option<u8> {
        self.src.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn skip_ws_inline(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t')) {
            self.pos += 1;
        }
    }

    fn skip_ws_and_comments(&mut self) {
        loop {
            while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
                self.pos += 1;
            }
            if self.peek() == Some(b'#') {
                while let Some(b) = self.peek() {
                    self.pos += 1;
                    if b == b'\n' {
                        break;
                    }
                }
            } else {
                break;
            }
        }
    }

    fn skip_to_eol(&mut self) {
        while let Some(b) = self.peek() {
            self.pos += 1;
            if b == b'\n' {
                break;
            }
        }
    }

    fn parse_basic_string(&mut self) -> Result<String, String> {
        // Expects opening `"` already consumed or multi-line `"""`
        if self.src[self.pos..].starts_with(b"\"\"") {
            self.pos += 2;
            if self.peek() == Some(b'\r') {
                self.pos += 1;
            }
            if self.peek() == Some(b'\n') {
                self.pos += 1;
            }
            let mut out = String::new();
            while self.pos < self.src.len() {
                if self.src[self.pos..].starts_with(b"\"\"\"") {
                    self.pos += 3;
                    return Ok(out);
                }
                let b = self.bump().unwrap();
                if b == b'\\' {
                    out.push_str(&self.parse_escape()?);
                } else {
                    out.push(b as char);
                }
            }
            return Err("unterminated multiline TOML string".into());
        }
        let mut out = String::new();
        while let Some(b) = self.bump() {
            match b {
                b'"' => return Ok(out),
                b'\\' => out.push_str(&self.parse_escape()?),
                b'\n' => return Err("newline inside single-line TOML string".into()),
                _ => out.push(b as char),
            }
        }
        Err("unterminated TOML string".into())
    }

    fn parse_escape(&mut self) -> Result<String, String> {
        let Some(c) = self.bump() else {
            return Err("unexpected EOF in escape".into());
        };
        Ok(match c {
            b'n' => "\n".into(),
            b'r' => "\r".into(),
            b't' => "\t".into(),
            b'\\' => "\\".into(),
            b'"' => "\"".into(),
            b'b' => "\u{0008}".into(),
            b'f' => "\u{000c}".into(),
            b'\n' | b'\r' => {
                while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
                    self.pos += 1;
                }
                String::new()
            }
            other => (other as char).to_string(),
        })
    }

    fn parse_literal_string(&mut self) -> Result<String, String> {
        if self.src[self.pos..].starts_with(b"''") {
            self.pos += 2;
            if self.peek() == Some(b'\r') {
                self.pos += 1;
            }
            if self.peek() == Some(b'\n') {
                self.pos += 1;
            }
            let start = self.pos;
            while self.pos < self.src.len() {
                if self.src[self.pos..].starts_with(b"'''") {
                    let s = String::from_utf8_lossy(&self.src[start..self.pos]).into_owned();
                    self.pos += 3;
                    return Ok(s);
                }
                self.pos += 1;
            }
            return Err("unterminated multiline literal TOML string".into());
        }
        let start = self.pos;
        while let Some(b) = self.bump() {
            if b == b'\'' {
                return Ok(String::from_utf8_lossy(&self.src[start..self.pos - 1]).into_owned());
            }
        }
        Err("unterminated literal TOML string".into())
    }

    fn parse_key_segment(&mut self) -> Result<String, String> {
        self.skip_ws_inline();
        match self.peek() {
            Some(b'"') => {
                self.pos += 1;
                self.parse_basic_string()
            }
            Some(b'\'') => {
                self.pos += 1;
                self.parse_literal_string()
            }
            Some(_) => {
                let start = self.pos;
                while let Some(b) = self.peek() {
                    if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                if self.pos == start {
                    return Err(format!("expected TOML key at byte {}", self.pos));
                }
                Ok(String::from_utf8_lossy(&self.src[start..self.pos]).into_owned())
            }
            None => Err("unexpected EOF while parsing TOML key".into()),
        }
    }

    fn parse_key_path(&mut self) -> Result<Vec<String>, String> {
        let mut path = vec![self.parse_key_segment()?];
        loop {
            self.skip_ws_inline();
            if self.peek() == Some(b'.') {
                self.pos += 1;
                path.push(self.parse_key_segment()?);
            } else {
                break;
            }
        }
        Ok(path)
    }

    fn parse_value(&mut self) -> Result<Value, String> {
        self.skip_ws_inline();
        match self.peek() {
            Some(b'"') => {
                self.pos += 1;
                Ok(Value::Str(self.parse_basic_string()?))
            }
            Some(b'\'') => {
                self.pos += 1;
                Ok(Value::Str(self.parse_literal_string()?))
            }
            Some(b'[') => {
                self.pos += 1;
                let mut items = Vec::new();
                loop {
                    self.skip_ws_and_comments();
                    if self.peek() == Some(b']') {
                        self.pos += 1;
                        break;
                    }
                    items.push(self.parse_value()?);
                    self.skip_ws_and_comments();
                    if self.peek() == Some(b',') {
                        self.pos += 1;
                    } else if self.peek() == Some(b']') {
                        self.pos += 1;
                        break;
                    } else {
                        return Err(format!("expected `,` or `]` in TOML array at byte {}", self.pos));
                    }
                }
                Ok(Value::Array(items))
            }
            Some(b'{') => {
                self.pos += 1;
                let mut map = BTreeMap::new();
                loop {
                    self.skip_ws_and_comments();
                    if self.peek() == Some(b'}') {
                        self.pos += 1;
                        break;
                    }
                    let path = self.parse_key_path()?;
                    self.skip_ws_inline();
                    if self.bump() != Some(b'=') {
                        return Err(format!("expected `=` in inline table at byte {}", self.pos));
                    }
                    let val = self.parse_value()?;
                    insert_path(&mut map, &path, val);
                    self.skip_ws_and_comments();
                    if self.peek() == Some(b',') {
                        self.pos += 1;
                    } else if self.peek() == Some(b'}') {
                        self.pos += 1;
                        break;
                    } else {
                        return Err(format!("expected `,` or `}}` in inline table at byte {}", self.pos));
                    }
                }
                Ok(Value::Table(map))
            }
            Some(_) => {
                let start = self.pos;
                while let Some(b) = self.peek() {
                    if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'#' | b',' | b']' | b'}') {
                        break;
                    }
                    self.pos += 1;
                }
                let raw = String::from_utf8_lossy(&self.src[start..self.pos]);
                if raw == "true" {
                    Ok(Value::Bool(true))
                } else if raw == "false" {
                    Ok(Value::Bool(false))
                } else if let Ok(n) = raw.replace('_', "").parse::<i64>() {
                    Ok(Value::Int(n))
                } else {
                    Ok(Value::Str(raw.into_owned()))
                }
            }
            None => Err("unexpected EOF while parsing TOML value".into()),
        }
    }
}

fn insert_path(root: &mut BTreeMap<String, Value>, path: &[String], val: Value) {
    if path.is_empty() {
        return;
    }
    if path.len() == 1 {
        root.insert(path[0].clone(), val);
        return;
    }
    let entry = root
        .entry(path[0].clone())
        .or_insert_with(|| Value::Table(BTreeMap::new()));
    if let Value::Table(sub) = entry {
        insert_path(sub, &path[1..], val);
    }
}

fn ensure_table<'a>(
    root: &'a mut BTreeMap<String, Value>,
    path: &[String],
) -> &'a mut BTreeMap<String, Value> {
    let mut cur = root;
    for seg in path {
        let entry = cur
            .entry(seg.clone())
            .or_insert_with(|| Value::Table(BTreeMap::new()));
        cur = match entry {
            Value::Table(t) => t,
            Value::Array(arr) => {
                if arr.is_empty() {
                    arr.push(Value::Table(BTreeMap::new()));
                }
                arr.last_mut().unwrap().as_table_mut().unwrap()
            }
            other => {
                *other = Value::Table(BTreeMap::new());
                other.as_table_mut().unwrap()
            }
        };
    }
    cur
}

fn push_array_table<'a>(
    root: &'a mut BTreeMap<String, Value>,
    path: &[String],
) -> &'a mut BTreeMap<String, Value> {
    let parent = ensure_table(root, &path[..path.len() - 1]);
    let last = path.last().unwrap().clone();
    let entry = parent.entry(last).or_insert_with(|| Value::Array(Vec::new()));
    if let Value::Array(arr) = entry {
        arr.push(Value::Table(BTreeMap::new()));
        arr.last_mut().unwrap().as_table_mut().unwrap()
    } else {
        *entry = Value::Array(vec![Value::Table(BTreeMap::new())]);
        entry
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap()
            .as_table_mut()
            .unwrap()
    }
}

impl Value {
    fn as_array_mut(&mut self) -> Option<&mut Vec<Value>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
}

pub fn parse(input: &str) -> Result<BTreeMap<String, Value>, String> {
    let mut p = Parser::new(input);
    let mut root: BTreeMap<String, Value> = BTreeMap::new();
    let mut cur_path: Vec<String> = Vec::new();
    let mut cur_is_array = false;

    loop {
        p.skip_ws_and_comments();
        let Some(b) = p.peek() else { break };
        if b == b'[' {
            p.pos += 1;
            if p.peek() == Some(b'[') {
                p.pos += 1;
                let path = p.parse_key_path()?;
                p.skip_ws_inline();
                if p.bump() != Some(b']') || p.bump() != Some(b']') {
                    return Err("expected `]]` closing array-of-tables header".into());
                }
                push_array_table(&mut root, &path);
                cur_path = path;
                cur_is_array = true;
            } else {
                let path = p.parse_key_path()?;
                p.skip_ws_inline();
                if p.bump() != Some(b']') {
                    return Err("expected `]` closing table header".into());
                }
                ensure_table(&mut root, &path);
                cur_path = path;
                cur_is_array = false;
            }
            p.skip_to_eol();
        } else {
            let key_path = p.parse_key_path()?;
            p.skip_ws_inline();
            if p.bump() != Some(b'=') {
                return Err(format!("expected `=` after key `{}`", key_path.join(".")));
            }
            let val = p.parse_value()?;
            let target = if cur_path.is_empty() {
                &mut root
            } else if cur_is_array {
                let parent = ensure_table(&mut root, &cur_path[..cur_path.len() - 1]);
                parent
                    .get_mut(cur_path.last().unwrap())
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.last_mut())
                    .and_then(Value::as_table_mut)
                    .unwrap()
            } else {
                ensure_table(&mut root, &cur_path)
            };
            insert_path(target, &key_path, val);
            p.skip_ws_inline();
            if p.peek() == Some(b'#') {
                p.skip_to_eol();
            }
        }
    }
    Ok(root)
}

/// SemVer triple `(major, minor, patch)` for Cargo version matching.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

impl SemVer {
    pub fn parse(s: &str) -> Option<Self> {
        let base = s.trim().split(['-', '+']).next()?;
        let mut parts = base.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next().unwrap_or("0").parse().ok()?;
        let patch = parts.next().unwrap_or("0").parse().ok()?;
        Some(Self { major, minor, patch })
    }
}

/// Evaluate a Cargo SemVer requirement string (comma-separated comparators, e.g. `^1.0`, `>=0.2, <1.0`, `1.0.11`, `*`).
pub fn semver_matches(req: &str, ver: SemVer) -> bool {
    let req = req.trim();
    if req.is_empty() || req == "*" {
        return true;
    }
    for raw_part in req.split(',') {
        let part = raw_part.trim();
        if part.is_empty() || part == "*" {
            continue;
        }
        let ok = if let Some(rest) = part.strip_prefix(">=") {
            SemVer::parse(rest).is_some_and(|r| ver >= r)
        } else if let Some(rest) = part.strip_prefix("<=") {
            SemVer::parse(rest).is_some_and(|r| ver <= r)
        } else if let Some(rest) = part.strip_prefix('>') {
            SemVer::parse(rest).is_some_and(|r| ver > r)
        } else if let Some(rest) = part.strip_prefix('<') {
            SemVer::parse(rest).is_some_and(|r| ver < r)
        } else if let Some(rest) = part.strip_prefix('=') {
            let comps: Vec<&str> = rest.trim().split('.').collect();
            match comps.as_slice() {
                [maj] => maj.parse::<u64>().ok() == Some(ver.major),
                [maj, min] => {
                    maj.parse::<u64>().ok() == Some(ver.major)
                        && min.parse::<u64>().ok() == Some(ver.minor)
                }
                _ => SemVer::parse(rest) == Some(ver),
            }
        } else if let Some(rest) = part.strip_prefix('~') {
            let comps: Vec<&str> = rest.trim().split('.').collect();
            let Some(r) = SemVer::parse(rest) else { return false };
            if comps.len() == 1 {
                ver >= r && ver.major == r.major
            } else {
                ver >= r && ver.major == r.major && ver.minor == r.minor
            }
        } else {
            // Caret requirement (default in Cargo)
            let rest = part.strip_prefix('^').unwrap_or(part).trim();
            let comps: Vec<&str> = rest.split('.').collect();
            let Some(r) = SemVer::parse(rest) else { return false };
            let upper = if r.major > 0 {
                SemVer { major: r.major + 1, minor: 0, patch: 0 }
            } else if r.minor > 0 || comps.len() >= 2 {
                if r.minor > 0 {
                    SemVer { major: 0, minor: r.minor + 1, patch: 0 }
                } else if comps.len() >= 3 {
                    SemVer { major: 0, minor: 0, patch: r.patch + 1 }
                } else {
                    SemVer { major: 0, minor: 1, patch: 0 }
                }
            } else {
                SemVer { major: 1, minor: 0, patch: 0 }
            };
            ver >= r && ver < upper
        };
        if !ok {
            return false;
        }
    }
    true
}
