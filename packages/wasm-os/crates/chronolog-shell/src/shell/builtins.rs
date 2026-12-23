//! State scoped to one interpreter. There is no ambient POSIX signal queue
//! in WASI. The shell can send itself INT at a deterministic command boundary.
use super::{tokenize, Shell, Token};
use crate::coreutils;
use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::rc::Rc;

pub(super) fn identifier(name: &str) -> bool {
    let mut bytes = name.bytes();
    matches!(bytes.next(), Some(b'_' | b'a'..=b'z' | b'A'..=b'Z'))
        && bytes.all(|b| b == b'_' || b.is_ascii_alphanumeric())
}

/// The `set -o` name of a one-letter option.
fn flag_name(letter: char) -> Option<&'static str> {
    Some(match letter {
        'e' => "errexit",
        'u' => "nounset",
        'x' => "xtrace",
        _ => return None,
    })
}

impl Shell {
    pub(super) fn child(&self) -> Self {
        let mut child = self.clone();
        child.exit_requested = None;
        child.return_requested = None;
        child.exit_trap = None;
        child.interrupt_trap = self.interrupt_trap.clone().filter(String::is_empty);
        child.substitution_status = None;
        child
    }

    pub fn run_script(
        &mut self,
        script: &str,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let status = self.eval(script, stdin, stdout, stderr);
        self.finish(status, stdin, stdout, stderr)
    }

    pub(super) fn finish(
        &mut self,
        status: i32,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        if let Some(action) = self.exit_trap.take() {
            self.last_status = status;
            self.exit_requested = None;
            self.return_requested = None;
            self.eval(&action, stdin, stdout, stderr);
        }
        self.exit_requested.unwrap_or(status)
    }

    pub(super) fn trap(
        &mut self,
        args: &[String],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        if args.is_empty() || args == ["-p"] {
            for (sig, handler) in [("EXIT", &self.exit_trap), ("INT", &self.interrupt_trap)] {
                if let Some(body) = handler {
                    let _ = writeln!(stdout, "trap -- '{}' {sig}", body.replace('\'', "'\\''"));
                }
            }
            return 0;
        }
        let args = if args[0] == "--" { &args[1..] } else { args };
        if args.len() < 2 {
            let _ = writeln!(stderr, "trap: expected action and EXIT or INT");
            return 2;
        }
        for sig in &args[1..] {
            let action = (args[0] != "-").then(|| args[0].clone());
            match sig.as_str() {
                "0" | "EXIT" => self.exit_trap = action,
                "2" | "INT" | "SIGINT" => self.interrupt_trap = action,
                _ => {
                    let _ = writeln!(stderr, "trap: unsupported signal {sig}");
                    return 2;
                }
            }
        }
        0
    }

    pub(super) fn interrupt(
        &mut self,
        args: &[String],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let mut it = args.iter().map(String::as_str);
        let signal = match it.next() {
            Some("-s") => it.next(),
            Some(flag) => flag.strip_prefix('-'),
            None => None,
        };
        if !matches!(signal, Some("INT" | "SIGINT" | "2"))
            || it.next() != Some("1")
            || it.next().is_some()
        {
            let _ = writeln!(stderr, "kill: only kill -INT $$ is supported");
            return 2;
        }
        let Some(action) = self.interrupt_trap.take() else {
            self.exit_requested = Some(130);
            return 130;
        };
        self.eval(&action, stdin, stdout, stderr);
        self.interrupt_trap.get_or_insert(action);
        self.exit_requested.unwrap_or(0)
    }

    /// Turn a `set -o` option on or off; false when there is no such option.
    fn set_option(&mut self, name: &str, enabled: bool) -> bool {
        match name {
            "errexit" => self.errexit = enabled,
            "nounset" => self.nounset = enabled,
            "pipefail" => self.pipefail = enabled,
            "xtrace" => self.xtrace = enabled,
            _ => return false,
        }
        true
    }

    /// Run this new shell as `sh args...` does: `sh [options] [script [args...]]`,
    /// `sh [options] -c commands [name [args...]]`, or commands from `stdin` (also `-s [args...]`).
    /// `self.arg0` is the name it was started by.
    pub fn invoke(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut commands, mut from_stdin) = (false, false);
        let mut i = 0;
        while let Some(arg) = args.get(i).map(String::as_str) {
            if arg == "--" || arg == "-" {
                i += 1;
                break;
            }
            let enabled = arg.starts_with('-');
            if arg.len() < 2 || !(enabled || arg.starts_with('+')) {
                break;
            }
            i += 1;
            // There are no startup files to read or skip
            if matches!(arg, "--login" | "--noprofile" | "--norc") {
                continue;
            }
            for ch in arg[1..].chars() {
                let known = match ch {
                    'c' if enabled => { commands = true; true }
                    's' if enabled => { from_stdin = true; true }
                    'l' if enabled => true,
                    'o' => {
                        i += 1;
                        args.get(i - 1).is_some_and(|name| self.set_option(name, enabled))
                    }
                    _ => flag_name(ch).is_some_and(|name| self.set_option(name, enabled)),
                };
                if !known {
                    let name = if ch == 'o' { args.get(i - 1).map_or("", String::as_str) } else { "" };
                    let _ = match (arg.starts_with("--"), ch) {
                        (true, _) => writeln!(stderr, "sh: {arg}: invalid option"),
                        (_, 'o') => writeln!(stderr, "sh: {}o {name}: invalid option name", &arg[..1]),
                        _ => writeln!(stderr, "sh: {}{ch}: invalid option", &arg[..1]),
                    };
                    return 2;
                }
            }
        }
        let operands = args.get(i..).unwrap_or_default();
        if commands {
            let Some(script) = operands.first() else {
                let _ = writeln!(stderr, "sh: -c: option requires an argument");
                return 2;
            };
            if let Some(name) = operands.get(1) { self.arg0 = name.clone(); }
            self.pos_args = operands.get(2..).unwrap_or_default().to_vec();
            return self.run_script(script, stdin, stdout, stderr);
        }
        let Some(file) = operands.first().filter(|_| !from_stdin) else {
            self.pos_args = operands.to_vec();
            return self.run_script(&String::from_utf8_lossy(stdin), &[], stdout, stderr);
        };
        let path = coreutils::resolve_path(&self.cwd, file);
        if fs::metadata(&path).is_ok_and(|m| m.is_dir()) {
            let _ = writeln!(stderr, "sh: {file}: Is a directory");
            return 126;
        }
        match fs::read_to_string(&path) {
            Ok(script) => {
                self.arg0 = file.clone();
                self.pos_args = operands[1..].to_vec();
                self.run_script(&script, stdin, stdout, stderr)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let _ = writeln!(stderr, "sh: {file}: No such file or directory");
                127
            }
            Err(e) => {
                let _ = writeln!(stderr, "sh: {file}: {e}");
                126
            }
        }
    }

    pub(super) fn options(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let mut opts = args.iter().map(String::as_str);
        while let Some(opt) = opts.next() {
            if opt == "--" {
                self.pos_args = opts.map(str::to_owned).collect();
                break;
            }
            let enabled = opt.starts_with('-');
            if !enabled && !opt.starts_with('+') {
                self.pos_args = std::iter::once(opt)
                    .chain(opts)
                    .map(str::to_owned)
                    .collect();
                break;
            }
            for ch in opt[1..].chars() {
                let name = if ch == 'o' { opts.next().unwrap_or("") } else { flag_name(ch).unwrap_or(opt) };
                if !self.set_option(name, enabled) {
                    let _ = writeln!(stderr, "set: invalid option {name}");
                    return 2;
                }
            }
        }
        0
    }

    pub(super) fn read_line(&mut self, args: &[String], stdin: &[u8], stderr: &mut Vec<u8>) -> i32 {
        let raw = args.first().is_some_and(|s| s == "-r");
        let names = &args[usize::from(raw)..];
        let names = if names.first().is_some_and(|s| s == "--") {
            &names[1..]
        } else {
            names
        };
        if names.iter().any(|name| !identifier(name)) {
            let _ = writeln!(stderr, "read: expected [-r] [name ...]");
            return 2;
        }
        let mut bytes = Vec::new();
        let mut ended = false;
        while let Some(&b) = stdin.get(self.input_offset) {
            self.input_offset += 1;
            if b == b'\n' {
                ended = true;
                break;
            }
            if !raw && b == b'\\' {
                if let Some(&next) = stdin.get(self.input_offset) {
                    self.input_offset += 1;
                    if next != b'\n' {
                        bytes.push(next);
                    }
                }
            } else {
                bytes.push(b);
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        if names.is_empty() {
            Rc::make_mut(&mut self.env).insert("REPLY".into(), text.into_owned());
        } else {
            let ifs = self
                .env
                .get("IFS")
                .cloned()
                .unwrap_or_else(|| " \t\n".into());
            let trim = |c: char| c.is_ascii_whitespace() && ifs.contains(c);
            let mut rest = text.trim_matches(trim);
            let env_mut = Rc::make_mut(&mut self.env);
            for (index, name) in names.iter().enumerate() {
                let mut field = rest;
                if index + 1 < names.len() {
                    (field, rest) = rest.split_once(|c| ifs.contains(c)).unwrap_or((rest, ""));
                    rest = rest.trim_start_matches(trim);
                }
                env_mut.insert(name.clone(), field.to_string());
            }
        }
        i32::from(!ended)
    }

    pub(super) fn array_assign(
        &mut self,
        raw: &str,
        stdin: &[u8],
        stderr: &mut Vec<u8>,
    ) -> Option<i32> {
        let (lhs, rhs) = raw.split_once('=')?;
        if let Some((name, index)) = lhs.strip_suffix(']').and_then(|s| s.split_once('[')) {
            if !identifier(name) {
                return None;
            }
            let Ok(index) = index.parse::<usize>() else {
                let _ = writeln!(stderr, "sh: invalid array index");
                return Some(2);
            };
            let value = self.expand_single(rhs, stdin, stderr);
            let prev = if self.env.contains_key(name) {
                Rc::make_mut(&mut self.env).remove(name)
            } else {
                None
            };
            let array = Rc::make_mut(&mut self.arrays).entry(name.into()).or_default();
            if let Some(prev) = prev {
                array.entry(0).or_insert(prev);
            }
            array.insert(index, value);
            return Some(self.exit_requested.unwrap_or(0));
        }
        let items = rhs.strip_prefix('(')?.strip_suffix(')')?;
        let name = lhs.strip_suffix('+').unwrap_or(lhs);
        if !identifier(name) {
            return None;
        }
        let mut array = BTreeMap::new();
        if lhs.ends_with('+') {
            if let Some(prev) = self.arrays.get(name) {
                array.clone_from(prev);
            } else if let Some(prev) = self.env.get(name) {
                array.insert(0, prev.clone());
            }
        }
        let mut index = match array.last_key_value() {
            Some((&key, _)) => key.checked_add(1),
            None => Some(0),
        };
        for item in tokenize(items) {
            match item {
                Token::Newline => continue,
                Token::Word(word) => {
                    for value in self.expand_word(&word, stdin, stderr) {
                        let Some(key) = index else {
                            return Some(2);
                        };
                        array.insert(key, value);
                        index = key.checked_add(1);
                    }
                }
                _ => return Some(2),
            }
        }
        if self.env.contains_key(name) {
            Rc::make_mut(&mut self.env).remove(name);
        }
        Rc::make_mut(&mut self.arrays).insert(name.into(), array);
        Some(self.exit_requested.unwrap_or(0))
    }

    pub(super) fn parameter(&mut self, expr: &str, stdin: &[u8], stderr: &mut Vec<u8>) -> String {
        let (name, default) = if let Some((n, d)) = expr.split_once(":-") {
            (n, Some((d, true)))
        } else if let Some((n, d)) = expr.split_once('-') {
            (n, Some((d, false)))
        } else {
            (expr, None)
        };
        let length = name.starts_with('#') && name.len() > 1;
        let key = if length { &name[1..] } else { name };
        let mut bound = true;
        let value = match key {
            "@" | "*" => {
                if length {
                    return self.pos_args.len().to_string();
                }
                self.pos_args.join(" ")
            }
            "?" | "#" | "PWD" => self.lookup_var(key),
            "$" => "1".into(),
            "0" => self.arg0.clone(),
            _ => {
                let value = if let Some((var, subscript)) =
                    key.strip_suffix(']').and_then(|s| s.split_once('['))
                {
                    let array = self.arrays.get(var);
                    if matches!(subscript, "@" | "*") {
                        if length {
                            return array
                                .map_or(usize::from(self.env.contains_key(var)), BTreeMap::len)
                                .to_string();
                        }
                        let sep = self
                            .env
                            .get("IFS")
                            .map_or(" ".into(), |s| s.chars().take(1).collect::<String>());
                        return array.map_or_else(
                            || self.lookup_var(var),
                            |a| a.values().cloned().collect::<Vec<_>>().join(&sep),
                        );
                    }
                    let index = subscript.parse::<usize>().ok();
                    index.and_then(|i| {
                        array.and_then(|a| a.get(&i)).or_else(|| {
                            if i == 0 {
                                self.env.get(var)
                            } else {
                                None
                            }
                        })
                    })
                } else if let Ok(index) = key.parse::<usize>() {
                    index.checked_sub(1).and_then(|i| self.pos_args.get(i))
                } else {
                    self.env.get(key).or_else(|| self.arrays.get(key)?.get(&0))
                };
                bound = value.is_some();
                value.cloned().unwrap_or_default()
            }
        };
        if let Some((fallback, if_empty)) = default {
            if !bound || (if_empty && value.is_empty()) {
                return self.expand_single(fallback, stdin, stderr);
            }
        } else if !bound && self.nounset && self.exit_requested.is_none() {
            let _ = writeln!(stderr, "sh: {key}: unbound variable");
            self.exit_requested = Some(1);
        }
        if length {
            value.chars().count().to_string()
        } else {
            value
        }
    }
}
