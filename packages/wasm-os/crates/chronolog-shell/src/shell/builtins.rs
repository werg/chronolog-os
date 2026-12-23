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
        'f' => "noglob",
        'a' => "allexport",
        'E' => "errtrace",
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
        child.command_string = false;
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
                // Nothing sends these to a script here
                "1" | "3" | "6" | "13" | "14" | "15" | "HUP" | "QUIT" | "ABRT" | "PIPE" | "ALRM" | "TERM" | "USR1" | "USR2"
                | "SIGHUP" | "SIGQUIT" | "SIGABRT" | "SIGPIPE" | "SIGALRM" | "SIGTERM" | "SIGUSR1" | "SIGUSR2" => {}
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
            "noglob" => self.noglob = enabled,
            // Every variable is exported, and there is no ERR trap to inherit
            "allexport" | "errtrace" => {}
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
            self.command_string = true;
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

    /// `$-`
    pub(super) fn flags(&self) -> String {
        [('e', self.errexit), ('f', self.noglob), ('u', self.nounset), ('x', self.xtrace)].iter().filter(|(_, on)| *on).map(|(c, _)| c).collect()
    }

    pub(super) fn options(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if args.is_empty() {
            for (k, v) in self.env.iter() { let _ = writeln!(stdout, "{k}={}", super::quoted(v)); }
            return 0;
        }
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
            // `set -` is as old as `set --`
            if opt == "-" {
                self.pos_args = opts.map(str::to_owned).collect();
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

    pub(super) fn jump_out(&mut self, goes_on: bool, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let name = if goes_on { "continue" } else { "break" };
        let levels = match args.first().map(|a| a.parse::<usize>()) {
            None => 1,
            Some(Ok(n)) if n > 0 => n,
            Some(_) => {
                self.fail(2, &format!("{name}: {}: expected a number of loops", args[0]), stderr);
                return 2;
            }
        };
        if self.loops > 0 { self.jump = Some((levels.min(self.loops), goes_on)); }
        0
    }

    /// `command [-v|-V] name [args...]`: run or describe a command, past functions of its name.
    pub(super) fn command(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let describe = args.first().filter(|a| matches!(a.as_str(), "-v" | "-V")).map(|a| a == "-V");
        let names = &args[usize::from(describe.is_some())..];
        let Some(long) = describe else {
            let names = &names[usize::from(names.first().is_some_and(|a| a == "-p" || a == "--"))..];
            let Some(name) = names.first() else { return 0 };
            let function = Rc::make_mut(&mut self.functions).remove(name);
            let rc = self.dispatch(name, &names[1..], stdin, stdout, stderr);
            if let Some(body) = function { Rc::make_mut(&mut self.functions).entry(name.clone()).or_insert(body); }
            return rc;
        };
        let mut rc = 0;
        for name in names {
            let found = if self.functions.contains_key(name) {
                Some((name.clone(), "a function".to_string()))
            } else if name.contains('/') {
                let path = coreutils::resolve_path(&self.cwd, name);
                let runs = fs::metadata(&path).is_ok_and(|m| m.is_file()) && crate::access::access(&path).is_ok_and(|bits| bits & crate::access::EXECUTE != 0);
                runs.then(|| (name.clone(), path))
            } else {
                match coreutils::locate(name, &self.env) {
                    Some(at) if at.starts_with('/') => Some((at.clone(), at)),
                    Some(_) => Some((name.clone(), "a shell builtin".into())),
                    None => None,
                }
            };
            match found {
                Some((_, what)) if long => { let _ = writeln!(stdout, "{name} is {what}"); }
                Some((short, _)) => { let _ = writeln!(stdout, "{short}"); }
                None => {
                    if long { let _ = writeln!(stderr, "sh: {name}: not found"); }
                    rc = 1;
                }
            }
        }
        rc
    }

    /// `getopts optstring name [args...]`, with OPTIND and OPTARG.
    pub(super) fn getopts(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let [spec, name, rest @ ..] = args else {
            let _ = writeln!(stderr, "getopts: usage: getopts optstring name [arg ...]");
            return 2;
        };
        let argv = if rest.is_empty() { self.pos_args.clone() } else { rest.to_vec() };
        let mut index: usize = self.env.get("OPTIND").and_then(|v| v.parse().ok()).filter(|&n| n > 0).unwrap_or(1);
        let silent = spec.starts_with(':');
        let word = argv.get(index - 1).map(String::as_str).unwrap_or("");
        let (mut option, mut value, mut rc) = ("?".to_string(), None, 0);
        if self.option_at == 0 && (word.len() < 2 || !word.starts_with('-') || word == "--") {
            if word == "--" { index += 1; }
            rc = 1;
        } else {
            let at = self.option_at.max(1);
            let letter = word[at..].chars().next().unwrap_or('?');
            let after = at + letter.len_utf8();
            let known = letter != ':' && spec.trim_start_matches(':').contains(letter);
            let takes = known && spec.contains(&format!("{letter}:"));
            self.option_at = if after < word.len() && !takes { after } else { 0 };
            if self.option_at == 0 { index += 1; }
            if !known {
                if silent { value = Some(letter.to_string()); } else { let _ = writeln!(stderr, "sh: illegal option -- {letter}"); }
            } else {
                option = letter.to_string();
                if takes {
                    value = if after < word.len() { Some(word[after..].to_string()) } else {
                        index += 1;
                        argv.get(index - 2).cloned()
                    };
                    if value.is_none() {
                        index -= 1;
                        option = if silent { ":".into() } else { "?".into() };
                        if silent { value = Some(letter.to_string()); } else { let _ = writeln!(stderr, "sh: option requires an argument -- {letter}"); }
                    }
                }
            }
        }
        self.assign(name, option);
        self.assign("OPTIND", index.to_string());
        match value {
            Some(value) => self.assign("OPTARG", value),
            None => { Rc::make_mut(&mut self.env).remove("OPTARG"); }
        }
        rc
    }

    /// `mapfile [-t] name`: the lines of its input as an array.
    pub(super) fn mapfile(&mut self, args: &[String], stdin: &[u8], stderr: &mut Vec<u8>) -> i32 {
        let strip = args.first().is_some_and(|a| a == "-t");
        let name = args.get(usize::from(strip)).map_or("MAPFILE", String::as_str);
        if !identifier(name) || args.len() > 1 + usize::from(strip) {
            let _ = writeln!(stderr, "mapfile: usage: mapfile [-t] [array]");
            return 2;
        }
        let text = String::from_utf8_lossy(stdin.get(self.input_offset..).unwrap_or_default());
        let lines = text.split_inclusive('\n').map(|l| if strip { l.strip_suffix('\n').unwrap_or(l) } else { l }.to_string());
        let array = lines.enumerate().collect();
        self.input_offset = stdin.len();
        Rc::make_mut(&mut self.env).remove(name);
        Rc::make_mut(&mut self.arrays).insert(name.into(), array);
        0
    }

    /// `read [-r] [-p prompt] [-d delimiter] [-a array] [name...]`
    pub(super) fn read_line(&mut self, args: &[String], stdin: &[u8], stderr: &mut Vec<u8>) -> i32 {
        let (mut raw, mut delimiter, mut array) = (false, b'\n', None);
        let mut i = 0;
        while let Some(arg) = args.get(i).filter(|a| a.len() > 1 && a.starts_with('-')) {
            i += 1;
            if arg == "--" { break; }
            for (at, flag) in arg[1..].char_indices() {
                if matches!(flag, 'r' | 's') {
                    raw |= flag == 'r';
                    continue;
                }
                let mut value = arg[at + 2..].to_string();
                if value.is_empty() {
                    value = args.get(i).cloned().unwrap_or_default();
                    i += 1;
                }
                match flag {
                    // No terminal shows the prompt
                    'p' => {}
                    'd' => delimiter = value.bytes().next().unwrap_or(0),
                    'a' => array = Some(value),
                    _ => {
                        let _ = writeln!(stderr, "read: -{flag}: invalid option");
                        return 2;
                    }
                }
                break;
            }
        }
        let names = args.get(i..).unwrap_or_default();
        if names.iter().chain(&array).any(|name| !identifier(name)) {
            let _ = writeln!(stderr, "read: expected [-r] [name ...]");
            return 2;
        }
        // Characters a backslash quoted separate nothing
        let mut text: Vec<(u8, bool)> = Vec::new();
        let mut ended = false;
        while let Some(&b) = stdin.get(self.input_offset) {
            self.input_offset += 1;
            if b == delimiter {
                ended = true;
                break;
            }
            if !raw && b == b'\\' {
                if let Some(&next) = stdin.get(self.input_offset) {
                    self.input_offset += 1;
                    if next != b'\n' { text.push((next, true)); }
                }
            } else {
                text.push((b, false));
            }
        }
        let string = |part: &[(u8, bool)]| String::from_utf8_lossy(&part.iter().map(|(b, _)| *b).collect::<Vec<_>>()).into_owned();
        if names.is_empty() && array.is_none() {
            self.assign("REPLY", string(&text));
            return i32::from(!ended);
        }
        let ifs = self.env.get("IFS").cloned().unwrap_or_else(|| " \t\n".into());
        let separates = |(b, quoted): (u8, bool)| !quoted && ifs.as_bytes().contains(&b);
        let blank = |c: (u8, bool)| separates(c) && c.0.is_ascii_whitespace();
        let trimmed = |mut part: &[(u8, bool)]| {
            while part.first().is_some_and(|&c| blank(c)) { part = &part[1..]; }
            part.to_vec()
        };
        let mut rest = trimmed(&text);
        while rest.last().is_some_and(|&c| blank(c)) { rest.pop(); }
        // One field from the front of `rest`
        let field = |rest: &mut Vec<(u8, bool)>| {
            let end = rest.iter().position(|&c| separates(c)).unwrap_or(rest.len());
            let text = string(&rest[..end]);
            let mut after = trimmed(&rest[end..]);
            // Blanks around another separator belong to it
            if after.first().is_some_and(|&c| separates(c)) { after = trimmed(&after[1..]); }
            *rest = after;
            text
        };
        if let Some(array) = array {
            let mut items = BTreeMap::new();
            while !rest.is_empty() { items.insert(items.len(), field(&mut rest)); }
            Rc::make_mut(&mut self.env).remove(&array);
            Rc::make_mut(&mut self.arrays).insert(array, items);
            return i32::from(!ended);
        }
        for (index, name) in names.iter().enumerate() {
            let value = if index + 1 < names.len() { field(&mut rest) } else {
                // The last name takes what is left, but not one separator that ends it
                let mut one = rest.clone();
                let only = field(&mut one);
                if one.is_empty() { only } else { string(&rest) }
            };
            self.assign(name, value);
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
            let Some(index) = self.arithmetic(index, stdin, stderr).and_then(|i| usize::try_from(i).ok()) else {
                self.fail(2, "invalid array index", stderr);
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
                    let mut values = Vec::new();
                    self.expand_word_into(&word, stdin, stderr, &mut values);
                    for value in values {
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
}
