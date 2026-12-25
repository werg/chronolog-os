//! State scoped to one interpreter, and the builtins that read it.
use super::Shell;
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

/// What `set -o` turns on.
pub(super) const SET_OPTIONS: [&str; 7] = ["allexport", "errexit", "errtrace", "noglob", "nounset", "pipefail", "xtrace"];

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
        if !child.errtrace { child.error_trap = None; }
        child.inherited_traps();
        child.substitution_status = None;
        child.command_string = false;
        child.late = Rc::default();
        child.jobs_before = child.background.len();
        child.beside = None;
        child.argv0 = None;
        child
    }

    /// A child whose input is another one, or only what is left of this one's.
    pub(super) fn child_of_rest(&self) -> Self {
        let mut child = self.child();
        child.input_offset = 0;
        child.input_id = super::fds::new_id();
        child.own_input = None;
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
        for (mut files, to) in self.late.take() {
            let mut outer = self.child();
            outer.to = to;
            files.finish(&outer, stdout, stderr);
        }
        self.settle_jobs(stdout, stderr);
        self.exit_requested.unwrap_or(status)
    }

    /// `test`'s arguments with each `-v name` as a test of text, which says whether the variable is set.
    pub(super) fn without_set_tests(&mut self, args: &[String]) -> Vec<String> {
        let mut out = args.to_vec();
        for i in 0..args.len().saturating_sub(1) {
            let begins = i == 0 || matches!(args[i - 1].as_str(), "!" | "(" | "-a" | "-o");
            if args[i] != "-v" || !begins || matches!(args[i + 1].as_str(), "=" | "==" | "!=" | "]") { continue; }
            out[i + 1] = if self.is_set(&args[i + 1]) { "x".into() } else { String::new() };
            out[i] = "-n".into();
        }
        out
    }

    /// `compgen`, for what scripts ask it: the names or files that begin with a word, or match a pattern.
    pub(super) fn compgen(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut found, mut words, mut kinds) = (Vec::new(), None, Vec::new());
        let mut i = 0;
        while let Some(flag) = args.get(i).filter(|a| a.len() > 1 && a.starts_with('-')) {
            i += 1;
            if flag == "--" { break; }
            let value = args.get(i).cloned().unwrap_or_default();
            match flag.as_str() {
                "-A" => { kinds.push(value); i += 1; }
                "-W" => { words = Some(value); i += 1; }
                "-G" => { found.extend(super::expand::pathnames(&self.cwd, &value, self.shopts)); i += 1; }
                "-v" => kinds.push("variable".into()),
                "-a" => kinds.push("alias".into()),
                "-b" => kinds.push("builtin".into()),
                "-f" => kinds.push("file".into()),
                "-d" => kinds.push("directory".into()),
                _ => {
                    let _ = writeln!(stderr, "sh: compgen: {flag}: not supported here");
                    return 2;
                }
            }
        }
        let start = args.get(i).cloned().unwrap_or_default();
        let mut names: Vec<String> = Vec::new();
        if let Some(words) = words { names.extend(self.expand_single(&words, &[], stderr).split_whitespace().map(str::to_string)); }
        for kind in kinds {
            match kind.as_str() {
                "variable" => names.extend(self.env.keys().chain(self.arrays.keys()).chain(self.assocs.keys()).cloned()),
                "function" => names.extend(self.functions.keys().cloned()),
                "alias" => names.extend(self.aliases.keys().cloned()),
                "builtin" => names.extend(super::lookup::builtin_names()),
                "file" | "directory" => {
                    let form = if kind == "file" { format!("{start}*") } else { format!("{start}*/") };
                    names.extend(super::expand::pathnames(&self.cwd, &form, self.shopts).into_iter().map(|path| path.trim_end_matches('/').to_string()));
                }
                _ => {
                    let _ = writeln!(stderr, "sh: compgen: {kind}: invalid action name");
                    return 2;
                }
            }
        }
        found.extend(names.into_iter().filter(|name| name.starts_with(&start)));
        for name in &found { let _ = writeln!(stdout, "{name}"); }
        i32::from(found.is_empty())
    }

    /// A `set -o` option by its name.
    pub(super) fn set_slot(&mut self, name: &str) -> Option<&mut bool> {
        Some(match name {
            "allexport" => &mut self.allexport,
            "errexit" => &mut self.errexit,
            "errtrace" => &mut self.errtrace,
            "noglob" => &mut self.noglob,
            "nounset" => &mut self.nounset,
            "pipefail" => &mut self.pipefail,
            "xtrace" => &mut self.xtrace,
            _ => return None,
        })
    }

    /// Turn a `set -o` option on or off; false when there is no such option.
    fn set_option(&mut self, name: &str, enabled: bool) -> bool {
        self.set_slot(name).map(|slot| *slot = enabled).is_some()
    }

    /// Run this new shell as `sh args...` does: `sh [options] [script [args...]]`,
    /// `sh [options] -c commands [name [args...]]`, or commands from `stdin` (also `-s [args...]`).
    /// `self.arg0` is the name it was started by.
    pub fn invoke(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut commands, mut from_stdin) = (false, false);
        // As bash has it when it is started as `sh`
        self.shopts.inherit_errexit = self.arg0.rsplit('/').next() != Some("bash");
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
        match super::read_script(file, &path, stderr) {
            Ok(script) => {
                self.arg0 = file.clone();
                self.frames = Rc::new(vec![super::Frame { name: "main".into(), source: file.as_str().into(), line: 0 }]);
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
        [('a', self.allexport), ('e', self.errexit), ('f', self.noglob), ('u', self.nounset), ('x', self.xtrace), ('E', self.errtrace)].iter().filter(|(_, on)| *on).map(|(c, _)| c).collect()
    }

    pub(super) fn options(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if args.is_empty() {
            self.list_variables(stdout);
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
                match self.find_program(name) {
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
        let mut assigned = self.assign_or_say(name, option, stderr);
        assigned &= self.assign_or_say("OPTIND", index.to_string(), stderr);
        match value {
            Some(value) => assigned &= self.assign_or_say("OPTARG", value, stderr),
            None => { Rc::make_mut(&mut self.env).remove("OPTARG"); }
        }
        if assigned { rc } else { 2 }
    }

    /// `mapfile [-t] [-d delimiter] [array]`: the lines of its input as an array.
    pub(super) fn mapfile(&mut self, args: &[String], stdin: &[u8], stderr: &mut Vec<u8>) -> i32 {
        let (found, names) = match crate::text::options(args, "t", "d") {
            Ok(parsed) => parsed,
            Err(e) => {
                // No program stands in for a builtin
                crate::support::take_unsupported();
                let _ = writeln!(stderr, "sh: mapfile: {e}");
                return 2;
            }
        };
        let strip = found.iter().any(|(c, _)| *c == 't');
        let end = found.iter().rev().find(|(c, _)| *c == 'd').map_or(b'\n', |(_, value)| value.bytes().next().unwrap_or(0));
        let name = names.first().map_or("MAPFILE", String::as_str);
        if !identifier(name) || names.len() > 1 {
            let _ = writeln!(stderr, "mapfile: usage: mapfile [-t] [-d delimiter] [array]");
            return 2;
        }
        let target = self.target(name);
        let name = target.as_deref().unwrap_or(name);
        let lines = stdin.get(self.input_offset..).unwrap_or_default().split_inclusive(|b| *b == end);
        let array = lines.map(|l| String::from_utf8_lossy(if strip { l.strip_suffix(&[end]).unwrap_or(l) } else { l }).into_owned()).enumerate().collect();
        self.input_offset = stdin.len();
        if self.is_readonly(name) {
            let _ = writeln!(stderr, "mapfile: {name}: readonly variable");
            return 1;
        }
        self.forget(name);
        Rc::make_mut(&mut self.arrays).insert(name.into(), array);
        0
    }

    /// `read [-r] [-p prompt] [-d delimiter] [-a array] [name...]`
    pub(super) fn read_line(&mut self, args: &[String], stdin: &[u8], stderr: &mut Vec<u8>) -> i32 {
        let (mut raw, mut delimiter, mut array, mut from, mut most) = (false, b'\n', None, None, usize::MAX);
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
                    'n' => match value.parse() {
                        Ok(n) => most = n,
                        Err(_) => {
                            let _ = writeln!(stderr, "read: {value}: invalid number");
                            return 1;
                        }
                    },
                    'u' => match value.parse::<u8>().ok().and_then(|fd| self.reader(fd)) {
                        Some(file) => from = Some(file),
                        None => {
                            let _ = writeln!(stderr, "read: {value}: invalid file descriptor");
                            return 1;
                        }
                    },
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
        // `-u` reads its descriptor's file instead of the input
        let data = from.as_ref().map(|file| self.rest(file));
        let outer = self.input_offset;
        if data.is_some() { self.input_offset = 0; }
        let stdin = data.as_deref().unwrap_or(stdin);
        // Characters a backslash quoted separate nothing
        let mut text: Vec<(u8, bool)> = Vec::new();
        let mut ended = false;
        // `-n` counts characters, which are bytes where the locale says so
        let locale = ["LC_ALL", "LC_CTYPE", "LANG"].iter().map(|name| self.value_of(name)).find(|value| !value.is_empty());
        let bytewise = locale.is_some_and(|value| matches!(&*value, "C" | "POSIX"));
        while let Some(&b) = stdin.get(self.input_offset) {
            if most == 0 && (bytewise || b & 0xc0 != 0x80) {
                ended = true;
                break;
            }
            self.input_offset += 1;
            if b == 0 && delimiter != 0 { continue; }
            if b != delimiter && (bytewise || b & 0xc0 != 0x80) { most = most.saturating_sub(1); }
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
        ended |= most == 0;
        if let Some(file) = &from {
            let read = std::mem::replace(&mut self.input_offset, outer);
            self.took(file, read);
        }
        let string = |part: &[(u8, bool)]| String::from_utf8_lossy(&part.iter().map(|(b, _)| *b).collect::<Vec<_>>()).into_owned();
        if names.is_empty() && array.is_none() {
            return i32::from(!self.assign_or_say("REPLY", string(&text), stderr) || !ended);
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
            let array = self.target(&array).unwrap_or(array);
            if self.is_readonly(&array) {
                let _ = writeln!(stderr, "read: {array}: readonly variable");
                return 1;
            }
            self.forget(&array);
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
            if !self.assign_or_say(name, value, stderr) { return 1; }
        }
        i32::from(!ended)
    }
}
