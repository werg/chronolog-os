//! Clean Awk-lite interpreter for `chronolog-shell`.
//!
//! Supports: `-F <sep>`, `-v var=val`, `BEGIN { ... }`, `END { ... }`, `/regex/ { ... }`,
//! expression conditions (`NR > 1`, `$2 >= 10`, `$1 == "foo"`), `{ ... }`,
//! `$0`, `$1..$NF`, `NR`, `NF`, `FS`, `OFS`, `print`, `printf`, variables, `+=`/`-=`/`++`,
//! associative arrays `arr[key]`, and `for (k in arr)`.
//!
//! Programs are parsed once into a compact AST before scanning input records, and fields are
//! tracked as byte ranges into the current record buffer to avoid per-field allocations.

use regex::Regex;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::io::Write;

#[derive(Clone, Copy)]
enum CmpOp {
    Eq,
    Ne,
    Ge,
    Le,
    Gt,
    Lt,
}

#[derive(Clone, Copy)]
enum ArithOp {
    Add,
    Sub,
    Mul,
    Div,
    Rem,
}

enum VarKind {
    Nr,
    Nf,
    Fs,
    Ofs,
    Named(String),
}

enum Expr {
    Empty,
    StrLit(String),
    NumLit(String, f64),
    Var(VarKind),
    FieldConst(usize),
    FieldDyn(Box<Expr>),
    ArrayGet(String, Box<Expr>),
    Cmp(CmpOp, Box<Expr>, Box<Expr>),
    Arith(ArithOp, Box<Expr>, Box<Expr>),
    Concat(Vec<Expr>),
    Length(Option<Box<Expr>>),
    ToLower(Box<Expr>),
    ToUpper(Box<Expr>),
}

enum Lhs {
    Var(String),
    ArrayElem(String, Expr),
}

enum Stmt {
    ForIn { var: String, arr: String, body: Vec<Stmt> },
    PrintLine,
    Print(Vec<Expr>),
    Printf(Expr, Vec<Expr>),
    Inc(Lhs),
    Dec(Lhs),
    AddAssign(Lhs, Expr),
    SubAssign(Lhs, Expr),
    Assign(Lhs, Expr),
}

#[derive(Default)]
struct AwkState {
    vars: BTreeMap<String, String>,
    arrays: BTreeMap<String, BTreeMap<String, String>>,
    fs: String,
    fs_regex: Option<Regex>,
    ofs: String,
    nr: usize,
    field_ranges: Vec<(usize, usize)>,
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
            field_ranges: Vec::with_capacity(16),
            line: String::new(),
        }
    }

    fn set_record(&mut self, line: &str) {
        self.nr += 1;
        self.line.clear();
        self.line.push_str(line);
        self.field_ranges.clear();
        let base = self.line.as_ptr() as usize;
        if self.fs == " " {
            for part in self.line.split_whitespace() {
                let start = part.as_ptr() as usize - base;
                self.field_ranges.push((start, start + part.len()));
            }
        } else if self.fs.len() == 1 {
            let ch = self.fs.chars().next().unwrap();
            for part in self.line.split(ch) {
                let start = part.as_ptr() as usize - base;
                self.field_ranges.push((start, start + part.len()));
            }
        } else if let Some(ref re) = self.fs_regex {
            for part in re.split(&self.line) {
                let start = part.as_ptr() as usize - base;
                self.field_ranges.push((start, start + part.len()));
            }
        } else {
            for part in self.line.split(&self.fs) {
                let start = part.as_ptr() as usize - base;
                self.field_ranges.push((start, start + part.len()));
            }
        }
    }

    #[inline]
    fn get_field_str(&self, idx: usize) -> &str {
        if idx == 0 {
            &self.line
        } else if let Some(&(s, e)) = self.field_ranges.get(idx - 1) {
            &self.line[s..e]
        } else {
            ""
        }
    }

    #[inline]
    fn get_var_cow(&self, name: &str) -> Cow<'_, str> {
        match name {
            "NR" => Cow::Owned(self.nr.to_string()),
            "NF" => Cow::Owned(self.field_ranges.len().to_string()),
            "FS" => Cow::Borrowed(&self.fs),
            "OFS" => Cow::Borrowed(&self.ofs),
            _ => match self.vars.get(name) {
                Some(v) => Cow::Borrowed(v.as_str()),
                None => Cow::Borrowed(""),
            },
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
        if let Some(slot) = self.vars.get_mut(name) {
            *slot = val;
        } else {
            self.vars.insert(name.to_string(), val);
        }
    }

    #[inline]
    fn eval_num(&self, expr: &Expr) -> f64 {
        match expr {
            Expr::Empty => 0.0,
            Expr::NumLit(_, n) => *n,
            Expr::Var(VarKind::Nr) => self.nr as f64,
            Expr::Var(VarKind::Nf) => self.field_ranges.len() as f64,
            Expr::FieldConst(idx) => to_num(self.get_field_str(*idx)),
            Expr::Arith(op, l, r) => {
                let a = self.eval_num(l);
                let b = self.eval_num(r);
                match op {
                    ArithOp::Add => a + b,
                    ArithOp::Sub => a - b,
                    ArithOp::Mul => a * b,
                    ArithOp::Div => if b == 0.0 { 0.0 } else { a / b },
                    ArithOp::Rem => if b == 0.0 { 0.0 } else { a % b },
                }
            }
            Expr::Cmp(op, l, r) => if self.eval_cmp(*op, l, r) { 1.0 } else { 0.0 },
            _ => to_num(&self.eval_expr(expr)),
        }
    }

    #[inline]
    fn eval_cmp(&self, op: CmpOp, l_expr: &Expr, r_expr: &Expr) -> bool {
        let l = self.eval_expr(l_expr);
        let r = self.eval_expr(r_expr);
        match (l.parse::<f64>(), r.parse::<f64>()) {
            (Ok(a), Ok(b)) => match op {
                CmpOp::Eq => a == b,
                CmpOp::Ne => a != b,
                CmpOp::Ge => a >= b,
                CmpOp::Le => a <= b,
                CmpOp::Gt => a > b,
                CmpOp::Lt => a < b,
            },
            _ => match op {
                CmpOp::Eq => l == r,
                CmpOp::Ne => l != r,
                CmpOp::Ge => l >= r,
                CmpOp::Le => l <= r,
                CmpOp::Gt => l > r,
                CmpOp::Lt => l < r,
            },
        }
    }

    #[inline]
    fn eval_truthy(&self, expr: &Expr) -> bool {
        match expr {
            Expr::Cmp(op, l, r) => self.eval_cmp(*op, l, r),
            Expr::Var(VarKind::Nr) => self.nr != 0,
            Expr::Var(VarKind::Nf) => !self.field_ranges.is_empty(),
            _ => {
                let v = self.eval_expr(expr);
                !v.is_empty() && v != "0"
            }
        }
    }

    fn eval_expr<'a>(&'a self, expr: &'a Expr) -> Cow<'a, str> {
        match expr {
            Expr::Empty => Cow::Borrowed(""),
            Expr::StrLit(s) => Cow::Borrowed(s.as_str()),
            Expr::NumLit(s, _) => Cow::Borrowed(s.as_str()),
            Expr::Var(VarKind::Nr) => Cow::Owned(self.nr.to_string()),
            Expr::Var(VarKind::Nf) => Cow::Owned(self.field_ranges.len().to_string()),
            Expr::Var(VarKind::Fs) => Cow::Borrowed(&self.fs),
            Expr::Var(VarKind::Ofs) => Cow::Borrowed(&self.ofs),
            Expr::Var(VarKind::Named(name)) => match self.vars.get(name.as_str()) {
                Some(v) => Cow::Borrowed(v.as_str()),
                None => Cow::Borrowed(""),
            },
            Expr::FieldConst(idx) => Cow::Borrowed(self.get_field_str(*idx)),
            Expr::FieldDyn(inner) => {
                let idx = self.eval_num(inner).max(0.0) as usize;
                Cow::Borrowed(self.get_field_str(idx))
            }
            Expr::ArrayGet(arr, key_expr) => {
                let key = self.eval_expr(key_expr);
                match self.arrays.get(arr.as_str()).and_then(|m| m.get(key.as_ref())) {
                    Some(v) => Cow::Borrowed(v.as_str()),
                    None => Cow::Borrowed(""),
                }
            }
            Expr::Cmp(op, l, r) => {
                if self.eval_cmp(*op, l, r) {
                    Cow::Borrowed("1")
                } else {
                    Cow::Borrowed("0")
                }
            }
            Expr::Arith(op, l, r) => {
                let a = self.eval_num(l);
                let b = self.eval_num(r);
                let v = match op {
                    ArithOp::Add => a + b,
                    ArithOp::Sub => a - b,
                    ArithOp::Mul => a * b,
                    ArithOp::Div => if b == 0.0 { 0.0 } else { a / b },
                    ArithOp::Rem => if b == 0.0 { 0.0 } else { a % b },
                };
                Cow::Owned(fmt_num(v))
            }
            Expr::Concat(parts) => {
                let mut out = String::new();
                for p in parts {
                    out.push_str(&self.eval_expr(p));
                }
                Cow::Owned(out)
            }
            Expr::Length(inner) => {
                let count = match inner {
                    None => self.line.chars().count(),
                    Some(e) => self.eval_expr(e).chars().count(),
                };
                Cow::Owned(count.to_string())
            }
            Expr::ToLower(inner) => Cow::Owned(self.eval_expr(inner).to_lowercase()),
            Expr::ToUpper(inner) => Cow::Owned(self.eval_expr(inner).to_uppercase()),
        }
    }

    fn exec_stmts(&mut self, stmts: &[Stmt], stdout: &mut Vec<u8>) {
        for stmt in stmts {
            match stmt {
                Stmt::ForIn { var, arr, body } => {
                    let keys: Vec<String> = self
                        .arrays
                        .get(arr.as_str())
                        .map(|m| m.keys().cloned().collect())
                        .unwrap_or_default();
                    for k in keys {
                        self.set_var(var, k);
                        self.exec_stmts(body, stdout);
                    }
                }
                Stmt::PrintLine => {
                    stdout.extend_from_slice(self.line.as_bytes());
                    stdout.push(b'\n');
                }
                Stmt::Print(args) => {
                    for (idx, a) in args.iter().enumerate() {
                        if idx > 0 {
                            stdout.extend_from_slice(self.ofs.as_bytes());
                        }
                        let v = self.eval_expr(a);
                        stdout.extend_from_slice(v.as_bytes());
                    }
                    stdout.push(b'\n');
                }
                Stmt::Printf(fmt_expr, arg_exprs) => {
                    let fmt = self.eval_expr(fmt_expr).into_owned();
                    let vals: Vec<String> = arg_exprs
                        .iter()
                        .map(|a| self.eval_expr(a).into_owned())
                        .collect();
                    let rendered = format_printf(&fmt, &vals);
                    stdout.extend_from_slice(rendered.as_bytes());
                }
                Stmt::Inc(lhs) => {
                    self.update_lhs_num(lhs, |cur| cur + 1.0);
                }
                Stmt::Dec(lhs) => {
                    self.update_lhs_num(lhs, |cur| cur - 1.0);
                }
                Stmt::AddAssign(lhs, rhs_expr) => {
                    let rhs = self.eval_num(rhs_expr);
                    self.update_lhs_num(lhs, |cur| cur + rhs);
                }
                Stmt::SubAssign(lhs, rhs_expr) => {
                    let rhs = self.eval_num(rhs_expr);
                    self.update_lhs_num(lhs, |cur| cur - rhs);
                }
                Stmt::Assign(lhs, rhs_expr) => {
                    let val = self.eval_expr(rhs_expr).into_owned();
                    self.set_lhs(lhs, val);
                }
            }
        }
    }

    fn set_lhs(&mut self, lhs: &Lhs, val: String) {
        match lhs {
            Lhs::ArrayElem(arr, key_expr) => {
                let key = self.eval_expr(key_expr).into_owned();
                if let Some(map) = self.arrays.get_mut(arr.as_str()) {
                    map.insert(key, val);
                } else {
                    let mut map = BTreeMap::new();
                    map.insert(key, val);
                    self.arrays.insert(arr.clone(), map);
                }
            }
            Lhs::Var(name) => {
                self.set_var(name, val);
            }
        }
    }

    fn update_lhs_num<F: FnOnce(f64) -> f64>(&mut self, lhs: &Lhs, f: F) {
        match lhs {
            Lhs::ArrayElem(arr, key_expr) => {
                let key = self.eval_expr(key_expr).into_owned();
                let cur = self
                    .arrays
                    .get(arr.as_str())
                    .and_then(|m| m.get(key.as_str()))
                    .map_or(0.0, |s| to_num(s));
                let next = fmt_num(f(cur));
                if let Some(map) = self.arrays.get_mut(arr.as_str()) {
                    map.insert(key, next);
                } else {
                    let mut map = BTreeMap::new();
                    map.insert(key, next);
                    self.arrays.insert(arr.clone(), map);
                }
            }
            Lhs::Var(name) => {
                let cur = to_num(&self.get_var_cow(name));
                let next = fmt_num(f(cur));
                self.set_var(name, next);
            }
        }
    }
}

enum Pattern {
    Begin,
    End,
    Always,
    Regex(Regex),
    Expr(Expr),
}

struct Rule {
    pattern: Pattern,
    action: Vec<Stmt>,
}

fn parse_lhs(raw: &str) -> Lhs {
    let s = raw.trim();
    if let Some(bracket) = s.find('[') {
        if s.ends_with(']') {
            let arr = s[..bracket].trim().to_string();
            let key = parse_expr(&s[bracket + 1..s.len() - 1]);
            return Lhs::ArrayElem(arr, key);
        }
    }
    Lhs::Var(s.to_string())
}

fn parse_expr(raw: &str) -> Expr {
    let s = raw.trim();
    if s.is_empty() {
        return Expr::Empty;
    }
    if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
        return Expr::StrLit(unescape_str(&s[1..s.len() - 1]));
    }
    for (tok, op) in [
        ("==", CmpOp::Eq),
        ("!=", CmpOp::Ne),
        (">=", CmpOp::Ge),
        ("<=", CmpOp::Le),
        (">", CmpOp::Gt),
        ("<", CmpOp::Lt),
    ] {
        if let Some(pos) = find_top_level(s, tok) {
            return Expr::Cmp(
                op,
                Box::new(parse_expr(&s[..pos])),
                Box::new(parse_expr(&s[pos + tok.len()..])),
            );
        }
    }
    if let Some(pos) = find_top_level_right(s, '+') {
        return Expr::Arith(
            ArithOp::Add,
            Box::new(parse_expr(&s[..pos])),
            Box::new(parse_expr(&s[pos + 1..])),
        );
    }
    if let Some(pos) = find_top_level_right(s, '-') {
        if pos > 0 {
            return Expr::Arith(
                ArithOp::Sub,
                Box::new(parse_expr(&s[..pos])),
                Box::new(parse_expr(&s[pos + 1..])),
            );
        }
    }
    for (ch, op) in [('*', ArithOp::Mul), ('/', ArithOp::Div), ('%', ArithOp::Rem)] {
        if let Some(pos) = find_top_level_right(s, ch) {
            return Expr::Arith(
                op,
                Box::new(parse_expr(&s[..pos])),
                Box::new(parse_expr(&s[pos + 1..])),
            );
        }
    }
    let parts = split_concat(s);
    if parts.len() > 1 {
        return Expr::Concat(parts.iter().map(|p| parse_expr(p)).collect());
    }
    if let Some(rest) = s.strip_prefix('$') {
        let rt = rest.trim();
        if let Ok(idx) = rt.parse::<usize>() {
            return Expr::FieldConst(idx);
        }
        return Expr::FieldDyn(Box::new(parse_expr(rest)));
    }
    if let Some(bracket) = s.find('[') {
        if s.ends_with(']') {
            let arr = s[..bracket].trim();
            if !arr.is_empty() && arr.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                return Expr::ArrayGet(
                    arr.to_string(),
                    Box::new(parse_expr(&s[bracket + 1..s.len() - 1])),
                );
            }
        }
    }
    if let Some(inner) = s.strip_prefix("length(").and_then(|x| x.strip_suffix(')')) {
        let it = inner.trim();
        return Expr::Length(if it.is_empty() { None } else { Some(Box::new(parse_expr(it))) });
    }
    if let Some(inner) = s.strip_prefix("tolower(").and_then(|x| x.strip_suffix(')')) {
        return Expr::ToLower(Box::new(parse_expr(inner)));
    }
    if let Some(inner) = s.strip_prefix("toupper(").and_then(|x| x.strip_suffix(')')) {
        return Expr::ToUpper(Box::new(parse_expr(inner)));
    }
    if let Ok(n) = s.parse::<f64>() {
        return Expr::NumLit(s.to_string(), n);
    }
    match s {
        "NR" => Expr::Var(VarKind::Nr),
        "NF" => Expr::Var(VarKind::Nf),
        "FS" => Expr::Var(VarKind::Fs),
        "OFS" => Expr::Var(VarKind::Ofs),
        _ => Expr::Var(VarKind::Named(s.to_string())),
    }
}

fn parse_stmts(body: &str) -> Vec<Stmt> {
    let mut out = Vec::new();
    for raw_stmt in split_stmts(body) {
        let stmt = raw_stmt.trim();
        if stmt.is_empty() {
            continue;
        }
        if let Some(rest) = stmt.strip_prefix("for") {
            let rest = rest.trim();
            if let Some(paren_end) = rest.find(')') {
                let header = rest[1..paren_end].trim();
                let loop_body = rest[paren_end + 1..]
                    .trim()
                    .trim_start_matches('{')
                    .trim_end_matches('}');
                if let Some((var, arr)) = header.split_once(" in ") {
                    out.push(Stmt::ForIn {
                        var: var.trim().to_string(),
                        arr: arr.trim().to_string(),
                        body: parse_stmts(loop_body),
                    });
                    continue;
                }
            }
        }
        if stmt == "print" {
            out.push(Stmt::PrintLine);
            continue;
        }
        if let Some(rest) = stmt.strip_prefix("print ").or_else(|| stmt.strip_prefix("print\t")) {
            let args = split_commas(rest).iter().map(|a| parse_expr(a)).collect();
            out.push(Stmt::Print(args));
            continue;
        }
        if let Some(rest) = stmt.strip_prefix("printf ") {
            let args = split_commas(rest);
            if !args.is_empty() {
                let fmt = parse_expr(&args[0]);
                let vals = args[1..].iter().map(|a| parse_expr(a)).collect();
                out.push(Stmt::Printf(fmt, vals));
            }
            continue;
        }
        if let Some(lhs) = stmt.strip_suffix("++") {
            out.push(Stmt::Inc(parse_lhs(lhs)));
            continue;
        }
        if let Some(lhs) = stmt.strip_suffix("--") {
            out.push(Stmt::Dec(parse_lhs(lhs)));
            continue;
        }
        if let Some(pos) = find_top_level(stmt, "+=") {
            out.push(Stmt::AddAssign(
                parse_lhs(&stmt[..pos]),
                parse_expr(&stmt[pos + 2..]),
            ));
            continue;
        }
        if let Some(pos) = find_top_level(stmt, "-=") {
            out.push(Stmt::SubAssign(
                parse_lhs(&stmt[..pos]),
                parse_expr(&stmt[pos + 2..]),
            ));
            continue;
        }
        if let Some(pos) = find_assign(stmt) {
            out.push(Stmt::Assign(
                parse_lhs(&stmt[..pos]),
                parse_expr(&stmt[pos + 1..]),
            ));
        }
    }
    out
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
        let action_src = if i < bytes.len() && bytes[i] == b'{' {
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
            let body = &src[body_start..i];
            if i < bytes.len() {
                i += 1;
            }
            body
        } else {
            "print"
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
            Pattern::Expr(parse_expr(pat_str))
        };
        rules.push(Rule { pattern, action: parse_stmts(action_src) });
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
            state.exec_stmts(&r.action, stdout);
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
                    Pattern::Expr(expr) => state.eval_truthy(expr),
                };
                if matched {
                    state.exec_stmts(&r.action, stdout);
                }
            }
        }
    }

    for r in &rules {
        if matches!(r.pattern, Pattern::End) {
            state.exec_stmts(&r.action, stdout);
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
