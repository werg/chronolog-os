//! State scoped to one interpreter, and the builtins that read it.
use super::sdk;
use crate::input::Input;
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
pub(super) const SET_OPTIONS: [&str; 9] = ["allexport", "errexit", "errtrace", "monitor", "noclobber", "noglob", "nounset", "pipefail", "xtrace"];

/// The `set -o` name of a one-letter option.
fn flag_name(letter: char) -> Option<&'static str> {
    Some(match letter {
        'e' => "errexit",
        'u' => "nounset",
        'x' => "xtrace",
        'f' => "noglob",
        'a' => "allexport",
        'E' => "errtrace",
        'm' => "monitor",
        'C' => "noclobber",
        _ => return None,
    })
}

/// Puts the terminal back into the mode it had.
struct Restore(i32, sdk::TtyMode);
impl Drop for Restore {
    fn drop(&mut self) { sdk::tty_set(self.0, &self.1, false); }
}

impl Shell {
    pub(super) fn child(&self) -> Self {
        let mut child = self.clone();
        child.exit_requested = None;
        child.return_requested = None;
        child.exit_trap = None;
        if !child.errtrace { child.error_trap = None; }
        child.inherited_traps();
        child.is_process = false;
        child.of_own = false;
        child.substitution_status = None;
        child.command_string = false;
        child.late = Rc::default();
        child.jobs_before = child.background.len();
        child.inside = true;
        child.part = super::fds::new_id();
        child.collects = None;
        child.beside = None;
        child.argv0 = None;
        child
    }

    /// A child whose input is another one, or only what is left of this one's.
    pub(super) fn child_of_rest(&self) -> Self {
        let mut child = self.child();
        child.own_input = None;
        child
    }

    pub fn run_script(
        &mut self,
        script: &str,
        stdin: &Rc<Input>,
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let status = self.eval(script, stdin, stdout, stderr);
        self.finish(status, stdin, stdout, stderr)
    }

    pub(super) fn finish(
        &mut self,
        status: i32,
        stdin: &Rc<Input>,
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
            self.settle_sinks(&files, stdout, stderr);
            {
                let _dir = super::sdk::DirGuard::save();
                let mut outer = self.child();
                outer.to = to;
                files.finish(&outer, stdout, stderr);
            }
            self.sync_cwd();
        }
        self.settle_at_end(stdout, stderr);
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
        if let Some(words) = words { names.extend(self.expand_single(&words, &Input::none(), stderr).split_whitespace().map(str::to_string)); }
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
            "monitor" => &mut self.monitor,
            "noclobber" => &mut self.noclobber,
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
    pub fn invoke(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if args.len() == 1 && args[0] == "--version" {
            let _ = writeln!(stdout, "{}", crate::support::version("sh"));
            return 0;
        }
        let (mut commands, mut from_stdin) = (false, false);
        // As bash has it when it is started as `sh`
        self.shopts.inherit_errexit = self.arg0.rsplit('/').next() != Some("bash");
        let mut i = 0;
        let mut session = super::interactive::Options { login: self.arg0.starts_with('-'), ..Default::default() };
        let mut asked = false;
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
            match arg {
                "--login" => session.login = true,
                "--noprofile" => session.noprofile = true,
                "--norc" => session.norc = true,
                "--rcfile" | "--init-file" => {
                    session.rcfile = args.get(i).cloned();
                    i += 1;
                }
                "--posix" | "--noediting" => {}
                _ => {}
            }
            if matches!(arg, "--login" | "--noprofile" | "--norc" | "--rcfile" | "--init-file" | "--posix" | "--noediting") {
                continue;
            }
            for ch in arg[1..].chars() {
                let known = match ch {
                    'c' if enabled => { commands = true; true }
                    's' if enabled => { from_stdin = true; true }
                    'l' if enabled => { session.login = true; true }
                    'i' if enabled => { asked = true; true }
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
        let terminal = std::io::IsTerminal::is_terminal(&std::io::stdin()) && std::io::IsTerminal::is_terminal(&std::io::stderr());
        // Only the shell that is this program's own may take the terminal
        let alone = self.is_process && !self.captured;
        if std::io::IsTerminal::is_terminal(&std::io::stdout()) || std::io::IsTerminal::is_terminal(&std::io::stderr()) { self.ctl.seen.set(cfg!(target_os = "wasi")); }
        if alone && (asked || !commands && (operands.is_empty() || from_stdin) && terminal && std::io::IsTerminal::is_terminal(&std::io::stdin())) {
            if commands {
                session.command = operands.first().cloned();
                self.pos_args = operands.get(2..).unwrap_or_default().to_vec();
            } else {
                self.pos_args = operands.to_vec();
            }
            return self.interact(session, stdin, stdout, stderr);
        }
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
            self.reads_input = true;
            let script = String::from_utf8_lossy(stdin).into_owned();
            stdin.settle();
            return self.run_script(&script, &Input::none(), stdout, stderr);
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
        // Commands are always remembered by name (`h`) and braces expanded (`B`)
        [('a', self.allexport), ('e', self.errexit), ('f', self.noglob), ('h', true), ('i', self.ctl.interactive.get()), ('m', self.monitor), ('n', false),
            ('u', self.nounset), ('x', self.xtrace), ('B', true), ('C', self.noclobber), ('E', self.errtrace), ('c', self.command_string), ('s', self.reads_input && !self.command_string)]
            .iter().filter(|(_, on)| *on).map(|(c, _)| c).collect()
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
    pub(super) fn command(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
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
                let runs = fs::metadata(&path).is_ok_and(|m| m.is_file()) && crate::access::access(&path) & crate::access::EXECUTE != 0;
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
    pub(super) fn mapfile(&mut self, args: &[String], stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> i32 {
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
        let lines = stdin.split_inclusive(|b| *b == end);
        let array = lines.map(|l| String::from_utf8_lossy(if strip { l.strip_suffix(&[end]).unwrap_or(l) } else { l }).into_owned()).enumerate().collect();
        if self.is_readonly(name) {
            let _ = writeln!(stderr, "mapfile: {name}: readonly variable");
            return 1;
        }
        self.forget(name);
        Rc::make_mut(&mut self.arrays).insert(name.into(), array);
        0
    }

    /// `read [-r] [-p prompt] [-d delimiter] [-n characters] [-t seconds] [-u descriptor] [-a array] [name...]`
    pub(super) fn read_line(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut raw, mut delimiter, mut array, mut from, mut most, mut within) = (false, b'\n', None, None, usize::MAX, None);
        let (mut silent, mut prompt) = (false, String::new());
        let mut i = 0;
        while let Some(arg) = args.get(i).filter(|a| a.len() > 1 && a.starts_with('-')) {
            i += 1;
            if arg == "--" { break; }
            for (at, flag) in arg[1..].char_indices() {
                if matches!(flag, 'r' | 's') {
                    raw |= flag == 'r';
                    silent |= flag == 's';
                    continue;
                }
                let mut value = arg[at + 2..].to_string();
                if value.is_empty() {
                    value = args.get(i).cloned().unwrap_or_default();
                    i += 1;
                }
                match flag {
                    'p' => prompt = value,
                    'd' => delimiter = value.bytes().next().unwrap_or(0),
                    'a' => array = Some(value),
                    't' => match value.parse::<f64>() {
                        Ok(seconds) if seconds >= 0.0 => within = Some(seconds),
                        _ => {
                            let _ = writeln!(stderr, "sh: read: {value}: invalid timeout specification");
                            return 1;
                        }
                    },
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
        let shells = stdin;
        let stdin = from.as_ref().unwrap_or(stdin);
        // `-t 0` only asks
        if within == Some(0.0) { return i32::from(stdin.ready(Some(0.0)) == Some(false)); }
        // At a terminal the prompt is shown, and `-s` and `-n` set its mode while this reads
        let tty = stdin.fd().filter(|_| from.is_none() && self.ctl.seen.get());
        let mode = tty.and_then(|tty| sdk::tty_get(tty).map(|mode| (tty, mode)));
        let _restore = mode.map(|(tty, mode)| {
            self.write_out(stdout, stderr);
            let _ = std::io::stderr().write_all(prompt.as_bytes()).and_then(|()| std::io::stderr().flush());
            let mut own = mode;
            if silent { own.lflag &= !(sdk::ECHO | sdk::ECHONL); }
            if most != usize::MAX || delimiter != b'\n' {
                own.lflag &= !sdk::ICANON;
                own.cc[sdk::VMIN] = 1;
                own.cc[sdk::VTIME] = 0;
            }
            sdk::tty_set(tty, &own, false);
            Restore(tty, mode)
        });
        let began = std::time::Instant::now();
        let mut late = false;
        // Characters a backslash quoted separate nothing
        let mut text: Vec<(u8, bool)> = Vec::new();
        let mut ended = false;
        // `-n` counts characters, which are bytes where the locale says so
        let locale = ["LC_ALL", "LC_CTYPE", "LANG"].iter().map(|name| self.value_of(name)).find(|value| !value.is_empty());
        let bytewise = locale.is_some_and(|value| matches!(&*value, "C" | "POSIX"));
        // How many bytes the character still has that the last one began
        let mut more = 0u32;
        // What there is to say goes out before this waits for more input
        if !stdout.is_empty() && stdin.fd().is_some() && stdin.ready(Some(0.0)) == Some(false) { self.write_out(stdout, stderr); }
        while most > 0 || more > 0 {
            if within.is_some() || self.is_process && !self.traps.is_empty() || self.ctl.interactive.get() {
                match stdin.ready(within.map(|seconds| seconds - began.elapsed().as_secs_f64())) {
                    Some(true) => {}
                    Some(false) => {
                        late = true;
                        break;
                    }
                    // Its trap runs now, and then it reads on. Where it cannot be told what is there, reading does.
                    None => {
                        let taken = self.take_signals(shells, stdout, stderr);
                        // Ctrl-C ends it
                        if self.ctl.interrupted.get() { return 130; }
                        if taken.is_some() {
                            self.write_out(stdout, stderr);
                            if self.exit_requested.is_some() { return 1; }
                            continue;
                        }
                    }
                }
            }
            let Some(b) = stdin.next() else { break };
            if b == 0 && delimiter != 0 { continue; }
            if more > 0 && b & 0xc0 != 0x80 {
                more = 0;
                stdin.back();
                continue;
            }
            more = more.saturating_sub(1);
            if b != delimiter && (bytewise || b & 0xc0 != 0x80) {
                most = most.saturating_sub(1);
                if !bytewise && b >= 0xc0 { more = b.leading_ones().min(4) - 1; }
            }
            if b == delimiter {
                ended = true;
                break;
            }
            if !raw && b == b'\\' {
                if let Some(next) = stdin.next() {
                    if next != b'\n' { text.push((next, true)); }
                }
            } else {
                text.push((b, false));
            }
        }
        ended |= most == 0;
        // As if SIGALRM had ended it
        let failed = if late { 142 } else { i32::from(!ended) };
        let string = |part: &[(u8, bool)]| String::from_utf8_lossy(&part.iter().map(|(b, _)| *b).collect::<Vec<_>>()).into_owned();
        if names.is_empty() && array.is_none() {
            return if self.assign_or_say("REPLY", string(&text), stderr) { failed } else { 1 };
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
            return failed;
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
        failed
    }
}
