//! Clean POSIX/bash-subset shell interpreter for Chronolog `wasi-proc-v3`.
//!
//! Features:
//! - Single/double quotes, backslash escapes, `$VAR` / `${VAR}` / `${VAR:-default}` / `$?` / `$1..$9` / `$@`
//! - Command substitution `$(...)`, globs `*`/`?`
//! - Sequences `;` / newlines, boolean lists `&&` / `||`, pipelines `|`
//! - Redirections `>`, `>>`, `<`, `2>`, `2>>`, `2>&1`, `>&2`, `&>`
//! - Compound statements: `if ... then ... elif ... else ... fi`, `for x in ...; do ... done`,
//!   `while ... do ... done`
//! - Isolated groups and pipelines, scratch-backed `<(...)`, indexed arrays,
//!   `set -euo pipefail`, `read -r`, and EXIT/INT traps
//! - Zero-overhead in-process dispatch for `coreutils`, `chronolog`, and `git`, plus
//!   `chronolog_proc::spawn_package` for any `/pkg/<name>` Wasm tool!

mod builtins;
mod syntax;

use crate::{chronolog_cli, coreutils, git};
use chronolog_proc_sdk as sdk;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::rc::Rc;

#[derive(Clone, Debug)]
pub struct ProcessIdentity {
    pub user: String,
    pub uid: String,
    pub principal: Option<String>,
    pub kind: String,
}

impl ProcessIdentity {
    pub fn from_env(env: &BTreeMap<String, String>) -> Self {
        Self {
            user: env.get("USER").cloned().unwrap_or_else(|| "chronolog".into()),
            uid: env.get("UID").cloned().unwrap_or_else(|| "1001".into()),
            principal: env.get("CHRONOLOG_PRINCIPAL").cloned().filter(|s| !s.is_empty()),
            kind: env
                .get("CHRONOLOG_IDENTITY")
                .cloned()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "member".into()),
        }
    }
}

#[derive(Clone)]
pub struct Shell {
    pub cwd: String,
    pub env: Rc<BTreeMap<String, String>>,
    pub identity: Rc<ProcessIdentity>,
    pub pos_args: Vec<String>,
    pub functions: Rc<BTreeMap<String, Rc<[Token]>>>,
    pub local_scopes: Vec<BTreeMap<String, Option<String>>>,
    pub last_status: i32,
    pub errexit: bool,
    pub pipefail: bool,
    pub arg0: String,
    nounset: bool,
    ignore_errexit: bool,
    input_offset: usize,
    substitution_status: Option<i32>,
    exit_trap: Option<String>,
    interrupt_trap: Option<String>,
    arrays: Rc<BTreeMap<String, BTreeMap<usize, String>>>,
    dynamic_packages: Rc<BTreeMap<String, String>>,
    dynamic_packages_raw: Option<Rc<str>>,
    pub exit_requested: Option<i32>,
    pub return_requested: Option<i32>,
}

impl Shell {
    pub fn new(cwd: String, env: BTreeMap<String, String>, pos_args: Vec<String>) -> Self {
        let identity = Rc::new(ProcessIdentity::from_env(&env));
        let dynamic_packages_raw: Option<Rc<str>> = env
            .get("CHRONOLOG_PACKAGES")
            .filter(|s| !s.is_empty())
            .map(|s| Rc::from(s.as_str()));
        let dynamic_packages = Rc::new(
            dynamic_packages_raw
                .as_deref()
                .and_then(|raw| serde_json::from_str::<BTreeMap<String, String>>(raw).ok())
                .unwrap_or_default(),
        );
        Self {
            cwd,
            env: Rc::new(env),
            identity,
            pos_args,
            functions: Rc::new(BTreeMap::new()),
            local_scopes: Vec::new(),
            last_status: 0,
            errexit: false,
            pipefail: false,
            arg0: "sh".into(),
            nounset: false,
            ignore_errexit: false,
            input_offset: 0,
            substitution_status: None,
            exit_trap: None,
            interrupt_trap: None,
            arrays: Rc::new(BTreeMap::new()),
            dynamic_packages,
            dynamic_packages_raw,
            exit_requested: None,
            return_requested: None,
        }
    }

    fn subshell(&self, pos_args: Vec<String>, arg0: String) -> Self {
        Self {
            cwd: self.cwd.clone(),
            env: Rc::clone(&self.env),
            identity: Rc::clone(&self.identity),
            pos_args,
            functions: Rc::new(BTreeMap::new()),
            local_scopes: Vec::new(),
            last_status: 0,
            errexit: false,
            pipefail: false,
            arg0,
            nounset: false,
            ignore_errexit: false,
            input_offset: 0,
            substitution_status: None,
            exit_trap: None,
            interrupt_trap: None,
            arrays: Rc::new(BTreeMap::new()),
            dynamic_packages: Rc::clone(&self.dynamic_packages),
            dynamic_packages_raw: self.dynamic_packages_raw.clone(),
            exit_requested: None,
            return_requested: None,
        }
    }

    /// Child environment for `/pkg/*` invocations: keeps user shell exports while restoring
    /// immutable OS-assigned Chronolog provenance and package-map variables from startup.
    pub fn spawn_env(&self) -> BTreeMap<String, String> {
        let mut child = (*self.env).clone();
        child.insert("CHRONOLOG_IDENTITY".into(), self.identity.kind.clone());
        match self.identity.principal.as_deref() {
            Some(p) => { child.insert("CHRONOLOG_PRINCIPAL".into(), p.into()); }
            None => { child.remove("CHRONOLOG_PRINCIPAL"); }
        }
        child.remove("CHRONOLOG_ACCOUNTS");
        match self.dynamic_packages_raw.as_deref() {
            Some(p) => { child.insert("CHRONOLOG_PACKAGES".into(), p.into()); }
            None => { child.remove("CHRONOLOG_PACKAGES"); }
        }
        child
    }

    pub fn eval(&mut self, script: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let tokens = tokenize(script);
        if tokens.contains(&Token::Invalid) {
            let _ = writeln!(stderr, "sh: invalid syntax");
            self.exit_requested = Some(2);
            return 2;
        }
        let mut pos = 0;
        let rc = self.exec_list(&tokens, &mut pos, &[], stdin, stdout, stderr);
        self.exit_requested.unwrap_or(rc)
    }

    fn exec_list(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stop_words: &[&str],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let mut status = self.last_status;
        while *pos < tokens.len() && self.exit_requested.is_none() && self.return_requested.is_none() {
            while *pos < tokens.len() && matches!(tokens[*pos], Token::Semi | Token::Newline) {
                *pos += 1;
            }
            if *pos >= tokens.len() {
                break;
            }
            if matches!(tokens[*pos], Token::DoubleSemi) {
                break;
            }
            if let Token::Word(w) = &tokens[*pos] {
                if stop_words.contains(&w.as_str()) {
                    break;
                }
            }
            status = self.exec_and_or(tokens, pos, stdin, stdout, stderr);
            self.last_status = status;
        }
        status
    }

    fn exec_and_or(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        // Check for shell function definition: `name() { ...; }` or `function name { ...; }`
        if let Some(Token::Word(w)) = tokens.get(*pos) {
            if w == "function" {
                if let Some(Token::Word(raw_name)) = tokens.get(*pos + 1) {
                    let fn_name = raw_name.trim_end_matches("()").to_string();
                    *pos += 2;
                    skip_newlines(tokens, pos);
                    if let Some(body) = parse_brace_body(tokens, pos) {
                        Rc::make_mut(&mut self.functions).insert(fn_name, Rc::from(body));
                        return 0;
                    }
                }
            } else if w.strip_suffix("()").is_some_and(builtins::identifier) {
                let fn_name = w[..w.len() - 2].to_string();
                *pos += 1;
                skip_newlines(tokens, pos);
                if let Some(body) = parse_brace_body(tokens, pos) {
                    Rc::make_mut(&mut self.functions).insert(fn_name, Rc::from(body));
                    return 0;
                }
            }
        }

        let mut status = self.last_status;
        let mut run = true;
        loop {
            let negate = matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "!");
            if negate { *pos += 1; }
            let stages = syntax::stages(tokens, pos);
            if stages.iter().any(|s| s.is_empty()) {
                let _ = writeln!(stderr, "sh: missing pipeline command");
                self.exit_requested = Some(2);
                return 2;
            }
            let op = tokens.get(*pos);
            let tested = negate || matches!(op, Some(Token::AndIf | Token::OrIf));
            if run {
                // A tested function/group ignores -e throughout its body. A
                // skipped final command must never turn an earlier test fatal.
                let outer = self.ignore_errexit;
                self.ignore_errexit |= tested;
                status = self.exec_pipeline(&stages, stdin, stdout, stderr);
                self.ignore_errexit = outer;
                if negate { status = i32::from(status == 0); }
                self.last_status = status;
                if !tested && !outer && self.errexit && status != 0 {
                    self.exit_requested.get_or_insert(status);
                }
            }
            if self.exit_requested.is_some() || self.return_requested.is_some() { break; }
            run = match op {
                Some(Token::AndIf) => status == 0,
                Some(Token::OrIf) => status != 0,
                _ => break,
            };
            *pos += 1;
            skip_newlines(tokens, pos);
        }
        status
    }

    fn exec_pipeline(
        &mut self,
        stages: &[&[Token]],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        if stages.len() == 1 {
            return self.exec_simple(stages[0], stdin, stdout, stderr);
        }
        let mut buf_a: Vec<u8> = Vec::new();
        let mut buf_b: Vec<u8> = Vec::new();
        let mut use_a = false;
        let mut result = 0;
        for (idx, stage) in stages.iter().enumerate() {
            let mut child = self.child();
            if idx != 0 { child.input_offset = 0; }
            let last = idx + 1 == stages.len();
            child.ignore_errexit |= !last;
            let rc = if idx == 0 {
                if last {
                    let rc = child.exec_simple(stage, stdin, stdout, stderr);
                    child.finish(rc, stdin, stdout, stderr)
                } else {
                    buf_a.clear();
                    let rc = child.exec_simple(stage, stdin, &mut buf_a, stderr);
                    child.finish(rc, stdin, &mut buf_a, stderr)
                }
            } else if last {
                let cur_in: &[u8] = if use_a { &buf_a } else { &buf_b };
                let rc = child.exec_simple(stage, cur_in, stdout, stderr);
                child.finish(rc, cur_in, stdout, stderr)
            } else if use_a {
                buf_b.clear();
                let rc = child.exec_simple(stage, &buf_a, &mut buf_b, stderr);
                child.finish(rc, &buf_a, &mut buf_b, stderr)
            } else {
                buf_a.clear();
                let rc = child.exec_simple(stage, &buf_b, &mut buf_a, stderr);
                child.finish(rc, &buf_b, &mut buf_a, stderr)
            };
            if idx == 0 { self.input_offset = child.input_offset; }
            if !self.pipefail || rc != 0 { result = rc; }
            use_a = if idx == 0 { true } else { !use_a };
        }
        result
    }

    fn exec_if(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        *pos += 1; // consume "if"
        let saved_ignore = self.ignore_errexit;
        let mut executed = false;
        let mut result = 0;

        loop {
            self.ignore_errexit = true;
            let cond = if executed {
                skip_compound_body(tokens, pos, &["then"]);
                1
            } else {
                self.exec_list(tokens, pos, &["then"], stdin, stdout, stderr)
            };
            self.ignore_errexit = saved_ignore;
            if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "then") {
                *pos += 1;
            }
            if !executed && cond == 0 {
                result = self.exec_list(tokens, pos, &["elif", "else", "fi"], stdin, stdout, stderr);
                executed = true;
            } else {
                skip_compound_body(tokens, pos, &["elif", "else", "fi"]);
            }
            match tokens.get(*pos) {
                Some(Token::Word(w)) if w == "elif" => {
                    *pos += 1;
                    continue;
                }
                Some(Token::Word(w)) if w == "else" => {
                    *pos += 1;
                    if !executed {
                        result = self.exec_list(tokens, pos, &["fi"], stdin, stdout, stderr);
                    } else {
                        skip_compound_body(tokens, pos, &["fi"]);
                    }
                    if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "fi") {
                        *pos += 1;
                    }
                    break;
                }
                Some(Token::Word(w)) if w == "fi" => {
                    *pos += 1;
                    break;
                }
                _ => break,
            }
        }
        result
    }

    fn exec_for(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        *pos += 1; // consume "for"
        let var_name = match tokens.get(*pos) {
            Some(Token::Word(w)) => {
                *pos += 1;
                w.clone()
            }
            _ => return 2,
        };
        skip_newlines(tokens, pos);
        let mut raw_items = Vec::new();
        if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "in") {
            *pos += 1;
            while *pos < tokens.len() {
                match &tokens[*pos] {
                    Token::Semi | Token::Newline => {
                        *pos += 1;
                        break;
                    }
                    Token::Word(w) if w == "do" => break,
                    Token::Word(w) => {
                        raw_items.push(w.clone());
                        *pos += 1;
                    }
                    _ => *pos += 1,
                }
            }
        }
        skip_newlines(tokens, pos);
        if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "do") {
            *pos += 1;
        }
        let body_start = *pos;
        skip_compound_body(tokens, pos, &["done"]);
        let body_end = *pos;
        if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "done") {
            *pos += 1;
        }

        let mut items = Vec::new();
        for w in raw_items {
            self.expand_word_into(&w, stdin, stderr, &mut items);
        }

        let mut rc = 0;
        let body_slice = &tokens[body_start..body_end];
        for item in items {
            if self.exit_requested.is_some() || self.return_requested.is_some() {
                break;
            }
            Rc::make_mut(&mut self.env).insert(var_name.clone(), item);
            let mut bpos = 0;
            rc = self.exec_list(body_slice, &mut bpos, &[], stdin, stdout, stderr);
        }
        rc
    }

    fn exec_while(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        *pos += 1; // consume "while"
        let cond_start = *pos;
        skip_compound_body(tokens, pos, &["do"]);
        let cond_end = *pos;
        if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "do") {
            *pos += 1;
        }
        let body_start = *pos;
        skip_compound_body(tokens, pos, &["done"]);
        let body_end = *pos;
        if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "done") {
            *pos += 1;
        }

        let cond_slice = &tokens[cond_start..cond_end];
        let body_slice = &tokens[body_start..body_end];
        let mut rc = 0;
        let mut iters = 0;
        let saved_ignore = self.ignore_errexit;
        while self.exit_requested.is_none() && self.return_requested.is_none() && iters < 10_000 {
            iters += 1;
            self.ignore_errexit = true;
            let mut cpos = 0;
            let c = self.exec_list(cond_slice, &mut cpos, &[], stdin, stdout, stderr);
            self.ignore_errexit = saved_ignore;
            if c != 0 {
                break;
            }
            let mut bpos = 0;
            rc = self.exec_list(body_slice, &mut bpos, &[], stdin, stdout, stderr);
        }
        rc
    }

    fn exec_case(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        *pos += 1; // consume "case"
        let subject_raw = match tokens.get(*pos) {
            Some(Token::Word(w)) => {
                *pos += 1;
                w.clone()
            }
            _ => return 2,
        };
        let subject = self.expand_single(&subject_raw, stdin, stderr);
        skip_newlines(tokens, pos);
        if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "in") {
            *pos += 1;
        }
        let mut matched_rc = 0;
        let mut did_match = false;
        while *pos < tokens.len() {
            skip_newlines(tokens, pos);
            if matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "esac") {
                *pos += 1;
                break;
            }
            // Parse pattern list: pat1 | pat2 )
            let mut patterns: Vec<String> = Vec::new();
            while *pos < tokens.len() {
                match &tokens[*pos] {
                    Token::Pipe => {
                        *pos += 1;
                    }
                    Token::Word(w) if w == "esac" => break,
                    Token::Word(w) => {
                        *pos += 1;
                        let cleaned = w.trim_start_matches('(');
                        if let Some(stripped) = cleaned.strip_suffix(')') {
                            if !stripped.is_empty() {
                                patterns.push(self.expand_single(stripped, stdin, stderr));
                            }
                            break;
                        } else {
                            patterns.push(self.expand_single(cleaned, stdin, stderr));
                        }
                    }
                    _ => {
                        *pos += 1;
                    }
                }
            }
            if !did_match && patterns.iter().any(|p| coreutils::glob_match(p, &subject)) {
                did_match = true;
                matched_rc = self.exec_list(tokens, pos, &["esac"], stdin, stdout, stderr);
                if matches!(tokens.get(*pos), Some(Token::DoubleSemi)) {
                    *pos += 1;
                }
            } else {
                // Skip arm body until `;;` or `esac`
                let mut depth = 0usize;
                while *pos < tokens.len() {
                    if depth == 0 && matches!(tokens[*pos], Token::DoubleSemi) {
                        *pos += 1;
                        break;
                    }
                    if let Token::Word(w) = &tokens[*pos] {
                        if depth == 0 && w == "esac" {
                            break;
                        }
                        if w == "case" { depth += 1; }
                        else if w == "esac" { depth = depth.saturating_sub(1); }
                    }
                    *pos += 1;
                }
            }
        }
        matched_rc
    }

    fn exec_simple(
        &mut self,
        stage: &[Token],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let compound = syntax::compound_len(stage);
        let (block, tail) = stage.split_at(compound);
        let mut process_files = syntax::ProcessFiles::default();
        let mut stage = Cow::Borrowed(tail);
        if tail.iter().any(|t| matches!(t, Token::Process(_))) {
            if let Err(e) = process_files.prepare(self, stage.to_mut(), stdin, stderr) {
                let _ = writeln!(stderr, "sh: process substitution: {e}");
                return 1;
            }
        }
        let mut group = None;
        self.substitution_status = None;
        // Parse redirections and words
        let mut raw_words: Vec<&str> = Vec::new();
        let mut redir_in: Option<String> = None;
        let mut heredoc_in: Option<(&str, bool)> = None;
        let mut redir_out: Option<(String, bool)> = None;
        let mut redir_err: Option<(String, bool)> = None;
        let mut err_to_out = false;
        let mut out_to_err = false;

        let mut i = 0;
        while i < stage.len() {
            match &stage[i] {
                Token::RedirOut => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_out = Some((self.expand_single(w, stdin, stderr), false));
                        i += 2;
                        continue;
                    }
                }
                Token::RedirAppend => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_out = Some((self.expand_single(w, stdin, stderr), true));
                        i += 2;
                        continue;
                    }
                }
                Token::RedirIn => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_in = Some(self.expand_single(w, stdin, stderr));
                        i += 2;
                        continue;
                    }
                }
                Token::RedirErr => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_err = Some((self.expand_single(w, stdin, stderr), false));
                        i += 2;
                        continue;
                    }
                }
                Token::RedirErrAppend => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_err = Some((self.expand_single(w, stdin, stderr), true));
                        i += 2;
                        continue;
                    }
                }
                Token::RedirBoth => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_out = Some((self.expand_single(w, stdin, stderr), false));
                        err_to_out = true;
                        i += 2;
                        continue;
                    }
                }
                Token::RedirBothAppend => {
                    if let Some(Token::Word(w)) = stage.get(i + 1) {
                        redir_out = Some((self.expand_single(w, stdin, stderr), true));
                        err_to_out = true;
                        i += 2;
                        continue;
                    }
                }
                Token::ErrToOut => {
                    err_to_out = true;
                    i += 1;
                    continue;
                }
                Token::OutToErr => {
                    out_to_err = true;
                    i += 1;
                    continue;
                }
                Token::Heredoc { body, expand } => {
                    heredoc_in = Some((body.as_str(), *expand));
                    i += 1;
                    continue;
                }
                Token::Word(w) => raw_words.push(w.as_str()),
                Token::Group(script) if group.is_none() => group = Some(script.as_str()),
                _ => {
                    let _ = writeln!(stderr, "sh: invalid syntax");
                    return 2;
                }
            }
            i += 1;
        }

        let grouped = group.is_some() || !block.is_empty();
        if grouped && !raw_words.is_empty() { return 2; }
        if raw_words.len() == 1 {
            if let Some(rc) = self.array_assign(raw_words[0], stdin, stderr) { return rc; }
        }

        // Split leading VAR=VAL assignments
        let mut assigns: Vec<(String, String)> = Vec::new();
        let mut cmd_start = 0;
        while cmd_start < raw_words.len() {
            if let Some((k, v)) = split_assignment(raw_words[cmd_start]) {
                let expanded_v = self.expand_single(v, stdin, stderr);
                assigns.push((k.to_string(), expanded_v));
                cmd_start += 1;
            } else {
                break;
            }
        }

        // Pure variable assignment (no command)
        if !grouped && cmd_start >= raw_words.len() {
            if let Some(code) = self.exit_requested { return code; }
            for (k, v) in assigns {
                if self.arrays.contains_key(&k) {
                    Rc::make_mut(&mut self.arrays).get_mut(&k).unwrap().insert(0, v);
                } else {
                    Rc::make_mut(&mut self.env).insert(k, v);
                }
            }
            return self.substitution_status.take().unwrap_or(0);
        }

        // Expand command & arguments
        let mut argv: Vec<String> = Vec::with_capacity(raw_words.len() - cmd_start);
        for &w in &raw_words[cmd_start..] {
            self.expand_word_into(w, stdin, stderr, &mut argv);
        }
        if let Some(code) = self.exit_requested { return code; }
        if argv.is_empty() && !grouped {
            return 0;
        }

        // Prepare input/output buffers according to redirections
        let redirected = heredoc_in.is_some() || redir_in.is_some();
        let effective_in = if let Some((body, expand)) = heredoc_in {
            if expand {
                Cow::Owned(self.expand_heredoc(body, stdin, stderr).into_bytes())
            } else {
                Cow::Borrowed(body.as_bytes())
            }
        } else if let Some(ref in_file) = redir_in {
            if in_file == "/dev/null" {
                Cow::Borrowed(&[][..])
            } else {
                let abs = coreutils::resolve_path(&self.cwd, in_file);
                if let Some(v) = coreutils::read_virtual_file(&abs, &self.cwd, &self.env, &self.identity) {
                    Cow::Owned(v)
                } else {
                    match fs::read(&abs) {
                        Ok(b) => Cow::Owned(b),
                        Err(e) => {
                            let _ = writeln!(stderr, "sh: {in_file}: {e}");
                            return 1;
                        }
                    }
                }
            }
        } else {
            Cow::Borrowed(stdin)
        };

        let mut local_out = Vec::new();
        let mut local_err = Vec::new();

        // Temporarily apply prefix env assignments
        let mut saved_env: Vec<(String, Option<String>)> = Vec::new();
        if !assigns.is_empty() {
            let env_mut = Rc::make_mut(&mut self.env);
            for (k, v) in &assigns {
                saved_env.push((k.clone(), env_mut.insert(k.clone(), v.clone())));
            }
        }

        // Most commands can append directly to the next pipeline buffer.
        // Only isolate outputs that will be redirected or combined.
        let direct = redir_out.is_none() && redir_err.is_none() && !out_to_err && !err_to_out;
        let offset = self.input_offset;
        if redirected { self.input_offset = 0; }
        let out = if direct { &mut *stdout } else { &mut local_out };
        let err = if direct { &mut *stderr } else { &mut local_err };
        let rc = if let Some(code) = self.exit_requested {
            code
        } else if let Some(script) = group {
            let mut child = self.child();
            let rc = child.run_script(script, &effective_in, out, err);
            self.input_offset = child.input_offset;
            rc
        } else if let Some(Token::Word(w)) = block.first() {
            let mut pos = 0;
            match w.as_str() {
                "if" => self.exec_if(block, &mut pos, &effective_in, out, err),
                "for" => self.exec_for(block, &mut pos, &effective_in, out, err),
                "while" => self.exec_while(block, &mut pos, &effective_in, out, err),
                "case" => self.exec_case(block, &mut pos, &effective_in, out, err),
                "{" => match parse_brace_body(block, &mut pos) {
                    Some(body) => self.exec_list(&body, &mut 0, &[], &effective_in, out, err),
                    None => 2,
                },
                _ => 2,
            }
        } else {
            self.dispatch(&argv[0], &argv[1..], &effective_in, out, err)
        };
        if redirected { self.input_offset = offset; }

        // Restore prefix env assignments
        if !saved_env.is_empty() {
            let env_mut = Rc::make_mut(&mut self.env);
            for (k, prev) in saved_env {
                match prev {
                    Some(old) => { env_mut.insert(k, old); }
                    None => { env_mut.remove(&k); }
                }
            }
        }

        if direct { return rc; }

        // Route stdout/stderr according to redirections
        if err_to_out {
            local_out.extend_from_slice(&local_err);
            local_err.clear();
        }
        if out_to_err {
            local_err.extend_from_slice(&local_out);
            local_out.clear();
        }

        if let Some((path, append)) = redir_out {
            if path != "/dev/null" {
                let abs = coreutils::resolve_path(&self.cwd, &path);
                let write_res = if append {
                    fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&abs)
                        .and_then(|mut f| f.write_all(&local_out))
                } else {
                    fs::write(&abs, &local_out)
                };
                if let Err(e) = write_res {
                    let _ = writeln!(stderr, "sh: {path}: {e}");
                    return 1;
                }
            }
        } else {
            stdout.extend_from_slice(&local_out);
        }

        if let Some((path, append)) = redir_err {
            if path != "/dev/null" {
                let abs = coreutils::resolve_path(&self.cwd, &path);
                let write_res = if append {
                    fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&abs)
                        .and_then(|mut f| f.write_all(&local_err))
                } else {
                    fs::write(&abs, &local_err)
                };
                if let Err(e) = write_res {
                    let _ = writeln!(stderr, "sh: {path}: {e}");
                    return 1;
                }
            }
        } else {
            stderr.extend_from_slice(&local_err);
        }

        rc
    }

    pub fn dispatch(
        &mut self,
        cmd: &str,
        args: &[String],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        // 1. Shell builtins
        match cmd {
            "cd" => {
                let explicit = args.first().map(String::as_str);
                let target = explicit
                    .or_else(|| self.env.get("HOME").map(String::as_str))
                    .unwrap_or("/mnt");
                let abs = coreutils::resolve_path(&self.cwd, target);
                let ok = match fs::metadata(&abs) {
                    Ok(md) if md.is_dir() => true,
                    Err(_) if explicit.is_none() && abs.starts_with("/mnt/home/") => {
                        fs::create_dir_all(&abs).is_ok()
                    }
                    _ => false,
                };
                if ok {
                    self.cwd = abs.clone();
                    Rc::make_mut(&mut self.env).insert("PWD".to_string(), abs);
                    return 0;
                }
                let _ = writeln!(stderr, "cd: {target}: No such directory");
                return 1;
            }
            "source" | "." => {
                let Some(file) = args.first() else {
                    let _ = writeln!(stderr, "sh: {cmd}: filename argument required");
                    return 2;
                };
                let abs = coreutils::resolve_path(&self.cwd, file);
                let Ok(script) = fs::read_to_string(&abs) else {
                    let _ = writeln!(stderr, "sh: {file}: No such file or directory");
                    return 1;
                };
                let saved_args = if args.len() > 1 {
                    Some(std::mem::replace(&mut self.pos_args, args[1..].to_vec()))
                } else {
                    None
                };
                let rc = self.eval(&script, stdin, stdout, stderr);
                if let Some(prev) = saved_args {
                    self.pos_args = prev;
                }
                return rc;
            }
            "shift" => {
                let n = args
                    .first()
                    .and_then(|a| a.parse::<usize>().ok())
                    .unwrap_or(1);
                if n > self.pos_args.len() {
                    return 1;
                }
                self.pos_args.drain(..n);
                return 0;
            }
            "export" => {
                for a in args {
                    if let Some((k, v)) = a.split_once('=') {
                        Rc::make_mut(&mut self.env).insert(k.to_string(), v.to_string());
                    }
                }
                return 0;
            }
            "unset" => {
                for a in args {
                    if let Some((name, Some(index))) = a.strip_suffix(']').and_then(|s| s.split_once('[')).map(|(name, i)| (name, i.parse::<usize>().ok())) {
                        if self.arrays.contains_key(name) {
                            if let Some(items) = Rc::make_mut(&mut self.arrays).get_mut(name) {
                                items.remove(&index);
                            }
                        }
                    } else {
                        if self.env.contains_key(a) {
                            Rc::make_mut(&mut self.env).remove(a);
                        }
                        if self.arrays.contains_key(a) {
                            Rc::make_mut(&mut self.arrays).remove(a);
                        }
                    }
                }
                return 0;
            }
            "set" => return self.options(args, stderr),
            "read" => return self.read_line(args, stdin, stderr),
            "trap" => return self.trap(args, stdout, stderr),
            "kill" => return self.interrupt(args, stdin, stdout, stderr),
            "eval" => {
                let code_str = args.join(" ");
                return self.eval(&code_str, stdin, stdout, stderr);
            }
            "return" => {
                let code = args.first().and_then(|s| s.parse::<i32>().ok()).unwrap_or(self.last_status);
                self.return_requested = Some(code);
                return code;
            }
            "local" => {
                for a in args {
                    if let Some((k, v)) = a.split_once('=') {
                        let prev = Rc::make_mut(&mut self.env).insert(k.to_string(), v.to_string());
                        if let Some(scope) = self.local_scopes.last_mut() {
                            scope.entry(k.to_string()).or_insert(prev);
                        }
                    } else if let Some(scope) = self.local_scopes.last_mut() {
                        let prev = self.env.get(a).cloned();
                        scope.entry(a.clone()).or_insert(prev);
                    }
                }
                return 0;
            }
            "xargs" => {
                return self.builtin_xargs(args, stdin, stdout, stderr);
            }
            "exit" => {
                let code = args.first().and_then(|s| s.parse::<i32>().ok()).unwrap_or(self.last_status);
                self.exit_requested = Some(code);
                return code;
            }
            "sh" | "bash" => {
                if args.first().map(String::as_str) == Some("-c") && args.len() >= 2 {
                    let arg0 = args.get(2).cloned().unwrap_or_else(|| cmd.into());
                    let mut sub = self.subshell(args.get(3..).unwrap_or_default().to_vec(), arg0);
                    return sub.run_script(&args[1], &stdin[self.input_offset..], stdout, stderr);
                }
                if let Some(script_path) = args.first() {
                    let abs = coreutils::resolve_path(&self.cwd, script_path);
                    match fs::read_to_string(&abs) {
                        Ok(src) => {
                            let mut sub = self.subshell(args[1..].to_vec(), script_path.clone());
                            return sub.run_script(&src, &stdin[self.input_offset..], stdout, stderr);
                        }
                        Err(e) => {
                            let _ = writeln!(stderr, "sh: {script_path}: {e}");
                            return 127;
                        }
                    }
                }
                return 0;
            }
            _ => {}
        }

        // 1b. User-defined shell functions
        if let Some(fn_body) = self.functions.get(cmd).cloned() {
            let saved_args = std::mem::replace(&mut self.pos_args, args.to_vec());
            let saved_ret = self.return_requested.take();
            self.local_scopes.push(BTreeMap::new());
            let mut fp = 0;
            let rc = self.exec_list(&fn_body, &mut fp, &[], stdin, stdout, stderr);
            let final_rc = self.return_requested.take().unwrap_or(rc);
            if let Some(scope) = self.local_scopes.pop() {
                if !scope.is_empty() {
                    let env_mut = Rc::make_mut(&mut self.env);
                    for (k, prev) in scope {
                        match prev {
                            Some(v) => { env_mut.insert(k, v); }
                            None => { env_mut.remove(&k); }
                        }
                    }
                }
            }
            self.pos_args = saved_args;
            self.return_requested = saved_ret;
            return final_rc;
        }

        let stdin = stdin.get(self.input_offset..).unwrap_or_default();
        // 2. Native Chronolog CLI & CAS-native Git
        if cmd == "chronolog" {
            return chronolog_cli::run(args, &self.cwd, &self.env, &self.identity, stdin, stdout, stderr);
        }
        if cmd == "sudo" || cmd == "pkg" {
            let mut argv = Vec::with_capacity(args.len() + 1);
            argv.push(cmd.to_string());
            argv.extend_from_slice(args);
            return chronolog_cli::run(&argv, &self.cwd, &self.env, &self.identity, stdin, stdout, stderr);
        }
        if cmd == "git" {
            // External HTTPS `git clone/fetch/push/ls-remote https://...` runs directly via the
            // native Rust WASI `chronolog-tools` binary over `/dev/chronolog` HTTP receipts.
            let sub = args.first().map(String::as_str).unwrap_or("");
            if matches!(sub, "clone" | "fetch" | "push" | "ls-remote")
                && args.iter().skip(1).any(|a| a.starts_with("https://") || a.starts_with("http://"))
            {
                let mut tool_args = Vec::with_capacity(args.len() + 2);
                tool_args.push("chronolog-tools".to_string());
                tool_args.push("git-https".to_string());
                tool_args.extend_from_slice(args);
                let tool_env = self.spawn_env();
                if let Ok(res) = sdk::spawn_package("chronolog-tools", &tool_args, &tool_env, &self.cwd, stdin) {
                    return finished(cmd, res, stdout, stderr);
                }
            }
            return git::run(args, &self.cwd, &self.env, stdin, stdout, stderr);
        }

        // 2a. A path names a Wasm program file (`./hello` after `cc hello.c -o hello`,
        // `/mnt/shared/bin/tool`): run that file, as POSIX shells do for a command with a slash.
        // `/pkg/<name>` stays the package's command.
        let package_path = cmd.strip_prefix("/pkg/").is_some_and(|n| !n.is_empty() && !n.contains('/'));
        if cmd.contains('/') && !package_path {
            let path = coreutils::resolve_path(&self.cwd, cmd);
            let mut full_args = Vec::with_capacity(args.len() + 1);
            full_args.push(cmd.to_string());
            full_args.extend_from_slice(args);
            let child_env = self.spawn_env();
            return match sdk::spawn_path(&path, &full_args, &child_env, &self.cwd, stdin) {
                Ok(res) => finished(cmd, res, stdout, stderr),
                Err(code) if code == format!("errno:{}", sdk::ERRNO_NOENT) => {
                    let _ = writeln!(stderr, "sh: {cmd}: No such file or directory");
                    127
                }
                Err(code) if code == format!("errno:{}", sdk::ERRNO_NOEXEC) || code == format!("errno:{}", sdk::ERRNO_ACCES) => {
                    let _ = writeln!(stderr, "sh: {cmd}: cannot execute: not a Wasm program");
                    126
                }
                Err(code) => {
                    let _ = writeln!(stderr, "sh: {cmd}: {code}");
                    126
                }
            };
        }

        // 2b. Explicitly installed `/pkg/<name>` (cached from `CHRONOLOG_PACKAGES` or `/pkg/...` path)
        // overrides lightweight built-in coreutils stubs (e.g. real `jaq` overrides built-in `jq`).
        let pkg_name = cmd.strip_prefix("/pkg/").unwrap_or(cmd);
        let dynamic_ref = self.dynamic_packages.get(pkg_name).cloned();
        if cmd.starts_with("/pkg/") || dynamic_ref.is_some() {
            let mut full_args = Vec::with_capacity(args.len() + 1);
            full_args.push(pkg_name.to_string());
            full_args.extend_from_slice(args);
            let child_env = self.spawn_env();
            let spawn_res = if let Some(prog_ref) = dynamic_ref {
                sdk::spawn_program(&prog_ref, &full_args, &child_env, &self.cwd, stdin)
            } else {
                sdk::spawn_package(pkg_name, &full_args, &child_env, &self.cwd, stdin)
            };
            return match spawn_res {
                Ok(res) => finished(cmd, res, stdout, stderr),
                Err(code) if code == "proc:unknown_package" => {
                    let _ = writeln!(stderr, "sh: {cmd}: command not found");
                    127
                }
                Err(code) => {
                    let _ = writeln!(stderr, "sh: {cmd}: {code}");
                    126
                }
            };
        }

        if cmd == "timeout" {
            let mut idx = 0;
            while idx < args.len() && args[idx].starts_with('-') {
                let flag = &args[idx];
                idx += 1;
                if matches!(flag.as_str(), "-s" | "--signal" | "-k" | "--kill-after") && idx < args.len() {
                    idx += 1;
                }
            }
            if idx + 1 >= args.len() {
                let _ = writeln!(stderr, "timeout: missing operand");
                return 125;
            }
            // Skip duration token (fuel budget enforces deterministic execution time limits)
            idx += 1;
            return self.dispatch(&args[idx], &args[idx + 1..], stdin, stdout, stderr);
        }

        // 3. In-process POSIX coreutils
        if let Some(rc) = coreutils::try_run(cmd, args, &self.cwd, &self.env, &self.identity, stdin, stdout, stderr) {
            return rc;
        }

        // 4. Static descriptor `/pkg/<name>` fallback via `chronolog_proc::spawn`
        let mut full_args = Vec::with_capacity(args.len() + 1);
        full_args.push(pkg_name.to_string());
        full_args.extend_from_slice(args);
        match sdk::spawn_package(pkg_name, &full_args, &self.env, &self.cwd, stdin) {
            Ok(res) => finished(cmd, res, stdout, stderr),
            Err(code) if code == "proc:unknown_package" => {
                // Directly-compiled Rust WASI multicall binary (/pkg/chronolog-tools)
                if matches!(pkg_name, "npm" | "npx" | "curl" | "wget" | "make" | "unzip" | "zip") {
                    let mut tool_args = Vec::with_capacity(args.len() + 1);
                    tool_args.push(pkg_name.to_string());
                    tool_args.extend_from_slice(args);
                    let tool_env = self.spawn_env();
                    if let Ok(res) = sdk::spawn_package("chronolog-tools", &tool_args, &tool_env, &self.cwd, stdin) {
                        return finished(cmd, res, stdout, stderr);
                    }
                }
                // Python-hosted drivers that must execute inside CPython (pip, pytest)
                let py_driver: Option<&str> = match pkg_name {
                    "pip" | "pip3" => Some("pip"),
                    "pytest" => Some("chronolog_pytest"),
                    _ => None,
                };
                if let Some(module) = py_driver {
                    let mut py_args = Vec::with_capacity(args.len() + 3);
                    py_args.push("/pkg/python3/bin/python3.wasm".to_string());
                    py_args.push("-m".to_string());
                    py_args.push(module.to_string());
                    py_args.extend_from_slice(args);
                    let py_env = self.spawn_env();
                    if let Ok(res) = sdk::spawn_package("python3", &py_args, &py_env, &self.cwd, stdin) {
                        return finished(cmd, res, stdout, stderr);
                    }
                }
                let _ = writeln!(stderr, "sh: {cmd}: command not found");
                127
            }
            Err(code) => {
                let _ = writeln!(stderr, "sh: {cmd}: {code}");
                126
            }
        }
    }

    fn expand_single(&mut self, raw: &str, stdin: &[u8], stderr: &mut Vec<u8>) -> String {
        let bytes = raw.as_bytes();
        if !bytes.iter().any(|&b| matches!(b, b'\'' | b'"' | b'\\' | b'$')) {
            return raw.to_string();
        }
        let mut out = String::with_capacity(raw.len());
        let mut i = 0;
        let mut in_single = false;
        let mut in_double = false;
        while i < bytes.len() && self.exit_requested.is_none() {
            let b = bytes[i];
            if b == b'\'' && !in_double {
                in_single = !in_single;
                i += 1;
            } else if b == b'"' && !in_single {
                in_double = !in_double;
                i += 1;
            } else if b == b'\\' && !in_single && i + 1 < bytes.len() {
                let next = raw[i + 1..].chars().next().unwrap();
                if in_double && !matches!(next, '"' | '\\' | '$' | '`' | '\n') {
                    out.push('\\');
                }
                out.push(next);
                i += 1 + next.len_utf8();
            } else if b == b'$' && !in_single {
                if i + 2 < bytes.len() && bytes[i + 1] == b'(' && bytes[i + 2] == b'(' {
                    // Arithmetic expansion $((...))
                    let mut depth = 1;
                    let mut j = i + 3;
                    while j + 1 < bytes.len() && depth > 0 {
                        if bytes[j] == b'(' && bytes[j + 1] == b'(' {
                            depth += 1;
                            j += 2;
                            continue;
                        }
                        if bytes[j] == b')' && bytes[j + 1] == b')' {
                            depth -= 1;
                            if depth == 0 { break; }
                            j += 2;
                            continue;
                        }
                        j += 1;
                    }
                    let expr = &raw[i + 3..j];
                    let val = eval_arith(expr, |name| self.lookup_var(name));
                    out.push_str(&val.to_string());
                    i = (j + 2).min(bytes.len());
                } else if i + 1 < bytes.len() && bytes[i + 1] == b'(' {
                    // Command substitution $(...)
                    let Some(end) = syntax::close_paren(&bytes[i + 1..], 0) else {
                        self.exit_requested = Some(2);
                        return out;
                    };
                    let inner = &raw[i + 2..i + 1 + end];
                    let mut sub = self.child();
                    let mut sub_out = Vec::new();
                    self.substitution_status = Some(sub.run_script(inner, stdin, &mut sub_out, stderr));
                    let s = String::from_utf8_lossy(&sub_out);
                    out.push_str(s.trim_end_matches(&['\n', '\r'][..]));
                    i = (i + 2 + end).min(bytes.len());
                } else if i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                    let mut j = i + 2;
                    while j < bytes.len() && bytes[j] != b'}' {
                        j += 1;
                    }
                    let expr = &raw[i + 2..j];
                    let val = self.parameter(expr, stdin, stderr);
                    out.push_str(&val);
                    i = if j < bytes.len() { j + 1 } else { j };
                } else if i + 1 < bytes.len() {
                    let next = bytes[i + 1];
                    if next == b'?' {
                        out.push_str(&self.last_status.to_string());
                        i += 2;
                    } else if next == b'#' {
                        out.push_str(&self.pos_args.len().to_string());
                        i += 2;
                    } else if next == b'@' || next == b'*' {
                        out.push_str(&self.pos_args.join(" "));
                        i += 2;
                    } else if next.is_ascii_digit() || next == b'$' {
                        out.push_str(&self.parameter(&raw[i + 1..i + 2], stdin, stderr));
                        i += 2;
                    } else if next.is_ascii_alphabetic() || next == b'_' {
                        let mut j = i + 1;
                        while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                            j += 1;
                        }
                        out.push_str(&self.parameter(&raw[i + 1..j], stdin, stderr));
                        i = j;
                    } else {
                        out.push('$');
                        i += 1;
                    }
                } else {
                    out.push('$');
                    i += 1;
                }
            } else {
                let start = i;
                i += 1;
                while i < bytes.len() && !matches!(bytes[i], b'\'' | b'"' | b'\\' | b'$') {
                    i += 1;
                }
                out.push_str(&raw[start..i]);
            }
        }
        out
    }

    fn expand_word_into(&mut self, raw: &str, stdin: &[u8], stderr: &mut Vec<u8>, out: &mut Vec<String>) {
        let quoted = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(raw);
        if matches!(quoted, "$@" | "${@}") {
            out.extend(self.pos_args.iter().cloned());
            return;
        }
        if let Some(name) = quoted.strip_prefix("${").and_then(|s| s.strip_suffix("[@]}")).filter(|s| builtins::identifier(s)) {
            if let Some(array) = self.arrays.get(name) {
                out.extend(array.values().cloned());
            } else if let Some(val) = self.env.get(name) {
                out.push(val.clone());
            }
            return;
        }
        let was_quoted = raw.as_bytes().iter().any(|&b| b == b'\'' || b == b'"');
        let expanded = self.expand_single(raw, stdin, stderr);
        if !was_quoted && expanded.as_bytes().iter().any(|&b| b == b'*' || b == b'?') {
            let matches = expand_glob(&self.cwd, &expanded);
            if !matches.is_empty() {
                out.extend(matches);
                return;
            }
        }
        out.push(expanded);
    }

    fn expand_word(&mut self, raw: &str, stdin: &[u8], stderr: &mut Vec<u8>) -> Vec<String> {
        let mut out = Vec::new();
        self.expand_word_into(raw, stdin, stderr, &mut out);
        out
    }

    fn lookup_var(&self, name: &str) -> String {
        if name == "PWD" {
            return self.cwd.clone();
        }
        if name == "?" {
            return self.last_status.to_string();
        }
        if name == "#" {
            return self.pos_args.len().to_string();
        }
        if !name.is_empty() && name.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(idx) = name.parse::<usize>() {
                if idx > 0 {
                    return self.pos_args.get(idx - 1).cloned().unwrap_or_default();
                }
            }
        }
        self.env.get(name).or_else(|| self.arrays.get(name)?.get(&0)).cloned().unwrap_or_default()
    }

    fn expand_heredoc(&mut self, body: &str, stdin: &[u8], stderr: &mut Vec<u8>) -> String {
        let bytes = body.as_bytes();
        if !bytes.iter().any(|&b| matches!(b, b'\\' | b'$')) {
            return body.to_string();
        }
        let mut out = String::with_capacity(body.len());
        let mut i = 0;
        while i < bytes.len() && self.exit_requested.is_none() {
            let b = bytes[i];
            if b == b'\\' && i + 1 < bytes.len() && matches!(bytes[i + 1], b'$' | b'\\' | b'`') {
                out.push(bytes[i + 1] as char);
                i += 2;
            } else if b == b'$' {
                if i + 2 < bytes.len() && bytes[i + 1] == b'(' && bytes[i + 2] == b'(' {
                    let mut depth = 1;
                    let mut j = i + 3;
                    while j + 1 < bytes.len() && depth > 0 {
                        if bytes[j] == b'(' && bytes[j + 1] == b'(' { depth += 1; j += 2; continue; }
                        if bytes[j] == b')' && bytes[j + 1] == b')' { depth -= 1; if depth == 0 { break; } j += 2; continue; }
                        j += 1;
                    }
                    out.push_str(&eval_arith(&body[i + 3..j], |name| self.lookup_var(name)).to_string());
                    i = (j + 2).min(bytes.len());
                } else if i + 1 < bytes.len() && bytes[i + 1] == b'(' {
                    let Some(end) = syntax::close_paren(&bytes[i + 1..], 0) else {
                        self.exit_requested = Some(2);
                        return out;
                    };
                    let inner = &body[i + 2..i + 1 + end];
                    let mut sub = self.child();
                    let mut sub_out = Vec::new();
                    self.substitution_status = Some(sub.run_script(inner, stdin, &mut sub_out, stderr));
                    out.push_str(String::from_utf8_lossy(&sub_out).trim_end_matches(&['\n', '\r'][..]));
                    i = (i + 2 + end).min(bytes.len());
                } else if i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                    let mut j = i + 2;
                    while j < bytes.len() && bytes[j] != b'}' { j += 1; }
                    out.push_str(&self.parameter(&body[i + 2..j], stdin, stderr));
                    i = (j + 1).min(bytes.len());
                } else if i + 1 < bytes.len() && (bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_') {
                    let mut j = i + 1;
                    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') { j += 1; }
                    out.push_str(&self.parameter(&body[i + 1..j], stdin, stderr));
                    i = j;
                } else {
                    out.push('$');
                    i += 1;
                }
            } else {
                let start = i;
                i += 1;
                while i < bytes.len() && !matches!(bytes[i], b'\\' | b'$') {
                    i += 1;
                }
                out.push_str(&body[start..i]);
            }
        }
        out
    }

    fn builtin_xargs(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let mut max_args: Option<usize> = None;
        let mut repl_str: Option<String> = None;
        let mut nul_delim = false;
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "-n" if i + 1 < args.len() => {
                    max_args = args[i + 1].parse().ok();
                    i += 2;
                }
                "-I" if i + 1 < args.len() => {
                    repl_str = Some(args[i + 1].clone());
                    i += 2;
                }
                "-0" => {
                    nul_delim = true;
                    i += 1;
                }
                s if s.starts_with('-') => i += 1,
                _ => break,
            }
        }
        let cmd_parts: Vec<String> = if i < args.len() {
            args[i..].to_vec()
        } else {
            vec!["echo".to_string()]
        };
        let items: Vec<String> = if nul_delim {
            stdin.split(|&b| b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect()
        } else if repl_str.is_some() {
            String::from_utf8_lossy(stdin).lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
        } else {
            String::from_utf8_lossy(stdin).split_whitespace().map(str::to_string).collect()
        };
        if items.is_empty() {
            return 0;
        }
        let mut rc = 0;
        if let Some(ref repl) = repl_str {
            for item in items {
                let expanded: Vec<String> = cmd_parts.iter().map(|p| p.replace(repl, &item)).collect();
                let r = self.dispatch(&expanded[0], &expanded[1..], &[], stdout, stderr);
                if r != 0 { rc = r; }
            }
        } else {
            let chunk = max_args.unwrap_or(items.len()).max(1);
            for group in items.chunks(chunk) {
                let mut call_args = cmd_parts[1..].to_vec();
                call_args.extend_from_slice(group);
                let r = self.dispatch(&cmd_parts[0], &call_args, &[], stdout, stderr);
                if r != 0 { rc = r; }
            }
        }
        rc
    }
}

/// A child's output and status. A child a signal ended is reported as bash reports it, with the
/// signal's description (`sh: cc: CPU time limit exceeded` when it used its own fuel budget) and
/// the status 128 plus the signal; its output so far is kept.
fn finished(cmd: &str, res: sdk::SpawnResult, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    stdout.extend_from_slice(&res.stdout);
    stderr.extend_from_slice(&res.stderr);
    if let Some(signal) = res.signal {
        let _ = writeln!(stderr, "sh: {cmd}: {}", sdk::signal_description(signal));
    }
    res.exit_code
}

fn parse_brace_body(tokens: &[Token], pos: &mut usize) -> Option<Vec<Token>> {
    if !matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "{") {
        return None;
    }
    *pos += 1;
    let start = *pos;
    let mut depth = 1usize;
    while *pos < tokens.len() && depth > 0 {
        if let Token::Word(w) = &tokens[*pos] {
            if w == "{" { depth += 1; }
            else if w == "}" {
                depth -= 1;
                if depth == 0 {
                    let body = tokens[start..*pos].to_vec();
                    *pos += 1;
                    return Some(body);
                }
            }
        }
        *pos += 1;
    }
    None
}

// --- Recursive-descent integer arithmetic for `$((...))` -----------------------------------------

fn eval_arith<F: Fn(&str) -> String>(expr: &str, lookup: F) -> i64 {
    let mut toks: Vec<&str> = Vec::with_capacity(16);
    let b = expr.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_whitespace() { i += 1; continue; }
        if i + 1 < b.len() {
            let two = &expr[i..i + 2];
            if matches!(two, "==" | "!=" | "<=" | ">=" | "&&" | "||") {
                toks.push(two);
                i += 2;
                continue;
            }
        }
        if matches!(b[i], b'+' | b'-' | b'*' | b'/' | b'%' | b'(' | b')' | b'<' | b'>' | b'!') {
            toks.push(&expr[i..i + 1]);
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$') {
            i += 1;
        }
        if i == start { i += 1; continue; }
        toks.push(&expr[start..i]);
    }
    struct P<'a, F: Fn(&str) -> String> { t: Vec<&'a str>, pos: usize, lookup: &'a F }
    impl<'a, F: Fn(&str) -> String> P<'a, F> {
        fn peek(&self) -> Option<&'a str> { self.t.get(self.pos).copied() }
        fn eat(&mut self, s: &str) -> bool { if self.peek() == Some(s) { self.pos += 1; true } else { false } }
        fn parse_or(&mut self) -> i64 {
            let mut v = self.parse_and();
            while self.eat("||") { let r = self.parse_and(); v = if v != 0 || r != 0 { 1 } else { 0 }; }
            v
        }
        fn parse_and(&mut self) -> i64 {
            let mut v = self.parse_cmp();
            while self.eat("&&") { let r = self.parse_cmp(); v = if v != 0 && r != 0 { 1 } else { 0 }; }
            v
        }
        fn parse_cmp(&mut self) -> i64 {
            let mut v = self.parse_add();
            while let Some(op) = self.peek() {
                if !matches!(op, "==" | "!=" | "<" | "<=" | ">" | ">=") { break; }
                self.pos += 1;
                let r = self.parse_add();
                v = match op {
                    "==" => i64::from(v == r),
                    "!=" => i64::from(v != r),
                    "<" => i64::from(v < r),
                    "<=" => i64::from(v <= r),
                    ">" => i64::from(v > r),
                    ">=" => i64::from(v >= r),
                    _ => 0,
                };
            }
            v
        }
        fn parse_add(&mut self) -> i64 {
            let mut v = self.parse_mul();
            loop {
                if self.eat("+") { v = v.wrapping_add(self.parse_mul()); }
                else if self.eat("-") { v = v.wrapping_sub(self.parse_mul()); }
                else { break; }
            }
            v
        }
        fn parse_mul(&mut self) -> i64 {
            let mut v = self.parse_unary();
            loop {
                if self.eat("*") { v = v.wrapping_mul(self.parse_unary()); }
                else if self.eat("/") { let d = self.parse_unary(); v = if d == 0 { 0 } else { v.wrapping_div(d) }; }
                else if self.eat("%") { let d = self.parse_unary(); v = if d == 0 { 0 } else { v.wrapping_rem(d) }; }
                else { break; }
            }
            v
        }
        fn parse_unary(&mut self) -> i64 {
            if self.eat("-") { return self.parse_unary().wrapping_neg(); }
            if self.eat("+") { return self.parse_unary(); }
            if self.eat("!") { return i64::from(self.parse_unary() == 0); }
            if self.eat("(") {
                let v = self.parse_or();
                self.eat(")");
                return v;
            }
            let Some(tok) = self.peek() else { return 0 };
            self.pos += 1;
            if let Some(var) = tok.strip_prefix('$') {
                (self.lookup)(var).trim().parse::<i64>().unwrap_or(0)
            } else if let Ok(n) = tok.parse::<i64>() {
                n
            } else {
                (self.lookup)(tok).trim().parse::<i64>().unwrap_or(0)
            }
        }
    }
    let mut p = P { t: toks, pos: 0, lookup: &lookup };
    p.parse_or()
}

fn expand_glob(cwd: &str, pat: &str) -> Vec<String> {
    let (dir_part, file_pat, prefix) = match pat.rfind('/') {
        Some(0) => ("/", &pat[1..], "/"),
        Some(idx) => (&pat[..idx], &pat[idx + 1..], &pat[..=idx]),
        None => (".", pat, ""),
    };
    let abs_dir = coreutils::resolve_path(cwd, dir_part);
    let Ok(rd) = fs::read_dir(&abs_dir) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && !file_pat.starts_with('.') {
            continue;
        }
        if coreutils::glob_match(file_pat, &name) {
            out.push(format!("{prefix}{name}"));
        }
    }
    out.sort();
    out
}

fn split_assignment(word: &str) -> Option<(&str, &str)> {
    let (k, v) = word.split_once('=')?;
    if k.is_empty() {
        return None;
    }
    let mut chars = k.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some((k, v))
}

// --- Lexer ---------------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Token {
    Word(String),
    Group(String),
    Process(String),
    Invalid,
    Pipe,
    AndIf,
    OrIf,
    Semi,
    DoubleSemi,
    Newline,
    RedirOut,
    RedirAppend,
    RedirIn,
    RedirErr,
    RedirErrAppend,
    RedirBoth,
    RedirBothAppend,
    ErrToOut,
    OutToErr,
    Heredoc { body: String, expand: bool },
}

fn tokenize(input: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let bytes = input.as_bytes();
    let mut pending_heredocs: Vec<(usize, String, bool, bool)> = Vec::new(); // (tok_idx, delim, expand, strip_tabs)
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b' ' || b == b'\t' || b == b'\r' {
            i += 1;
            continue;
        }
        if b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'\n' {
            tokens.push(Token::Newline);
            i += 1;
            if !pending_heredocs.is_empty() {
                for (tok_idx, delim, expand, strip_tabs) in pending_heredocs.drain(..) {
                    let mut body = String::new();
                    while i < bytes.len() {
                        let line_start = i;
                        while i < bytes.len() && bytes[i] != b'\n' {
                            i += 1;
                        }
                        let raw_line = &input[line_start..i];
                        if i < bytes.len() && bytes[i] == b'\n' {
                            i += 1;
                        }
                        let line = if strip_tabs { raw_line.trim_start_matches('\t') } else { raw_line };
                        if line.trim_end_matches('\r') == delim {
                            break;
                        }
                        body.push_str(line);
                        body.push('\n');
                    }
                    tokens[tok_idx] = Token::Heredoc { body, expand };
                }
            }
            continue;
        }
        if b == b';' {
            if i + 1 < bytes.len() && bytes[i + 1] == b';' {
                tokens.push(Token::DoubleSemi);
                i += 2;
            } else {
                tokens.push(Token::Semi);
                i += 1;
            }
            continue;
        }
        if b == b'|' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                tokens.push(Token::OrIf);
                i += 2;
            } else {
                tokens.push(Token::Pipe);
                i += 1;
            }
            continue;
        }
        if input[i..].starts_with("&>>") {
            tokens.push(Token::RedirBothAppend);
            i += 3;
            continue;
        }
        if input[i..].starts_with("&>") {
            tokens.push(Token::RedirBoth);
            i += 2;
            continue;
        }
        if b == b'&' && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
            tokens.push(Token::AndIf);
            i += 2;
            continue;
        }
        if input[i..].starts_with("2>&1") {
            tokens.push(Token::ErrToOut);
            i += 4;
            continue;
        }
        if input[i..].starts_with(">&2") || input[i..].starts_with("1>&2") {
            tokens.push(Token::OutToErr);
            i += if input[i..].starts_with("1>&2") { 4 } else { 3 };
            continue;
        }
        if input[i..].starts_with("2>>") {
            tokens.push(Token::RedirErrAppend);
            i += 3;
            continue;
        }
        if input[i..].starts_with("2>") {
            tokens.push(Token::RedirErr);
            i += 2;
            continue;
        }
        if b == b'>' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                tokens.push(Token::RedirAppend);
                i += 2;
            } else {
                tokens.push(Token::RedirOut);
                i += 1;
            }
            continue;
        }
        if b == b'(' || input[i..].starts_with("<(") {
            let open = i + usize::from(b == b'<');
            let Some(close) = syntax::close_paren(bytes, open) else {
                return vec![Token::Invalid];
            };
            let script = input[open + 1..close].to_string();
            tokens.push(if b == b'<' { Token::Process(script) } else { Token::Group(script) });
            i = close + 1;
            continue;
        }
        if b == b'<' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'<' {
                i += 2;
                let mut strip_tabs = false;
                if i < bytes.len() && bytes[i] == b'-' {
                    strip_tabs = true;
                    i += 1;
                }
                while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
                    i += 1;
                }
                let d_start = i;
                while i < bytes.len() && !matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n' | b';' | b'|' | b'&' | b'>' | b'<') {
                    i += 1;
                }
                let raw_delim = &input[d_start..i];
                let quoted = raw_delim.contains('\'') || raw_delim.contains('"') || raw_delim.contains('\\');
                let delim = raw_delim.replace(['\'', '"', '\\'], "");
                let tok_idx = tokens.len();
                tokens.push(Token::Heredoc { body: String::new(), expand: !quoted });
                pending_heredocs.push((tok_idx, delim, !quoted, strip_tabs));
            } else {
                tokens.push(Token::RedirIn);
                i += 1;
            }
            continue;
        }

        // Read a word (preserving quotes and $(...) nesting for expansion)
        let start = i;
        let mut in_single = false;
        let mut in_double = false;

        while i < bytes.len() {
            let c = bytes[i];
            if c == b'\\' && !in_single && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if c == b'\'' && !in_double {
                in_single = !in_single;
                i += 1;
                continue;
            }
            if c == b'"' && !in_single {
                in_double = !in_double;
                i += 1;
                continue;
            }
            if !in_single && c == b'(' && i > start &&
                (bytes[i - 1] == b'$' || (bytes[i - 1] == b'=' && !in_double))
            {
                let Some(close) = syntax::close_paren(bytes, i) else {
                    return vec![Token::Invalid];
                };
                i = close + 1;
                continue;
            }
            if !in_single && !in_double {
                if matches!(c, b' ' | b'\t' | b'\r' | b'\n' | b';' | b'|' | b'&' | b'>' | b'<') {
                    break;
                }
            }
            i += 1;
        }
        if start == i || in_single || in_double { return vec![Token::Invalid]; }
        tokens.push(Token::Word(input[start..i].to_string()));
    }
    tokens
}

fn skip_newlines(tokens: &[Token], pos: &mut usize) {
    while *pos < tokens.len() && matches!(tokens[*pos], Token::Newline) {
        *pos += 1;
    }
}

fn skip_compound_body(tokens: &[Token], pos: &mut usize, stop_words: &[&str]) {
    let mut depth = 0usize;
    while *pos < tokens.len() {
        if let Token::Word(w) = &tokens[*pos] {
            if depth == 0 && stop_words.contains(&w.as_str()) {
                break;
            }
            match w.as_str() {
                "if" | "for" | "while" => depth += 1,
                "fi" | "done" => depth = depth.saturating_sub(1),
                _ => {}
            }
        }
        *pos += 1;
    }
}

#[cfg(test)]
mod tests;
