//! Clean Awk-lite interpreter for `chronolog-shell`.
//!
//! Supports: `-F <sep>`, `-v var=val`, `BEGIN { ... }`, `END { ... }`, `/regex/ { ... }`,
//! expression conditions (`NR > 1`, `$2 >= 10`, `$1 == "foo"`), `{ ... }`,
//! `$0`, `$1..$NF`, `NR`, `NF`, `FS`, `OFS`, `print`, `printf`, variables, `+=`/`-=`/`++`,
//! associative arrays `arr[key]`, and `for (k in arr)`.

use regex::Regex;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::io::Write;

#[derive(Default)]
struct AwkState {
    vars: BTreeMap<String, String>,
    arrays: BTreeMap<String, BTreeMap<String, String>>,
    fs: String,
    fs_regex: Option<Regex>,
    ofs: String,
    nr: usize,
    fields: Vec<String>,
    line: String,
}

impl AwkState {
    fn new(fs: String) -> Self {
        let fs_regex = if fs.len() > 1 { Regex::new(&fs).ok() } else { None };
        let mut vars = BTreeMap::new();
        vars.insert("FS".to_string(), fs.clone());
        vars.insert("OFS".to_string(), " ".to_string());
        Self {
            vars,
            arrays: BTreeMap::new(),
            fs,
            fs_regex,
            ofs: " ".to_string(),
            nr: 0,
            fields: Vec::new(),
            line: String::new(),
        }
    }

    fn set_record(&mut self, line: &str) {
        self.nr += 1;
        self.line.clear();
        self.line.push_str(line);
        self.fields.clear();
        if self.fs == " " {
            self.fields.extend(line.split_whitespace().map(str::to_string));
        } else if self.fs.len() == 1 {
            let ch = self.fs.chars().next().unwrap();
            self.fields.extend(line.split(ch).map(str::to_string));
        } else if let Some(ref re) = self.fs_regex {
            self.fields.extend(re.split(line).map(str::to_string));
        } else {
            self.fields.extend(line.split(&self.fs).map(str::to_string));
        }
    }

    fn get_field(&self, idx: usize) -> String {
        if idx == 0 {
            self.line.clone()
        } else {
            self.fields.get(idx - 1).cloned().unwrap_or_default()
        }
    }

    fn get_var(&self, name: &str) -> String {
        match name {
            "NR" => self.nr.to_string(),
            "NF" => self.fields.len().to_string(),
            "FS" => self.fs.clone(),
            "OFS" => self.ofs.clone(),
            _ => self.vars.get(name).cloned().unwrap_or_default(),
        }
    }

    fn set_var(&mut self, name: &str, val: String) {
        match name {
            "FS" => {
                self.fs_regex = if val.len() > 1 { Regex::new(&val).ok() } else { None };
                self.fs = val.clone();
            }
            "OFS" => self.ofs = val.clone(),
            _ => {}
        }
        self.vars.insert(name.to_string(), val);
    }

    fn eval_expr(&self, raw: &str) -> String {
        let s = raw.trim();
        if s.is_empty() {
            return String::new();
        }
        if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
            return unescape_str(&s[1..s.len() - 1]);
        }
        // Comparison operators
        for op in ["==", "!=", ">=", "<=", ">", "<"] {
            if let Some(pos) = find_top_level(s, op) {
                let l = self.eval_expr(&s[..pos]);
                let r = self.eval_expr(&s[pos + op.len()..]);
                let ok = match (l.parse::<f64>(), r.parse::<f64>()) {
                    (Ok(a), Ok(b)) => match op {
                        "==" => a == b,
                        "!=" => a != b,
                        ">=" => a >= b,
                        "<=" => a <= b,
                        ">" => a > b,
                        "<" => a < b,
                        _ => false,
                    },
                    _ => match op {
                        "==" => l == r,
                        "!=" => l != r,
                        ">=" => l >= r,
                        "<=" => l <= r,
                        ">" => l > r,
                        "<" => l < r,
                        _ => false,
                    },
                };
                return if ok { "1".to_string() } else { "0".to_string() };
            }
        }
        // Arithmetic + / -
        if let Some(pos) = find_top_level_right(s, '+') {
            let a = to_num(&self.eval_expr(&s[..pos]));
            let b = to_num(&self.eval_expr(&s[pos + 1..]));
            return fmt_num(a + b);
        }
        if let Some(pos) = find_top_level_right(s, '-') {
            if pos > 0 {
                let a = to_num(&self.eval_expr(&s[..pos]));
                let b = to_num(&self.eval_expr(&s[pos + 1..]));
                return fmt_num(a - b);
            }
        }
        // Arithmetic * / %
        for ch in ['*', '/', '%'] {
            if let Some(pos) = find_top_level_right(s, ch) {
                let a = to_num(&self.eval_expr(&s[..pos]));
                let b = to_num(&self.eval_expr(&s[pos + 1..]));
                let v = match ch {
                    '*' => a * b,
                    '/' => if b == 0.0 { 0.0 } else { a / b },
                    '%' => if b == 0.0 { 0.0 } else { a % b },
                    _ => 0.0,
                };
                return fmt_num(v);
            }
        }
        // Space-separated string concatenation (e.g. `$1 ":" $2` or `k ":" totals[k]`)
        let parts = split_concat(s);
        if parts.len() > 1 {
            let mut out = String::new();
            for p in parts {
                out.push_str(&self.eval_expr(&p));
            }
            return out;
        }
        if let Some(rest) = s.strip_prefix('$') {
            let idx_val = to_num(&self.eval_expr(rest)).max(0.0) as usize;
            return self.get_field(idx_val);
        }
        if let Some(bracket) = s.find('[') {
            if s.ends_with(']') {
                let arr = s[..bracket].trim();
                if !arr.is_empty() && arr.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                    let key = self.eval_expr(&s[bracket + 1..s.len() - 1]);
                    return self
                        .arrays
                        .get(arr)
                        .and_then(|m| m.get(&key))
                        .cloned()
                        .unwrap_or_default();
                }
            }
        }
        if let Some(inner) = s.strip_prefix("length(").and_then(|x| x.strip_suffix(')')) {
            let target = if inner.trim().is_empty() {
                self.line.clone()
            } else {
                self.eval_expr(inner)
            };
            return target.chars().count().to_string();
        }
        if let Some(inner) = s.strip_prefix("tolower(").and_then(|x| x.strip_suffix(')')) {
            return self.eval_expr(inner).to_lowercase();
        }
        if let Some(inner) = s.strip_prefix("toupper(").and_then(|x| x.strip_suffix(')')) {
            return self.eval_expr(inner).to_uppercase();
        }
        if s.parse::<f64>().is_ok() {
            return s.to_string();
        }
        self.get_var(s)
    }

    fn exec_block(&mut self, body: &str, stdout: &mut Vec<u8>) {
        let stmts = split_stmts(body);
        for raw_stmt in stmts {
            let stmt = raw_stmt.trim();
            if stmt.is_empty() {
                continue;
            }
            if let Some(rest) = stmt.strip_prefix("for") {
                let rest = rest.trim();
                if let Some(paren_end) = rest.find(')') {
                    let header = rest[1..paren_end].trim();
                    let loop_body = rest[paren_end + 1..].trim().trim_start_matches('{').trim_end_matches('}');
                    if let Some((var, arr)) = header.split_once(" in ") {
                        let var = var.trim().to_string();
                        let keys: Vec<String> = self
                            .arrays
                            .get(arr.trim())
                            .map(|m| m.keys().cloned().collect())
                            .unwrap_or_default();
                        for k in keys {
                            self.set_var(&var, k);
                            self.exec_block(loop_body, stdout);
                        }
                        continue;
                    }
                }
            }
            if stmt == "print" {
                let _ = writeln!(stdout, "{}", self.line);
                continue;
            }
            if let Some(rest) = stmt.strip_prefix("print ").or_else(|| stmt.strip_prefix("print\t")) {
                let args = split_commas(rest);
                let vals: Vec<String> = args.iter().map(|a| self.eval_expr(a)).collect();
                let _ = writeln!(stdout, "{}", vals.join(&self.ofs));
                continue;
            }
            if let Some(rest) = stmt.strip_prefix("printf ") {
                let args = split_commas(rest);
                if !args.is_empty() {
                    let fmt = self.eval_expr(&args[0]);
                    let vals: Vec<String> = args[1..].iter().map(|a| self.eval_expr(a)).collect();
                    let rendered = format_printf(&fmt, &vals);
                    stdout.extend_from_slice(rendered.as_bytes());
                }
                continue;
            }
            // Increment / decrement: x++ or arr[k]++
            if let Some(lhs) = stmt.strip_suffix("++") {
                self.update_lhs(lhs.trim(), |cur| fmt_num(to_num(cur) + 1.0));
                continue;
            }
            if let Some(lhs) = stmt.strip_suffix("--") {
                self.update_lhs(lhs.trim(), |cur| fmt_num(to_num(cur) - 1.0));
                continue;
            }
            if let Some(pos) = find_top_level(stmt, "+=") {
                let lhs = stmt[..pos].trim();
                let rhs = to_num(&self.eval_expr(&stmt[pos + 2..]));
                self.update_lhs(lhs, |cur| fmt_num(to_num(cur) + rhs));
                continue;
            }
            if let Some(pos) = find_top_level(stmt, "-=") {
                let lhs = stmt[..pos].trim();
                let rhs = to_num(&self.eval_expr(&stmt[pos + 2..]));
                self.update_lhs(lhs, |cur| fmt_num(to_num(cur) - rhs));
                continue;
            }
            if let Some(pos) = find_assign(stmt) {
                let lhs = stmt[..pos].trim();
                let val = self.eval_expr(&stmt[pos + 1..]);
                self.update_lhs(lhs, |_| val.clone());
            }
        }
    }

    fn update_lhs<F: Fn(&str) -> String>(&mut self, lhs: &str, f: F) {
        if let Some(bracket) = lhs.find('[') {
            if lhs.ends_with(']') {
                let arr = lhs[..bracket].trim().to_string();
                let key = self.eval_expr(&lhs[bracket + 1..lhs.len() - 1]);
                let cur = self
                    .arrays
                    .get(&arr)
                    .and_then(|m| m.get(&key))
                    .cloned()
                    .unwrap_or_default();
                let next = f(&cur);
                self.arrays.entry(arr).or_default().insert(key, next);
                return;
            }
        }
        let cur = self.get_var(lhs);
        let next = f(&cur);
        self.set_var(lhs, next);
    }
}

enum Pattern {
    Begin,
    End,
    Always,
    Regex(Regex),
    Expr(String),
}

struct Rule {
    pattern: Pattern,
    action: String,
}

fn parse_program(src: &str) -> Result<Vec<Rule>, String> {
    let mut rules = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let pat_start = i;
        let mut in_str = false;
        let mut in_re = false;
        while i < bytes.len() {
            let c = bytes[i];
            if c == b'"' && !in_re {
                in_str = !in_str;
            } else if c == b'/' && !in_str {
                in_re = !in_re;
            } else if c == b'{' && !in_str && !in_re {
                break;
            }
            i += 1;
        }
        let pat_str = src[pat_start..i].trim();
        let action = if i < bytes.len() && bytes[i] == b'{' {
            i += 1;
            let body_start = i;
            let mut depth = 1usize;
            let mut in_s = false;
            while i < bytes.len() && depth > 0 {
                let c = bytes[i];
                if c == b'\\' && in_s {
                    i += 2;
                    continue;
                }
                if c == b'"' {
                    in_s = !in_s;
                } else if !in_s {
                    if c == b'{' {
                        depth += 1;
                    } else if c == b'}' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                }
                i += 1;
            }
            let body = src[body_start..i].to_string();
            if i < bytes.len() {
                i += 1;
            }
            body
        } else {
            "print".to_string()
        };

        let pattern = if pat_str.is_empty() {
            Pattern::Always
        } else if pat_str == "BEGIN" {
            Pattern::Begin
        } else if pat_str == "END" {
            Pattern::End
        } else if pat_str.starts_with('/') && pat_str.ends_with('/') && pat_str.len() >= 2 {
            let re = Regex::new(&pat_str[1..pat_str.len() - 1]).map_err(|e| format!("awk: bad regex: {e}"))?;
            Pattern::Regex(re)
        } else {
            Pattern::Expr(pat_str.to_string())
        };
        rules.push(Rule { pattern, action });
    }
    Ok(rules)
}

pub fn run(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut fs_sep = " ".to_string();
    let mut init_vars: Vec<(String, String)> = Vec::new();
    let mut program: Option<String> = None;
    let mut files = Vec::new();

    let mut i = 0;
    while i < args.len() {
        if args[i] == "-F" && i + 1 < args.len() {
            fs_sep = args[i + 1].clone();
            i += 2;
        } else if let Some(rest) = args[i].strip_prefix("-F") {
            fs_sep = rest.to_string();
            i += 1;
        } else if args[i] == "-v" && i + 1 < args.len() {
            if let Some((k, v)) = args[i + 1].split_once('=') {
                init_vars.push((k.to_string(), v.to_string()));
            }
            i += 2;
        } else if program.is_none() && !args[i].starts_with('-') {
            program = Some(args[i].clone());
            i += 1;
        } else {
            files.push(args[i].clone());
            i += 1;
        }
    }

    let Some(prog_src) = program else {
        let _ = writeln!(stderr, "awk: missing program");
        return 2;
    };
    let rules = match parse_program(&prog_src) {
        Ok(r) => r,
        Err(e) => {
            let _ = writeln!(stderr, "{e}");
            return 2;
        }
    };

    let mut state = AwkState::new(fs_sep);
    for (k, v) in init_vars {
        state.set_var(&k, v);
    }

    for r in &rules {
        if matches!(r.pattern, Pattern::Begin) {
            state.exec_block(&r.action, stdout);
        }
    }

    let has_record_rules = rules.iter().any(|r| !matches!(r.pattern, Pattern::Begin | Pattern::End));
    if has_record_rules {
        let data: Cow<'_, [u8]> = if files.is_empty() {
            Cow::Borrowed(stdin)
        } else {
            let mut all = Vec::new();
            for f in &files {
                let p = crate::coreutils::resolve_path(cwd, f);
                match std::fs::read(&p) {
                    Ok(b) => all.extend_from_slice(&b),
                    Err(e) => {
                        let _ = writeln!(stderr, "awk: {f}: {e}");
                        return 1;
                    }
                }
            }
            Cow::Owned(all)
        };
        let text = String::from_utf8_lossy(&data);
        for line in text.lines() {
            state.set_record(line);
            for r in &rules {
                let matched = match &r.pattern {
                    Pattern::Begin | Pattern::End => false,
                    Pattern::Always => true,
                    Pattern::Regex(re) => re.is_match(line),
                    Pattern::Expr(expr) => {
                        let v = state.eval_expr(expr);
                        !v.is_empty() && v != "0"
                    }
                };
                if matched {
                    state.exec_block(&r.action, stdout);
                }
            }
        }
    }

    for r in &rules {
        if matches!(r.pattern, Pattern::End) {
            state.exec_block(&r.action, stdout);
        }
    }
    0
}

fn to_num(s: &str) -> f64 {
    s.trim().parse::<f64>().unwrap_or(0.0)
}

fn fmt_num(n: f64) -> String {
    if (n - n.trunc()).abs() < 1e-12 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

fn unescape_str(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('\\') => out.push('\\'),
                Some('"') => out.push('"'),
                Some(o) => {
                    out.push('\\');
                    out.push(o);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn find_top_level(s: &str, needle: &str) -> Option<usize> {
    let b = s.as_bytes();
    let nb = needle.as_bytes();
    let mut in_str = false;
    let mut depth = 0usize;
    let mut i = 0;
    while i + nb.len() <= b.len() {
        if b[i] == b'"' {
            in_str = !in_str;
        } else if !in_str {
            if b[i] == b'(' || b[i] == b'[' { depth += 1; }
            else if b[i] == b')' || b[i] == b']' { depth = depth.saturating_sub(1); }
            else if depth == 0 && &b[i..i + nb.len()] == nb {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn find_top_level_right(s: &str, ch: char) -> Option<usize> {
    let b = s.as_bytes();
    let mut in_str = false;
    let mut depth = 0usize;
    let mut last = None;
    for (i, &c) in b.iter().enumerate() {
        if c == b'"' {
            in_str = !in_str;
        } else if !in_str {
            if c == b'(' || c == b'[' { depth += 1; }
            else if c == b')' || c == b']' { depth = depth.saturating_sub(1); }
            else if depth == 0 && c == ch as u8 {
                last = Some(i);
            }
        }
    }
    last
}

fn find_assign(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let mut in_str = false;
    let mut depth = 0usize;
    for i in 0..b.len() {
        if b[i] == b'"' { in_str = !in_str; }
        else if !in_str {
            if b[i] == b'(' || b[i] == b'[' { depth += 1; }
            else if b[i] == b')' || b[i] == b']' { depth = depth.saturating_sub(1); }
            else if depth == 0 && b[i] == b'=' {
                let prev = if i > 0 { b[i - 1] } else { 0 };
                let next = b.get(i + 1).copied().unwrap_or(0);
                if !matches!(prev, b'=' | b'!' | b'<' | b'>' | b'+' | b'-') && next != b'=' {
                    return Some(i);
                }
            }
        }
    }
    None
}

fn split_stmts(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_str = false;
    let mut brace_depth = 0usize;
    for c in s.chars() {
        if c == '"' { in_str = !in_str; cur.push(c); }
        else if !in_str && c == '{' { brace_depth += 1; cur.push(c); }
        else if !in_str && c == '}' { brace_depth = brace_depth.saturating_sub(1); cur.push(c); }
        else if !in_str && brace_depth == 0 && (c == ';' || c == '\n') {
            out.push(cur.clone());
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

fn split_commas(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_str = false;
    let mut depth = 0usize;
    for c in s.chars() {
        if c == '"' { in_str = !in_str; cur.push(c); }
        else if !in_str && (c == '(' || c == '[') { depth += 1; cur.push(c); }
        else if !in_str && (c == ')' || c == ']') { depth = depth.saturating_sub(1); cur.push(c); }
        else if !in_str && depth == 0 && c == ',' {
            out.push(cur.clone());
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

fn split_concat(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_str = false;
    let mut depth = 0usize;
    for c in s.chars() {
        if c == '"' { in_str = !in_str; cur.push(c); }
        else if !in_str && (c == '(' || c == '[') { depth += 1; cur.push(c); }
        else if !in_str && (c == ')' || c == ']') { depth = depth.saturating_sub(1); cur.push(c); }
        else if !in_str && depth == 0 && c.is_whitespace() {
            if !cur.is_empty() {
                out.push(cur.clone());
                cur.clear();
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn format_printf(fmt: &str, vals: &[String]) -> String {
    let mut out = String::new();
    let chars: Vec<char> = fmt.chars().collect();
    let mut i = 0;
    let mut vi = 0;
    while i < chars.len() {
        if chars[i] == '%' && i + 1 < chars.len() {
            i += 1;
            match chars[i] {
                '%' => out.push('%'),
                's' => {
                    if let Some(v) = vals.get(vi) { out.push_str(v); }
                    vi += 1;
                }
                'd' | 'i' => {
                    let n = vals.get(vi).map(|v| to_num(v) as i64).unwrap_or(0);
                    out.push_str(&n.to_string());
                    vi += 1;
                }
                'f' => {
                    let n = vals.get(vi).map(|v| to_num(v)).unwrap_or(0.0);
                    out.push_str(&format!("{n:.2}"));
                    vi += 1;
                }
                other => {
                    out.push('%');
                    out.push(other);
                }
            }
        } else {
            out.push(chars[i]);
        }
        i += 1;
    }
    out
}
