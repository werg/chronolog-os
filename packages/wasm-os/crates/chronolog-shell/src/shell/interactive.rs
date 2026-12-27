//! A shell that somebody types at: its startup files, prompts, line editing, completion and history.
use super::control::{Control, SIGINT};
use super::{lookup, syntax, tokenize, Shell, Token, OPEN_DOCUMENT};
use crate::editor::{self, Editor, Outcome};
use crate::input::Input;
use chronolog_proc_sdk as sdk;
use std::cell::Cell;
use std::io::{Read, Write};
use std::mem::ManuallyDrop;
use std::rc::Rc;

/// How the shell was asked to start.
#[derive(Default)]
pub(super) struct Options {
    pub login: bool,
    pub norc: bool,
    pub noprofile: bool,
    pub rcfile: Option<String>,
    /// `-i -c commands`
    pub command: Option<String>,
}

const SIGHUP: i32 = 1;
const SIGTTIN: i32 = 21;
const SIGWINCH: i32 = 28;

enum Line {
    Text(String),
    Eof,
    /// Ctrl-C
    Cancel,
}

enum Got {
    Byte(u8),
    Signal,
    Eof,
}

fn read_byte() -> Got {
    use std::os::fd::FromRawFd;
    let mut stdin = ManuallyDrop::new(unsafe { std::fs::File::from_raw_fd(0) });
    let mut byte = [0];
    loop {
        return match stdin.read(&mut byte) {
            Ok(1) => Got::Byte(byte[0]),
            Ok(_) => Got::Eof,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Got::Signal,
            Err(_) => Got::Eof,
        };
    }
}

/// Whether more is typed already.
fn more_typed() -> bool {
    let mut asked = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
    (unsafe { libc::poll(&mut asked, 1, 0) }) > 0
}

fn say(text: &str) {
    let mut to = std::io::stderr();
    let _ = to.write_all(text.as_bytes()).and_then(|()| to.flush());
}

/// Whether `text`, lines that were typed, is only the beginning of a command.
pub(super) fn incomplete(text: &str) -> bool {
    let line = text.strip_suffix('\n').unwrap_or(text);
    if (line.len() - line.trim_end_matches('\\').len()) % 2 == 1 { return true; }
    let tokens = tokenize(text);
    // A quote or a parenthesis that nothing closes
    if tokens.contains(&Token::Invalid) || OPEN_DOCUMENT.get() { return true; }
    if matches!(tokens.iter().rev().find(|t| **t != Token::Newline), Some(Token::Pipe | Token::AndIf | Token::OrIf)) { return true; }
    let mut pos = 0;
    loop {
        let at = syntax::skip_until(&tokens, pos, &["if", "while", "until", "for", "select", "case", "{"]);
        let Some(Token::Word(word)) = tokens.get(at) else { return false };
        let end = match word.as_str() { "if" => "fi", "case" => "esac", "{" => "}", _ => "done" };
        let closed = syntax::skip_until(&tokens, at + 1, &[end]);
        if closed >= tokens.len() { return true; }
        pos = closed + 1;
    }
}

/// The lines of one command as one entry of the history, as bash joins them.
pub(super) fn one_line(text: &str) -> String {
    let text = text.trim_end_matches('\n');
    let mut out = String::new();
    for line in text.split('\n') {
        if out.is_empty() {
            out += line;
            continue;
        }
        let inside = tokenize(&format!("{out}\n")).contains(&Token::Invalid) || out.contains("<<");
        let before = out.trim_end();
        let joins = ["|", "&&", "||", "(", "{", ";", "&"].iter().any(|end| before.ends_with(end))
            || before.split_whitespace().next_back().is_some_and(|w| matches!(w, "do" | "then" | "else" | "in"));
        if inside { out.push('\n'); } else if before.ends_with('\\') { out.truncate(before.len() - 1); } else { out += if joins { " " } else { "; " }; }
        out += line;
    }
    out
}

/// What the escapes of a prompt stand for, before it is expanded. \x03 to \x05 keep `$`, a backquote and a
/// backslash from the expansion, and \x01 to \x02 is what takes no room.
fn escapes(prompt: &str, value: &dyn Fn(char) -> Option<String>) -> String {
    let kept = |text: String| text.replace('\\', "\x05").replace('$', "\x03").replace('`', "\x04");
    let mut out = String::new();
    let mut chars = prompt.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let Some(next) = chars.next() else {
            out.push('\x05');
            break;
        };
        match next {
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            'a' => out.push('\x07'),
            'e' => out.push('\x1b'),
            '[' => out.push('\x01'),
            ']' => out.push('\x02'),
            '\\' => out.push('\x05'),
            '0'..='7' => {
                let mut code = next.to_digit(8).unwrap_or(0);
                for _ in 0..2 {
                    let Some(digit) = chars.peek().and_then(|c| c.to_digit(8)) else { break };
                    chars.next();
                    code = code * 8 + digit;
                }
                out.extend(char::from_u32(code));
            }
            '$' if value('$').as_deref() == Some("$") => out.push('\x03'),
            _ => match value(next) {
                Some(text) => out += &kept(text),
                None => {
                    out.push('\x05');
                    out.push(next);
                }
            },
        }
    }
    out
}

impl Shell {
    /// Run this shell for somebody at a terminal, until `exit` or the end of the input.
    pub(super) fn interact(&mut self, options: Options, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        // It is a session of its own, also as a job of another shell
        self.ctl = Rc::new(Control {
            direct: Cell::new(cfg!(target_os = "wasi")),
            seen: Cell::new(cfg!(target_os = "wasi")),
            ids: Cell::new([self.to[0].id, self.to[1].id]),
            ..Control::default()
        });
        self.ctl.interactive.set(true);
        self.ctl.login.set(options.login);
        self.shopts.expand_aliases = true;
        self.command_string = options.command.is_some();
        self.reads_input = true;
        self.monitor = false;
        let tty = [0, 2].into_iter().find(|&fd| sdk::tty_get(fd).is_some());
        let mut before = None;
        if let Some(tty) = tty {
            // Started in the background, it waits to be brought to the front
            sdk::take_signals(0, 0, 0);
            while let (Some(front), Some(own)) = (sdk::tty_group(tty), sdk::process_group()) {
                if front == own || front == 0 { break; }
                sdk::kill(0, SIGTTIN);
                sdk::sleep(0.01, false);
            }
            let original = sdk::tty_group(tty);
            self.ctl.terminal.set(Some(tty));
            self.ctl.mode.set(sdk::tty_get(tty));
            self.monitor = true;
            self.tell_signals();
            let [own, _] = super::jobs::own_ids();
            sdk::set_process_group(0, 0);
            let group = sdk::process_group().unwrap_or(own);
            self.ctl.group.set(group);
            sdk::tty_set_group(tty, group);
            before = original;
        } else {
            self.tell_signals();
        }
        let canonical = tty.and_then(sdk::tty_get).is_none_or(|mode| mode.lflag & sdk::ICANON != 0);
        let name = self.arg0.rsplit('/').next().unwrap_or("sh").trim_start_matches('-').to_string();
        let bash = name == "bash";
        for (name, value) in [("PS1", "\\w $ "), ("PS2", "> ")] {
            if !self.has_value(name) { let _ = self.assign(name, value.into()); }
        }
        if !self.has_value("HISTFILE") {
            if let Some(home) = self.env.get("HOME") {
                let file = format!("{}/.{}_history", home.trim_end_matches('/'), if bash { "bash" } else { "sh" });
                let _ = self.assign("HISTFILE", file);
            }
        }
        self.startup(&options, bash, stdin, stdout, stderr);
        let history: Vec<String> = self.history_file().and_then(|path| std::fs::read_to_string(path).ok())
            .map(|text| text.lines().map(str::to_string).collect()).unwrap_or_default();
        *self.ctl.history.borrow_mut() = history;
        let status = match &options.command {
            Some(command) => {
                let command = command.clone();
                self.eval(&command, stdin, stdout, stderr)
            }
            None => self.converse(canonical, stdout, stderr),
        };
        self.save_history();
        self.ctl.interrupted.set(false);
        self.exit_requested = None;
        let status = self.finish(status, stdin, stdout, stderr);
        self.write_out(stdout, stderr);
        if let (Some(tty), Some(group)) = (tty, before) { sdk::tty_set_group(tty, group); }
        self.exit_requested = Some(status);
        status
    }

    fn startup(&mut self, options: &Options, bash: bool, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let home = self.env.get("HOME").cloned().unwrap_or_default();
        let at = |name: &str| format!("{}/{name}", home.trim_end_matches('/'));
        let mut files = Vec::new();
        if options.login {
            if !options.noprofile {
                files.push("/etc/profile".into());
                let names: &[&str] = if bash { &[".bash_profile", ".bash_login", ".profile"] } else { &[".profile"] };
                files.extend(names.iter().map(|name| at(name)).find(|path| std::path::Path::new(path).is_file()));
            }
        } else if bash {
            if !options.norc { files.push(options.rcfile.clone().unwrap_or_else(|| at(".bashrc"))); }
        } else if self.has_value("ENV") {
            let value = self.value_of("ENV").into_owned();
            files.push(self.expand_heredoc(&value, stdin, stderr));
        }
        for file in files {
            let path = crate::coreutils::resolve_path(&self.cwd, &file);
            let Ok(script) = std::fs::read_to_string(path) else { continue };
            self.eval(&script, stdin, stdout, stderr);
            self.return_requested = None;
            self.write_out(stdout, stderr);
            if self.exit_requested.is_some() && self.ctl.exits.get() { break; }
            self.exit_requested = None;
        }
    }

    fn history_file(&self) -> Option<String> {
        let file = self.value_of("HISTFILE").into_owned();
        (!file.is_empty()).then(|| crate::coreutils::resolve_path(&self.cwd, &file))
    }

    fn history_size(&self) -> usize {
        self.value_of("HISTSIZE").parse().unwrap_or(500)
    }

    fn remember(&mut self, text: &str) {
        let line = one_line(text);
        if line.trim().is_empty() { return; }
        let control = self.value_of("HISTCONTROL").into_owned();
        let has = |word: &str| control.split(':').any(|w| w == word || w == "ignoreboth");
        let size = self.history_size();
        let mut history = self.ctl.history.borrow_mut();
        if has("ignorespace") && line.starts_with(' ') || has("ignoredups") && history.last() == Some(&line) { return; }
        history.push(line);
        let extra = history.len().saturating_sub(size);
        history.drain(..extra);
    }

    fn save_history(&self) {
        let Some(path) = self.history_file() else { return };
        let history = self.ctl.history.borrow();
        if history.is_empty() { return; }
        let _ = std::fs::write(path, history.iter().map(|line| format!("{line}\n")).collect::<String>());
    }

    /// Read commands and run them: the status the shell ends with.
    fn converse(&mut self, canonical: bool, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let mut kill = Vec::new();
        // That there are stopped jobs was said, and the next `exit` goes through
        let mut warned = false;
        let mut size = None;
        // Lines that came with the one before, as a paste does
        let mut ahead = std::collections::VecDeque::<String>::new();
        loop {
            if ahead.is_empty() {
                self.report_jobs(stdout, stderr);
                self.write_out(stdout, stderr);
                self.check_size(&mut size);
                if self.has_value("PROMPT_COMMAND") {
                    let command = self.value_of("PROMPT_COMMAND").into_owned();
                    self.quietly(|shell| shell.eval(&command, &Input::own(), stdout, stderr));
                    self.write_out(stdout, stderr);
                }
            }
            let mut text = String::new();
            let typed = loop {
                let read = match ahead.pop_front() {
                    Some(line) => Line::Text(line),
                    None => {
                        let prompt = self.prompt(if text.is_empty() { "PS1" } else { "PS2" }, stdout, stderr);
                        self.read_command_line(&prompt, canonical, &mut kill, stdout, stderr)
                    }
                };
                match read {
                    Line::Text(lines) => {
                        let (line, rest) = lines.split_once('\n').unwrap_or((&lines, ""));
                        if !rest.is_empty() {
                            for later in rest.trim_end_matches('\n').split('\n').rev() { ahead.push_front(later.to_string()); }
                        }
                        text += line;
                        text.push('\n');
                        if !incomplete(&text) { break Line::Text(String::new()); }
                    }
                    Line::Eof if !text.is_empty() => {
                        say("sh: syntax error: unexpected end of file\n");
                        self.last_status = 2;
                        break Line::Cancel;
                    }
                    other => break other,
                }
            };
            match typed {
                Line::Cancel => {
                    ahead.clear();
                    if text.is_empty() { self.last_status = 128 + SIGINT; }
                    continue;
                }
                Line::Eof => {
                    say(if self.ctl.login.get() { "logout\n" } else { "exit\n" });
                    if !warned && self.has_stopped_jobs() {
                        say("There are stopped jobs.\n");
                        warned = true;
                        self.last_status = 1;
                        continue;
                    }
                    return self.last_status;
                }
                Line::Text(_) => {}
            }
            self.check_size(&mut size);
            self.remember(&text);
            self.ctl.interrupted.set(false);
            self.ctl.exits.set(false);
            self.eval(&text, &Input::own(), stdout, stderr);
            self.write_out(stdout, stderr);
            if self.ctl.interrupted.replace(false) {
                ahead.clear();
                sdk::forget(SIGINT);
                self.last_status = 128 + SIGINT;
                self.exit_requested = None;
            }
            self.return_requested = None;
            self.jump = None;
            self.loops = 0;
            match self.exit_requested.take() {
                Some(code) if self.ctl.exits.get() => {
                    if !warned && self.has_stopped_jobs() {
                        say("There are stopped jobs.\n");
                        warned = true;
                        self.last_status = 1;
                        continue;
                    }
                    return code;
                }
                // An error does not end a shell that somebody is at
                Some(code) => self.last_status = code,
                None => {}
            }
            warned = false;
        }
    }

    /// Do something without changing `$?` and `PIPESTATUS`.
    fn quietly<T>(&mut self, run: impl FnOnce(&mut Self) -> T) -> T {
        let (status, pipes) = (self.last_status, self.pipe_status.clone());
        let out = run(self);
        self.last_status = status;
        self.pipe_status = pipes;
        self.exit_requested = None;
        out
    }

    /// `checkwinsize`: COLUMNS and LINES, when the terminal's size is another.
    fn check_size(&mut self, size: &mut Option<(u16, u16)>) {
        let Some(mode) = self.ctl.terminal.get().and_then(sdk::tty_get) else { return };
        if *size == Some((mode.cols, mode.rows)) || mode.cols == 0 { return; }
        *size = Some((mode.cols, mode.rows));
        let _ = self.assign("COLUMNS", mode.cols.to_string());
        let _ = self.assign("LINES", mode.rows.to_string());
    }

    /// The prompt that the variable `name` asks for.
    fn prompt(&mut self, name: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> String {
        let raw = self.value_of(name).into_owned();
        let user = self.identity.user.clone();
        let root = self.identity.uid == "0";
        let cwd = self.cwd.clone();
        let home = self.env.get("HOME").filter(|h| h.len() > 1).cloned();
        let short = match home.as_deref().and_then(|h| cwd.strip_prefix(h)).filter(|rest| rest.is_empty() || rest.starts_with('/')) {
            Some(rest) => format!("~{rest}"),
            None => cwd.clone(),
        };
        let time = |shell: &mut Self, format: &str| {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            shell.quietly(|shell| shell.child().dispatch("date", &[format!("+{format}")], &Input::none(), &mut out, &mut err));
            String::from_utf8_lossy(&out).trim_end().to_string()
        };
        let mut times = std::collections::BTreeMap::new();
        for (letter, format) in [('d', "%a %b %d"), ('t', "%H:%M:%S"), ('T', "%I:%M:%S"), ('@', "%I:%M %p"), ('A', "%H:%M")] {
            if raw.contains(&format!("\\{letter}")) { times.insert(letter, time(self, format)); }
        }
        let jobs = self.ctl.jobs.borrow().list.len().to_string();
        let number = (self.ctl.history.borrow().len() + 1).to_string();
        let shell = self.arg0.rsplit('/').next().unwrap_or("sh").trim_start_matches('-').to_string();
        let text = escapes(&raw, &|c| Some(match c {
            'u' => user.clone(),
            'h' | 'H' => crate::unix::HOSTNAME.to_string(),
            'w' => short.clone(),
            'W' => if short == "~" { short.clone() } else { cwd.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or("/").to_string() },
            '$' => if root { "#" } else { "$" }.to_string(),
            'j' => jobs.clone(),
            '!' | '#' => number.clone(),
            's' => shell.clone(),
            'v' => "5.2".into(),
            _ => return times.get(&c).cloned(),
        }));
        let text = if self.shopts.promptvars && text.contains(['$', '`', '\\']) {
            self.quietly(|shell| {
                let mut errors = Vec::new();
                let out = shell.expand_heredoc(&text, &Input::none(), &mut errors);
                stderr.extend(errors);
                out
            })
        } else {
            text
        };
        self.write_out(stdout, stderr);
        text.replace('\x03', "$").replace('\x04', "`").replace('\x05', "\\")
    }

    /// Show `prompt` and read one line.
    fn read_command_line(&mut self, prompt: &str, canonical: bool, kill: &mut Vec<char>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Line {
        let dumb = self.value_of("TERM") == "dumb";
        let tty = self.ctl.terminal.get();
        let mode = tty.and_then(sdk::tty_get);
        let Some((tty, mode)) = tty.zip(mode).filter(|_| !dumb && canonical) else { return self.plain_line(prompt) };
        let mut raw = mode;
        raw.lflag &= !(sdk::ICANON | sdk::ECHO | sdk::ECHONL | sdk::ISIG | sdk::IEXTEN);
        raw.iflag &= !(sdk::ICRNL | sdk::INLCR | sdk::IGNCR | sdk::IXON);
        raw.cc[sdk::VMIN] = 1;
        raw.cc[sdk::VTIME] = 0;
        self.ctl.editing.set(true);
        self.tell_signals();
        sdk::tty_set(tty, &raw, false);
        let line = self.edit(prompt, tty, kill, stdout, stderr);
        sdk::tty_set(tty, &mode, false);
        self.ctl.editing.set(false);
        self.tell_signals();
        line
    }

    /// A line as the terminal gives it, without editing here.
    fn plain_line(&mut self, prompt: &str) -> Line {
        let shown = prompt.replace(['\x01', '\x02'], "");
        say(&shown);
        let echo = self.ctl.terminal.get().and_then(sdk::tty_get);
        let cooked = echo.is_some_and(|mode| mode.lflag & sdk::ICANON != 0);
        let mut line = Vec::new();
        loop {
            match read_byte() {
                Got::Byte(b'\n') => break,
                Got::Byte(b'\r') if !cooked => break,
                Got::Byte(4) if !cooked && line.is_empty() => return Line::Eof,
                Got::Byte(0x7f | 8) if !cooked => { line.pop(); }
                Got::Byte(b) => line.push(b),
                Got::Signal => {
                    if sdk::forget(SIGINT) {
                        say("\n");
                        return Line::Cancel;
                    }
                    sdk::forget(SIGWINCH);
                }
                Got::Eof if line.is_empty() => return Line::Eof,
                Got::Eof => break,
            }
        }
        Line::Text(String::from_utf8_lossy(&line).into_owned())
    }

    fn columns(&self, tty: i32) -> usize {
        sdk::tty_get(tty).map(|mode| usize::from(mode.cols)).filter(|&cols| cols > 0).unwrap_or(80)
    }

    fn edit(&mut self, prompt: &str, tty: i32, kill: &mut Vec<char>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Line {
        let mut editor = Editor::new(self.ctl.history.borrow().clone(), std::mem::take(kill));
        let mut cols = self.columns(tty);
        say("\x1b[?2004h");
        say(&editor.draw(prompt, cols));
        // What is typed on is drawn once
        let mut stale = false;
        let line = loop {
            if stale && !more_typed() {
                say(&editor.draw(prompt, cols));
                stale = false;
            }
            let first = match read_byte() {
                Got::Byte(b) => b,
                Got::Eof => break Line::Eof,
                Got::Signal => {
                    // The terminal may have another size. A trap on WINCH is run below.
                    if !self.traps.contains_key(&SIGWINCH) { sdk::forget(SIGWINCH); }
                    if cols != self.columns(tty) {
                        self.check_size(&mut None);
                        cols = self.columns(tty);
                        stale = true;
                    }
                    if sdk::forget(SIGINT) && !self.traps.contains_key(&SIGINT) {
                        say("^C\r\n");
                        break Line::Cancel;
                    }
                    if sdk::pending(SIGHUP) { break Line::Eof; }
                    self.take_signals(&Input::none(), stdout, stderr);
                    self.write_out(stdout, stderr);
                    continue;
                }
            };
            let key = editor::key(first, &mut || match read_byte() {
                Got::Byte(b) => Some(b),
                _ => None,
            });
            match editor.key(&key) {
                Outcome::Edit => stale = true,
                Outcome::Accept => {
                    editor.at = editor.chars.len();
                    say(&editor.draw(prompt, cols));
                    // A line that ends with a newline has left the cursor on the next one
                    if editor.chars.last() != Some(&'\n') { say("\r\n"); }
                    break Line::Text(editor.text());
                }
                // As bash, on a line after the prompt
                Outcome::Eof => {
                    say("\r\n");
                    break Line::Eof;
                }
                Outcome::Cancel => {
                    editor.at = editor.chars.len();
                    say(&editor.draw(prompt, cols));
                    say("^C\r\n");
                    break Line::Cancel;
                }
                Outcome::ClearScreen => {
                    say("\x1b[H\x1b[2J");
                    editor.moved();
                    stale = true;
                }
                Outcome::Complete => {
                    self.complete(&mut editor, prompt, cols);
                    stale = true;
                }
            }
        };
        say("\x1b[?2004l\r");
        *kill = std::mem::take(&mut editor.kill);
        line
    }

    /// Tab: add what the word before the cursor can only go on with, or list what it can.
    fn complete(&mut self, editor: &mut Editor, prompt: &str, cols: usize) {
        let before: String = editor.chars[..editor.at].iter().collect();
        let start = word_start(&before);
        let (lead, word) = before.split_at(start);
        let quote = word.chars().next().filter(|c| matches!(c, '"' | '\''));
        let typed = if quote.is_some() { word[1..].to_string() } else { unescape(word) };
        let lead = lead.trim_end();
        let command = lead.is_empty() || lead.ends_with(['|', ';', '&', '(', '`'])
            || lead.split_whitespace().next_back().is_some_and(|w| matches!(w, "then" | "do" | "else" | "if" | "while" | "sudo" | "time" | "!" | "{"));
        // What is found, by the text that takes the word's place, and as it is listed
        let mut found: Vec<(String, String)> = Vec::new();
        let variable = typed.rfind('$').filter(|&at| typed[at + 1..].trim_start_matches('{').bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric()));
        if let Some(at) = variable {
            let brace = typed[at + 1..].starts_with('{');
            let name = typed[at + 1..].trim_start_matches('{');
            let names = self.env.keys().chain(self.arrays.keys()).chain(self.assocs.keys()).filter(|n| n.starts_with(name));
            found.extend(names.map(|n| (format!("{}${}{n}{}", &typed[..at], if brace { "{" } else { "" }, if brace { "}" } else { "" }), n.clone())));
            // A variable that names a directory goes on into it
            if let [(text, name)] = &mut found[..] {
                let value = self.value_of(name).into_owned();
                if !value.is_empty() && std::path::Path::new(&crate::coreutils::resolve_path(&self.cwd, &value)).is_dir() { text.push('/'); }
            }
        } else if command && !typed.contains('/') {
            let mut names: Vec<String> = lookup::builtin_names().chain(crate::coreutils::COMMANDS.split_whitespace().map(str::to_string))
                .chain(self.functions.keys().cloned()).chain(self.aliases.keys().cloned()).chain(self.dynamic_packages.keys().cloned()).collect();
            for dir in self.value_of("PATH").split(':').filter(|dir| !matches!(*dir, "/bin" | "/usr/bin" | "")) {
                let Ok(entries) = std::fs::read_dir(crate::coreutils::resolve_path(&self.cwd, dir)) else { continue };
                names.extend(entries.filter_map(|e| e.ok()?.file_name().into_string().ok()));
            }
            found.extend(names.into_iter().filter(|n| n.starts_with(&typed)).map(|n| (n.clone(), n)));
        } else {
            let (dir, name) = typed.rfind('/').map_or(("", typed.as_str()), |at| typed.split_at(at + 1));
            let mut seen = dir.to_string();
            if let (Some(rest), Some(home)) = (dir.strip_prefix("~/"), self.env.get("HOME")) { seen = format!("{home}/{rest}"); }
            if seen.contains('$') { seen = self.quietly(|shell| shell.expand_heredoc(&seen, &Input::none(), &mut Vec::new())); }
            let path = crate::coreutils::resolve_path(&self.cwd, if seen.is_empty() { "." } else { &seen });
            if let Ok(entries) = std::fs::read_dir(&path) {
                for entry in entries.flatten() {
                    let Ok(file) = entry.file_name().into_string() else { continue };
                    if !file.starts_with(name) || file.starts_with('.') && !name.starts_with('.') { continue; }
                    let directory = std::fs::metadata(entry.path()).is_ok_and(|m| m.is_dir());
                    let slash = if directory { "/" } else { "" };
                    found.push((format!("{dir}{file}{slash}"), format!("{file}{slash}")));
                }
            }
            if typed == "~" { found = vec![("~/".into(), "~/".into())]; }
        }
        found.sort();
        found.dedup();
        let Some((first, _)) = found.first() else {
            say("\x07");
            return;
        };
        let mut common = first.clone();
        for (text, _) in &found {
            let same: usize = common.chars().zip(text.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a.len_utf8()).sum();
            common.truncate(same);
        }
        let single = found.len() == 1;
        if single || common.len() > typed.len() {
            let mut insert = match quote {
                Some(quote) => format!("{quote}{common}"),
                None if variable.is_some() => common.clone(),
                None => escape(&common),
            };
            if single && !common.ends_with('/') {
                if let Some(quote) = quote { insert.push(quote); }
                insert.push(' ');
            }
            let from = before[..start].chars().count();
            editor.chars.splice(from..editor.at, insert.chars());
            editor.at = from + insert.chars().count();
        } else if editor.tabbed {
            let (at, width) = (editor.at, cols);
            editor.at = editor.chars.len();
            say(&editor.draw(prompt, width));
            say("\r\n");
            editor.at = at;
            editor.moved();
            say(&columns(&found.iter().map(|(_, shown)| shown.as_str()).collect::<Vec<_>>(), width));
        } else {
            editor.tabbed = true;
            say("\x07");
        }
    }
}

/// Where the word at the end of `line` begins.
fn word_start(line: &str) -> usize {
    let (mut start, mut quote, mut escaped) = (0, None, false);
    for (at, c) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), '\\') | (None, '\\') => escaped = true,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, ' ' | '\t' | '\n' | '|' | ';' | '&' | '(' | ')' | '<' | '>' | '=' | '`') => start = at + 1,
            _ => {}
        }
    }
    start
}

fn unescape(word: &str) -> String {
    let mut chars = word.chars();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        if c == '\\' { out.extend(chars.next()); } else { out.push(c); }
    }
    out
}

fn escape(word: &str) -> String {
    let mut out = String::new();
    for (at, c) in word.chars().enumerate() {
        if " \t'\"\\$&|;<>()*?[]`!{}".contains(c) || at == 0 && c == '#' { out.push('\\'); }
        out.push(c);
    }
    out
}

/// Names in columns, down and then across, as bash lists what may complete a word.
fn columns(names: &[&str], width: usize) -> String {
    let wide = |name: &str| name.chars().map(editor::width).sum::<usize>();
    let cell = names.iter().map(|name| wide(name)).max().unwrap_or(0) + 2;
    let across = (width / cell).max(1);
    let down = names.len().div_ceil(across);
    let mut out = String::new();
    for row in 0..down {
        let cells: Vec<&&str> = names.iter().skip(row).step_by(down).collect();
        for (at, name) in cells.iter().enumerate() {
            out += name;
            if at + 1 < cells.len() { out += &" ".repeat(cell - wide(name)); }
        }
        out += "\r\n";
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_goes_on_while_something_is_open() {
        for open in ["echo 'a\n", "echo \"a\n", "echo $(\n", "ls |\n", "true &&\n", "echo a \\\n", "if true; then\n", "for x in 1; do\n",
            "while :; do echo; if x; then y; fi\n", "f() {\n", "{ echo a\n", "cat <<E\n", "cat <<E\nx\n", "case x in\n", "(cd /\n"] {
            assert!(incomplete(open), "{open:?}");
        }
        for whole in ["echo a\n", "if true; then echo; fi\n", "f() { :; }\n", "cat <<E\nx\nE\n", "echo 'a\nb'\n", "echo a \\\\\n", "echo if\n", "sleep 1 &\n",
            "case x in a) ;; esac\n", "fi\n", "\n"] {
            assert!(!incomplete(whole), "{whole:?}");
        }
    }

    #[test]
    fn lines_of_one_command_are_one_entry() {
        assert_eq!(one_line("for x in a b\ndo echo $x\ndone\n"), "for x in a b; do echo $x; done");
        assert_eq!(one_line("echo a |\ncat\n"), "echo a | cat");
        assert_eq!(one_line("echo 'a\nb'\n"), "echo 'a\nb'");
        assert_eq!(one_line("echo a \\\nb\n"), "echo a b");
    }

    #[test]
    fn prompts_and_completion() {
        let value = |c| Some(match c { 'w' => "~/a$b".into(), '$' => "$".into(), _ => return None });
        assert_eq!(escapes("\\[\\e[1m\\]\\w \\$ $(x) \\q", &value), "\x01\x1b[1m\x02~/a\x03b \x03 $(x) \x05q");
        assert_eq!(word_start("cat a\\ b"), 4);
        assert_eq!(word_start("echo \"a b"), 5);
        assert_eq!(word_start("x|gre"), 2);
        assert_eq!(escape("a b$c"), "a\\ b\\$c");
        assert_eq!(columns(&["aa", "b", "c"], 8), "aa  c\r\nb\r\n");
    }
}
