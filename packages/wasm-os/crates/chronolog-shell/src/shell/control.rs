//! Job control. With `set -m` each command that the shell starts as a process is a process group of its
//! own: the one in the foreground has the terminal, and can be stopped and brought back. What the shell does
//! itself is done in its own process, but for what may take long, which goes to a copy of it (`forks`).
use super::{fds, lookup, syntax, Shell, Token};
use crate::input::Input;
use chronolog_proc_sdk as sdk;
use chronolog_proc_sdk::Change;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::rc::Rc;

pub(super) const SIGINT: i32 = 2;
const SIGQUIT: i32 = 3;
const SIGTERM: i32 = 15;
const SIGHUP: i32 = 1;
const SIGPIPE: i32 = 13;
pub(super) const SIGCONT: i32 = 18;
const SIGSTOP: i32 = 19;
const SIGTTIN: i32 = 21;
const SIGTTOU: i32 = 22;
/// The stop signals that a shell with job control does nothing about: TSTP, TTIN and TTOU.
pub(super) const SHELL_IGNORES: u64 = 1 << 19 | 1 << 20 | 1 << 21;

/// The shell's own commands that start others.
const STARTS_OTHERS: [&str; 15] = ["env", "xargs", "time", "nice", "nohup", "setsid", "timeout", "command", "exec", "eval", "builtin", "find", "flock", ".", "source"];
/// The shell's own commands that may run long or read the terminal: each is a job of its own.
const LONG: [&str; 44] = ["sleep", "cat", "head", "tail", "sort", "uniq", "wc", "grep", "egrep", "fgrep", "rg", "sed", "awk", "find", "tar",
    "gzip", "gunzip", "zcat", "zstd", "unzstd", "zstdcat", "sha256sum", "sha1sum", "sha512sum", "md5sum", "cksum", "seq", "yes", "du", "diff", "cmp",
    "jq", "od", "xxd", "hexdump", "tee", "tr", "cut", "paste", "rev", "nl", "base64", "xargs", "git"];

/// What one session keeps about its terminal and jobs, for all shells in the process.
#[derive(Default)]
pub(super) struct Control {
    pub interactive: Cell<bool>,
    /// It is a login shell, which says `logout` when it ends.
    pub login: Cell<bool>,
    /// Programs get this process's own descriptors, not files that are read once they end.
    pub direct: Cell<bool>,
    /// Its output is at a terminal.
    pub seen: Cell<bool>,
    /// The terminal the shell does job control with.
    pub terminal: Cell<Option<i32>>,
    /// The shell's own process group.
    pub group: Cell<i32>,
    /// What stands for this process's own stdout and stderr.
    pub ids: Cell<[u32; 2]>,
    /// Ctrl-C ends what runs.
    pub interrupted: Cell<bool>,
    /// `exit` or `set -e` asked for the end, not an error.
    pub exits: Cell<bool>,
    /// This process is one of a job: it has no job control of its own.
    pub forked: Cell<bool>,
    pub jobs: Rc<RefCell<Jobs>>,
    /// The processes of other jobs that it sent SIGKILL.
    pub killed: Rc<RefCell<std::collections::BTreeSet<i32>>>,
    /// The terminal's mode as the shell has it.
    pub mode: Cell<Option<sdk::TtyMode>>,
    pub history: RefCell<Vec<String>>,
    /// A line is being edited, which a new size of the terminal redraws.
    pub editing: Cell<bool>,
}

/// The command's name and its words, of a stage that is one command.
fn command_words(stage: &[Token]) -> impl Iterator<Item = &str> {
    stage.iter().filter_map(|t| if let Token::Word(w) = t { Some(w.as_str()) } else { None }).skip_while(|w| super::assignment(w).is_some())
}

/// Whether one of the words is an option with one of these letters.
fn has_option<'a>(mut words: impl Iterator<Item = &'a str>, letters: &[char]) -> bool {
    words.any(|w| w.len() > 1 && w.starts_with('-') && !w.starts_with("--") && w.contains(letters))
}

/// Whether the words are `tail -f`, which goes on until a signal ends it.
pub(super) fn follows<'a>(mut words: impl Iterator<Item = &'a str>) -> bool {
    words.next() == Some("tail") && has_option(words, &['f', 'F'])
}

/// The commands that read their input where no file is named.
const FILTERS: [&str; 18] = ["cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "sed", "awk", "tr", "cut", "uniq", "nl", "rev", "tee", "jq", "xargs", "base64"];

/// Whether the stage may write without end, or for as long as it is read: `yes`, `tail -f`, a loop, or a filter
/// of an input that is still coming (`live`). `named` says whether a word is a file.
fn may_not_end(stage: &[Token], live: bool, named: &dyn Fn(&str) -> bool) -> bool {
    let mut words = command_words(stage);
    match words.next() {
        Some("yes" | "while" | "until" | "timeout") => true,
        Some("tail") if follows(command_words(stage)) => true,
        Some(name) => live && FILTERS.contains(&name) && (name == "tee" || !words.any(|word| !word.starts_with('-') && named(word))),
        None => false,
    }
}

/// Whether the stage may have enough before its input has ended.
fn ends_early(stage: &[Token]) -> bool {
    let mut words = command_words(stage);
    match words.next() {
        Some("head" | "read") => true,
        Some("grep" | "egrep" | "fgrep" | "rg") => has_option(words, &['q', 'm', 'l']),
        Some("sed") => words.any(|w| !w.starts_with('-') && w.ends_with(['q', '}']) && w.contains('q')),
        Some("awk") => words.any(|w| w.contains("exit")),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum State {
    Running,
    Stopped(i32),
    /// With waitpid's status of the end.
    Done(i32),
}

/// The status a shell tells for waitpid's: the exit code, or 128 plus the signal.
pub(super) fn code(status: i32) -> i32 {
    if status & 0x7f != 0 { 128 + (status & 0x7f) } else { (status >> 8) & 255 }
}

pub(super) struct Member {
    running: Option<sdk::Running>,
    pid: i32,
    state: State,
    /// Its command of the pipeline, for `jobs -l`.
    text: String,
}

impl Member {
    pub(super) fn new(running: sdk::Running) -> Self {
        Self { pid: running.pid(), running: Some(running), state: State::Running, text: String::new() }
    }

    fn note(&mut self, change: Change) {
        self.state = match change {
            Change::Ended(status) => State::Done(status),
            Change::Stopped(signal) => State::Stopped(signal),
            Change::Continued => State::Running,
        };
    }

    /// Ask what became of it, without waiting.
    fn poll(&mut self) {
        while !matches!(self.state, State::Done(_)) {
            let Some(Ok(Some(change))) = self.running.as_mut().map(|running| running.change(false)) else { break };
            self.note(change);
        }
    }
}

/// Resources created to forward shell-managed descriptors (`Source::Stream` and `Source::Copied`)
/// into a child process, settled when the child finishes.
#[derive(Default)]
pub(super) struct ChildExtra {
    /// Captured outputs for `Source::Stream` descriptors not mapped directly to process stdio.
    stream_spools: Vec<(Rc<fds::OpenFile>, sdk::Spool)>,
    /// Materialized `Source::Copied` buffered inputs whose read offset is synced back after child exit.
    copied_spools: Vec<(Rc<Input>, sdk::Spool)>,
    /// `Source::Copied` file-backed inputs with their starting offset.
    copied_files: Vec<(Rc<Input>, fs::File, u64)>,
}

pub(super) struct Job {
    pub number: usize,
    group: i32,
    members: Vec<Member>,
    pub text: String,
    /// The terminal's mode as the job had it when it stopped.
    mode: Option<sdk::TtyMode>,
    /// What was last said of it.
    told: State,
    /// Where what its members wrote into files of the run goes.
    to: [Rc<fds::OpenFile>; 2],
    /// Extra descriptor spools/copied inputs held for the job until it completes.
    extra: Option<ChildExtra>,
    /// The shell that added it (`Shell::part`).
    owner: u32,
}

impl Job {
    /// Running while one runs, else stopped while one is, else ended as its last.
    pub(super) fn state(&self) -> State {
        if self.members.iter().any(|m| m.state == State::Running) { return State::Running; }
        self.members.iter().find(|m| matches!(m.state, State::Stopped(_))).or(self.members.last()).map_or(State::Done(0), |m| m.state)
    }

    /// `jobs -l` of a pipeline: a line for each process, as bash writes them.
    fn every_process(&self, number: usize, mark: char, interactive: bool) -> String {
        let mut out = String::new();
        let mut before = None;
        for (index, member) in self.members.iter().enumerate() {
            let state = if before == Some(member.state) { None } else { Some(member.state) };
            before = Some(member.state);
            let text = format!("{}{}", if index == 0 { "" } else { "| " }, member.text);
            let amp = if index + 1 == self.members.len() && self.state() == State::Running { " &" } else { "" };
            let word = state.map(state_word).unwrap_or_default();
            // As `job_line` pads them; a later process's `| ` stands before the column of the first
            let wide = if matches!(self.state(), State::Stopped(_)) && !interactive { 24 } else { 27 } - if index == 0 { 0 } else { 2 };
            let head = if index == 0 { format!("[{number}]{mark} ") } else { "     ".into() };
            out += &format!("{head}{:>5} {word:<wide$}{text}{amp}\n", member.pid);
        }
        out
    }

    fn statuses(&self) -> Vec<i32> {
        self.members.iter().map(|m| match m.state {
            State::Done(status) => code(status),
            State::Stopped(signal) => 128 + signal,
            State::Running => 0,
        }).collect()
    }

    /// Wait until the first member that runs does not. False where a signal came instead.
    fn step(&mut self) -> bool {
        let at = self.members.iter().position(|m| m.state == State::Running).or_else(|| self.members.iter().position(|m| !matches!(m.state, State::Done(_))));
        let Some(member) = at.map(|at| &mut self.members[at]) else { return true };
        match member.running.as_mut().map(|running| running.change(true)) {
            Some(Ok(Some(change))) => member.note(change),
            Some(Ok(None)) => return false,
            _ => member.state = State::Done(0),
        }
        true
    }

    fn poll(&mut self) {
        for member in &mut self.members { member.poll(); }
    }

    fn kill(&mut self, signal: i32) -> bool {
        let sent = sdk::kill(-self.group, signal) || self.members.iter().fold(false, |any, m| sdk::kill(m.pid, signal) || any);
        if signal == SIGCONT {
            for member in &mut self.members {
                if matches!(member.state, State::Stopped(_)) { member.state = State::Running; }
            }
            self.told = State::Running;
        }
        sent
    }

    fn pid(&self) -> i32 { self.members.last().map_or(self.group, |m| m.pid) }
}

/// What `jobs` calls a job's state.
pub(super) fn state_word(state: State) -> String {
    match state {
        State::Running => "Running".into(),
        State::Stopped(SIGSTOP) => "Stopped (signal)".into(),
        State::Stopped(SIGTTIN) => "Stopped (tty input)".into(),
        State::Stopped(SIGTTOU) => "Stopped (tty output)".into(),
        State::Stopped(_) => "Stopped".into(),
        State::Done(0) => "Done".into(),
        State::Done(status) if status & 0x7f != 0 => sdk::signal_description(status & 0x7f),
        State::Done(status) => format!("Exit {}", status >> 8),
    }
}

/// `[1]+  Stopped                 sleep 1`, with the process's number where `pid` gives one.
pub(super) fn job_line(number: usize, mark: char, pid: Option<i32>, state: State, text: &str, interactive: bool) -> String {
    let pid = pid.map_or_else(|| " ".into(), |pid| format!("{pid:>5} "));
    // Only `jobs -l` says that a signal stopped it
    let word = if pid.trim().is_empty() && matches!(state, State::Stopped(_)) { "Stopped".into() } else { state_word(state) };
    let amp = if state == State::Running { " &" } else { "" };
    // As bash pads them, which is less for a stopped job of a script
    let wide = if matches!(state, State::Stopped(_)) && !interactive { 24 } else { 27 };
    format!("[{number}]{mark} {pid}{word:<wide$}{text}{amp}")
}

/// The jobs, and in which order they were last started or stopped.
#[derive(Default)]
pub(super) struct Jobs {
    pub list: Vec<Job>,
    recent: Vec<usize>,
    /// The statuses of jobs that are not listed any more, by the number of their last process, for `wait`.
    gone: BTreeMap<i32, i32>,
}

impl Jobs {
    fn next_number(&self) -> usize { self.list.iter().map(|job| job.number).max().unwrap_or(0) + 1 }

    fn touch(&mut self, number: usize) {
        self.recent.retain(|&n| n != number);
        self.recent.push(number);
    }

    pub(super) fn add(&mut self, mut job: Job) -> usize {
        if job.number == 0 { job.number = self.next_number(); }
        let number = job.number;
        let at = self.list.iter().position(|other| other.number > number).unwrap_or(self.list.len());
        self.list.insert(at, job);
        self.touch(number);
        number
    }

    fn remove(&mut self, index: usize) -> Job {
        let job = self.list.remove(index);
        self.recent.retain(|&n| n != job.number);
        if let State::Done(status) = job.state() { self.gone.insert(job.pid(), code(status)); }
        job
    }

    /// The numbers from the current job (`%+`) to the one longest ago: those that are stopped first.
    fn order(&self) -> Vec<usize> {
        let stopped = |number: &usize| self.list.iter().any(|job| job.number == *number && matches!(job.state(), State::Stopped(_)));
        let recent = || self.recent.iter().rev().copied();
        recent().filter(stopped).chain(recent().filter(|n| !stopped(n))).collect()
    }

    pub(super) fn mark(&self, number: usize) -> char {
        let order = self.order();
        if order.first() == Some(&number) { '+' } else if order.get(1) == Some(&number) { '-' } else { ' ' }
    }

    /// The job that `%n`, `%%`, `%+`, `%-`, `%text`, `%?text` or a process's number names.
    pub(super) fn find(&self, word: &str) -> Option<usize> {
        let index = |number: Option<&usize>| number.and_then(|n| self.list.iter().position(|job| job.number == *n));
        let Some(spec) = word.strip_prefix('%') else {
            let pid: i32 = word.parse().ok()?;
            return self.list.iter().position(|job| job.group == pid || job.members.iter().any(|m| m.pid == pid));
        };
        match spec {
            "" | "%" | "+" => index(self.order().first()),
            "-" => index(self.order().get(1).or(self.order().first())),
            _ => match spec.parse::<usize>() {
                Ok(number) => index(Some(&number)),
                Err(_) => self.list.iter().position(|job| match spec.strip_prefix('?') {
                    Some(part) => job.text.contains(part),
                    None => job.text.starts_with(spec),
                }),
            },
        }
    }
}

/// The text of a command as `jobs` shows it.
pub(super) fn command_text(tokens: &[Token]) -> String {
    tokens.iter().filter(|t| **t != Token::Newline).map(|t| match t {
        // As bash writes a subshell
        Token::Group(script) => format!("( {} )", script.trim()),
        t => syntax::text_of(t, &mut String::new()),
    }).collect::<Vec<_>>().join(" ")
}

impl Control {
    /// For a script that runs in this process: it shares the terminal's descriptors and nothing else.
    pub(super) fn for_script(&self) -> Self {
        Self { direct: self.direct.clone(), seen: self.seen.clone(), ids: self.ids.clone(), forked: self.forked.clone(), ..Self::default() }
    }
}

impl Shell {
    /// Whether what this shell starts are jobs of their own.
    pub(super) fn controls(&self) -> bool { self.monitor && !self.captured && !self.ctl.forked.get() }

    fn foreground_jobs(&self) -> bool { self.controls() && self.ctl.terminal.get().is_some() }

    /// The command that the word `word` calls, with its variables (`$EDITOR`, `"$NODE"`) read. None where only running
    /// another command can tell.
    fn called<'a>(&self, word: &'a str) -> Option<std::borrow::Cow<'a, str>> {
        if !word.contains(['$', '`']) { return Some(word.into()); }
        if word.contains(['(', '`']) { return None; }
        let text = self.child().expand_single(word, &Input::none(), &mut Vec::new());
        // Without quotes its first word is the command (`EDITOR='vi -u none'`)
        let name = if word.starts_with('"') { Some(text.as_str()) } else { text.split_whitespace().next() };
        name.filter(|name| !name.is_empty()).map(|name| name.to_string().into())
    }

    /// Whether the command `stage`, in the foreground, is one for a process of its own.
    pub(super) fn forks(&self, stage: &[Token]) -> bool {
        if !self.foreground_jobs() { return false; }
        if matches!(stage.first(), Some(Token::Group(_))) { return true; }
        if syntax::compound_len(stage) > 0 { return false; }
        let Some(name) = stage.iter().find_map(|t| match t {
            Token::Word(w) if super::assignment(w).is_none() => Some(w.as_str()),
            _ => None,
        }) else { return false };
        let Some(name) = self.called(name) else { return false };
        let name = name.as_ref();
        if name.contains(['\'', '"', '*', '?']) || self.functions.contains_key(name) || lookup::is_builtin(name) { return false; }
        if self.is_own_shell(name) || LONG.contains(&super::system_command(name).unwrap_or(name)) { return true; }
        // A script runs in a copy of the shell, so that it is one job
        let file = if name.contains('/') { Some(crate::coreutils::resolve_path(&self.cwd, name)) } else { self.on_path(name).map(|(file, _)| file) };
        file.is_some_and(|file| {
            let mut head = [0; 4];
            fs::File::open(file).and_then(|mut f| f.read(&mut head)).is_ok_and(|read| read < 4 || &head != b"\0asm")
        })
    }

    /// Whether a pipeline's `stages` run at the same time without job control: a program feeds another, and what they
    /// write is to be seen as it comes. The shell's own commands run one after the other for less.
    pub(super) fn flows(&self, stages: &[&[Token]], stdin: &Input, stdout: &Vec<u8>, stderr: &Vec<u8>) -> bool {
        let (feeders, readers) = (&stages[..stages.len() - 1], &stages[1..]);
        self.ctl.direct.get() && !self.shopts.lastpipe
            // What a substitution collects comes at the end either way; who may stop early must be able to
            && (self.shares(stdout, stderr)[0].is_some() || readers.iter().any(|stage| ends_early(stage)))
            && feeders.iter().enumerate().any(|(at, stage)| self.starts_program(stage) || may_not_end(stage, at == 0 && stdin.live(), &|word| fs::metadata(crate::coreutils::resolve_path(&self.cwd, word)).is_ok_and(|m| m.is_file())))
    }

    fn starts_program(&self, stage: &[Token]) -> bool {
        let first = stage.iter().find_map(|t| if let Token::Word(w) = t { super::assignment(w).is_none().then_some(w.as_str()) } else { None });
        if syntax::compound_len(stage) == 0 && !matches!(stage.first(), Some(Token::Group(_))) {
            let Some(name) = first.and_then(|word| self.called(word)) else { return false };
            let name = name.as_ref();
            if self.functions.contains_key(name) || self.is_own_shell(name) { return true; }
            if self.is_program(name) { return true; }
            // One of this shell's own starts nothing, whatever its arguments are called (`grep node log`)
            let own = || lookup::is_builtin(name) || crate::support::is_shell_name(name) || self.find_program(name).is_some_and(|at| at.starts_with("builtin:"));
            if !STARTS_OTHERS.contains(&name) && own() { return false; }
        }
        stage.iter().any(|token| matches!(token, Token::Word(text) | Token::Group(text) if text
            .split(|c: char| !c.is_alphanumeric() && !"_-./+@$".contains(c))
            // A shell is a program too where a command starts it (`timeout 5 sh -c ...`)
            .any(|word| self.functions.contains_key(word) || self.is_own_shell(word) || word.contains(char::is_alphabetic) && !word.contains('$') && self.is_program(word))))
    }

    /// Whether `name`, on PATH or a path, is a program and none of this shell's own commands.
    fn is_program(&self, name: &str) -> bool {
        let path = name.contains('/').then(|| crate::coreutils::resolve_path(&self.cwd, name));
        let named = path.as_deref().map_or(Some(name), |path| super::system_command(path).or_else(|| super::package_command(path)));
        match (named, &path) {
            (Some(name), _) => !lookup::is_builtin(name) && !crate::support::is_shell_name(name) && self.find_program(name).is_some_and(|at| !at.starts_with("builtin:")),
            (None, path) => path.as_ref().is_some_and(|path| fs::metadata(path).is_ok_and(|meta| meta.is_file()) && crate::access::access(path) & crate::access::EXECUTE != 0),
        }
    }

    /// A copy of this shell for a process of a job.
    fn job_shell(&self) -> Shell {
        let mut child = self.child();
        child.to = [fds::OpenFile::stream(), fds::OpenFile::stream()];
        child.streams = [child.to[0].id, child.to[1].id];
        child.around.clear();
        child.held = Rc::default();
        child.ctl = Rc::new(Control {
            direct: self.ctl.direct.clone(),
            seen: self.ctl.seen.clone(),
            forked: Cell::new(true),
            ids: Cell::new(child.streams),
            jobs: Rc::clone(&self.ctl.jobs),
            killed: Rc::clone(&self.ctl.killed),
            ..Control::default()
        });
        child.monitor = false;
        child.captured = false;
        child.apart = false;
        child.own_input = None;
        child.of = Some(self.ids());
        child.own_process();
        child
    }

    /// Start a copy of this shell that does what `run` does, in the process group `group` (0: its own).
    /// `ends` are the pipes, of which `takes` become its descriptors.
    #[allow(clippy::too_many_arguments)]
    fn fork_member(&mut self, group: i32, foreground: bool, shares: [Option<i32>; 2], takes: &[(i32, i32)], ends: &mut Vec<fs::File>,
        stdin: &Rc<Input>, run: impl FnOnce(&mut Shell, &mut Vec<u8>, &mut Vec<u8>) -> i32) -> Result<Member, String> {
        let grouped = self.controls();
        let Some(running) = sdk::fork(shares)? else {
            // Until it is in its group and the terminal is that group's
            sdk::take_signals(0, 0, SHELL_IGNORES);
            if grouped { sdk::set_process_group(0, group); }
            if let (true, Some(tty), Some(own)) = (foreground, self.ctl.terminal.get(), sdk::process_group()) { sdk::tty_set_group(tty, own); }
            for &(from, to) in takes { sdk::dup2(from, to); }
            ends.clear();
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let mut child = self.job_shell();
            child.owns(&out, &err);
            // The shell goes on first
            if !foreground { std::thread::yield_now(); }
            let status = run(&mut child, &mut out, &mut err);
            let status = child.finish(status, stdin, &mut out, &mut err);
            child.write_out(&mut out, &mut err);
            std::process::exit(status);
        };
        let pid = running.pid();
        if grouped { sdk::set_process_group(pid, if group == 0 { pid } else { group }); }
        Ok(Member::new(running))
    }

    /// The descriptors of this process that a copy of it writes to as its 1 and 2.
    pub(super) fn shares(&self, stdout: &Vec<u8>, stderr: &Vec<u8>) -> [Option<i32>; 2] {
        let lead = |index: usize, buffer: &Vec<u8>| self.own_descriptor(buffer).filter(|_| self.to[index].id == self.streams[index]);
        let out = lead(0, stdout);
        let err = lead(1, stderr).or(out.filter(|_| self.to[0].id == self.to[1].id));
        // One in the place of the other takes a third
        if (out, err) == (Some(2), Some(1)) { [None, None] } else { [out, err] }
    }

    /// The processes of a pipeline, or the one of a command, as a job.
    pub(super) fn fork_job(&mut self, stages: &[&[Token]], foreground: bool, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Result<Job, String> {
        let shares = self.shares(stdout, stderr);
        self.write_out(stdout, stderr);
        let mut job = Job {
            number: 0,
            group: 0,
            members: Vec::new(),
            text: stages.iter().map(|stage| command_text(stage)).collect::<Vec<_>>().join(" | "),
            mode: None,
            told: State::Running,
            to: self.to.clone(),
            extra: None,
            owner: self.part,
        };
        let mut before: Option<fs::File> = None;
        for (index, stage) in stages.iter().enumerate() {
            let last = index + 1 == stages.len();
            let mut ends: Vec<fs::File> = before.take().into_iter().collect();
            let mut takes = Vec::new();
            if let Some(read) = ends.first() { takes.push((raw(read), 0)); }
            if !last {
                let (read, write) = sdk::pipe()?;
                takes.push((raw(&write), 1));
                // `2>&1 |` is this process's descriptors, not the shell's buffers
                if stage.contains(&Token::ErrToOut) { takes.push((raw(&write), 2)); }
                ends.push(write);
                ends.push(read);
            }
            let stage: Vec<Token> = stage.iter().filter(|t| last || **t != Token::ErrToOut).cloned().collect();
            let read = if index == 0 { Rc::clone(stdin) } else { Input::own() };
            let mut member = self.fork_member(job.group, foreground, [if last { shares[0] } else { Some(1) }, shares[1]], &takes, &mut ends, &read, |child, out, err| {
                child.piped |= !last;
                child.exec_simple(&stage, &read, out, err)
            })?;
            // The read end stays for the next one
            if !last { before = ends.pop(); }
            member.text = command_text(&stage);
            if job.group == 0 { job.group = member.pid; }
            job.members.push(member);
        }
        Ok(job)
    }

    /// A job in the foreground: give it the terminal, and wait until it has ended or is stopped.
    pub(super) fn foreground(&mut self, mut job: Job, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let tty = self.ctl.terminal.get();
        if let Some(tty) = tty {
            sdk::tty_set_group(tty, job.group);
            // It may have asked for the terminal before it was its own
            job.poll();
            if matches!(job.state(), State::Stopped(SIGTTIN | SIGTTOU)) { job.kill(SIGCONT); }
        }
        while job.state() == State::Running || !self.controls() && matches!(job.state(), State::Stopped(_)) { job.step(); }
        let state = job.state();
        if let Some(tty) = tty {
            let mode = sdk::tty_get(tty);
            sdk::tty_set_group(tty, self.ctl.group.get());
            let signalled = job.members.iter().any(|m| matches!(m.state, State::Done(s) if s & 0x7f != 0));
            if matches!(state, State::Stopped(_)) || signalled {
                job.mode = mode;
                if let Some(shell) = self.ctl.mode.get() { sdk::tty_set(tty, &shell, false); }
            } else {
                // What it set stays
                self.ctl.mode.set(mode);
            }
        }
        if let State::Stopped(signal) = state {
            job.told = state;
            let mut jobs = self.ctl.jobs.borrow_mut();
            let text = job.text.clone();
            let number = jobs.add(job);
            let _ = writeln!(stderr, "\n{}", job_line(number, jobs.mark(number), None, state, &text, self.ctl.interactive.get()));
            drop(jobs);
            self.write_out(stdout, stderr);
            return 128 + signal;
        }
        let statuses = job.statuses();
        self.deliver_job(&mut job, stdout, stderr);
        self.sync_cwd();
        self.sync_descriptor_positions();
        let last = match state { State::Done(status) => status & 0x7f, _ => 0 };
        if job.members.iter().any(|m| matches!(m.state, State::Done(s) if s & 0x7f == SIGINT)) && self.ctl.interactive.get() {
            self.ctl.interrupted.set(true);
            let _ = writeln!(stderr);
        } else if last == SIGQUIT {
            let _ = writeln!(stderr, "Quit");
        } else if last != 0 && last != SIGPIPE && last != SIGINT {
            let _ = writeln!(stderr, "{}", sdk::signal_description(last));
        }
        let mut status = statuses.last().copied().unwrap_or(0);
        if self.pipefail { status = statuses.iter().rev().copied().find(|&s| s != 0).unwrap_or(0); }
        self.pipe_status = statuses;
        status
    }

    /// What the members of a job that ended wrote into files of the run goes where it was to go.
    fn deliver_job(&mut self, job: &mut Job, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        for member in &mut job.members {
            if !matches!(member.state, State::Done(_)) { continue; }
            let Some(Ok(result)) = member.running.take().map(sdk::Running::wait) else { continue };
            let written = self.deliver(&job.to[0], &result.stdout, stdout, stderr).and(self.deliver(&job.to[1], &result.stderr, stdout, stderr));
            if let Err(why) = written { let _ = writeln!(stderr, "sh: {why}"); }
        }
        if let Some(extra) = job.extra.take() {
            self.finish_child_extra(extra, stdout, stderr);
        }
    }

    /// Run the pipeline or command in the foreground as a job. None where no process can be started.
    pub(super) fn run_job(&mut self, stages: &[&[Token]], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Option<i32> {
        match self.fork_job(stages, true, stdin, stdout, stderr) {
            Ok(job) => Some(self.foreground(job, stdout, stderr)),
            Err(_) => None,
        }
    }

    /// The list `tokens` before a `&`, with job control.
    pub(super) fn background_job(&mut self, tokens: &[Token], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let mut pos = 0;
        syntax::before_pipeline(tokens, &mut pos);
        let start = pos;
        let stages = syntax::stages(tokens, &mut pos);
        let one = pos >= tokens.len() && start == 0;
        let job = if one && stages.len() > 1 {
            self.fork_job(&stages, false, stdin, stdout, stderr)
        } else if one && self.program_alone(tokens) {
            let slot = super::beside::Slot::job();
            let status = {
                let _dir = sdk::DirGuard::save();
                let mut child = self.child();
                child.beside = Some(slot.clone());
                child.apart = true;
                let status = child.exec_list(tokens, &mut 0, &[], stdin, stdout, stderr);
                child.finish(status, stdin, stdout, stderr)
            };
            self.sync_cwd();
            match slot.take().and_then(|beside| beside.leave()) {
                Some((running, to, extra)) => Ok(Job {
                    number: 0,
                    group: running.pid(),
                    members: vec![Member::new(running)],
                    text: command_text(tokens),
                    mode: None,
                    told: State::Running,
                    to,
                    extra,
                    owner: self.part,
                }),
                // Nothing was started: it failed before
                None => return status,
            }
        } else {
            self.fork_job(&[tokens], false, stdin, stdout, stderr)
        };
        match job {
            Ok(job) => {
                let pid = job.pid();
                self.last_job = Some(pid);
                let number = self.ctl.jobs.borrow_mut().add(job);
                if self.ctl.interactive.get() { let _ = writeln!(stderr, "[{number}] {pid}"); }
                0
            }
            Err(why) => {
                let _ = writeln!(stderr, "sh: {why}");
                1
            }
        }
    }

    /// Whether the command starts a program and does nothing else.
    fn program_alone(&self, tokens: &[Token]) -> bool {
        if !super::beside::lone_command(tokens) { return false; }
        let Some(Token::Word(name)) = tokens.first() else { return false };
        !name.contains(['$', '\'', '"', '`', '=']) && !self.functions.contains_key(name) && !lookup::is_builtin(name) && !self.is_own_shell(name)
            && self.find_program(name).is_some_and(|at| !at.starts_with("builtin:"))
    }

    /// The descriptors of this process that a program's 1 and 2 are, whose output else goes to the buffers `out`, and the
    /// files that were opened for them. A buffer that is not written out first gets the program's too: what it holds comes before.
    pub(super) fn descriptors_of(&self, out: [&Vec<u8>; 2]) -> (sdk::Io, Vec<fs::File>, ChildExtra) {
        let mut files = Vec::new();
        let mut open = |index: usize| -> Option<i32> {
            if let Some(own) = self.own_descriptor(out[index]) { return Some(own); }
            if !self.lone_redirect { return None; }
            let path = self.to[index].plain_file()?;
            let file = fs::OpenOptions::new().append(true).open(path).ok()?;
            let fd = raw(&file);
            files.push(file);
            Some(fd)
        };
        let out_fd = open(0);
        let err_fd = if self.to[1].id == self.to[0].id { out_fd } else { open(1) };
        let mut extra_fds = Vec::new();
        let mut extra = ChildExtra::default();
        // Deduplicate created spools/files by `OpenFile::id` so aliased fds (`exec 5>&1; exec 6>&5`)
        // share one underlying open-file description in the child.
        let mut id_to_fd: Vec<(u32, i32)> = Vec::new();
        let own_ids = self.ctl.ids.get();
        let can_use_own_stream = !self.captured && self.has_own_buffers();
        for (&fd, desc) in self.descriptors.iter() {
            if fd < 4 { continue; }
            if let Some(&(_, reused_fd)) = id_to_fd.iter().find(|&&(id, _)| id == desc.id) {
                extra_fds.push((reused_fd, i32::from(fd)));
                continue;
            }
            let Some(child_fd) = desc.open_for_child() else { continue };
            let src_fd = match child_fd {
                fds::ChildFd::Borrowed(src_fd) => src_fd,
                fds::ChildFd::Owned(file) => {
                    let src_fd = raw(&file);
                    files.push(file);
                    src_fd
                }
                fds::ChildFd::CopiedFile(input, file, start) => {
                    let src_fd = raw(&file);
                    extra.copied_files.push((input, file, start));
                    src_fd
                }
                fds::ChildFd::CopiedSpool(input, spool) => {
                    let src_fd = raw(spool.file());
                    extra.copied_spools.push((input, spool));
                    src_fd
                }
                fds::ChildFd::Stream => {
                    let no_held = self.held.borrow().get(&desc.id).is_none_or(Vec::is_empty);
                    if can_use_own_stream && no_held && desc.id == own_ids[0] {
                        1
                    } else if can_use_own_stream && no_held && desc.id == own_ids[1] {
                        2
                    } else if let Ok(spool) = sdk::Spool::new() {
                        let src_fd = raw(spool.file());
                        extra.stream_spools.push((Rc::clone(desc), spool));
                        src_fd
                    } else {
                        continue;
                    }
                }
            };
            id_to_fd.push((desc.id, src_fd));
            extra_fds.push((src_fd, i32::from(fd)));
        }
        (sdk::Io { out: out_fd, err: err_fd, extra_fds, ..sdk::Io::default() }, files, extra)
    }

    /// Synchronize shared open-file descriptor positions after child execution.
    pub(super) fn sync_descriptor_positions(&self) {
        for desc in self.descriptors.values() {
            desc.sync_position();
        }
    }

    /// Drain stream spools and sync copied-input positions after a child exits.
    pub(super) fn finish_child_extra(&self, extra: ChildExtra, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        use std::io::Seek;
        for (desc, mut spool) in extra.stream_spools {
            if let Ok(bytes) = spool.read() {
                if let Err(why) = self.deliver(&desc, &bytes, stdout, stderr) {
                    let _ = writeln!(stderr, "sh: {why}");
                }
            }
        }
        for (input, spool) in extra.copied_spools {
            if let Ok(pos) = spool.file().stream_position() {
                input.read_by_program(Some(pos as usize));
            }
        }
        for (input, mut file, start) in extra.copied_files {
            if let Ok(pos) = file.stream_position() {
                input.read_by_program(Some(pos.saturating_sub(start) as usize));
            }
        }
        self.sync_descriptor_positions();
    }

    /// Run a program with this process's own descriptors, and wait for it.
    pub(super) fn run_direct(&mut self, path: &str, argv: &[String], env: &BTreeMap<String, String>, stdin: &Rc<Input>, out: [&mut Vec<u8>; 2]) -> Result<i32, String> {
        let [stdout, stderr] = out;
        self.write_out(stdout, stderr);
        let (mut io, files, extra) = self.descriptors_of([&*stdout, &*stderr]);
        let job = self.foreground_jobs();
        if job { io.group = Some(0); }
        let mut running = sdk::start_with(path, argv, env, &self.cwd, stdin.for_program(), io)?;
        drop(files);
        if job {
            let group = running.pid();
            sdk::set_process_group(group, group);
            let text = if self.job_text.is_empty() { argv.join(" ") } else { self.job_text.clone() };
            let job = Job { number: 0, group, members: vec![Member::new(running)], text, mode: None, told: State::Running, owner: self.part, to: self.to.clone(), extra: Some(extra) };
            stdin.read_by_program(None);
            return Ok(self.foreground(job, stdout, stderr));
        }
        loop {
            match running.change(true)? {
                // Nothing here could bring it back
                Some(Change::Stopped(_)) if self.ctl.interactive.get() => { running.kill(SIGCONT); }
                Some(Change::Ended(_)) => break,
                _ => {}
            }
        }
        let mut result = running.wait()?;
        if result.signal == Some(SIGINT) && self.ctl.interactive.get() {
            self.ctl.interrupted.set(true);
            result.signal = None;
            result.stderr.push(b'\n');
        }
        if result.signal == Some(SIGPIPE) { result.signal = None; }
        self.sync_cwd();
        let rc = super::finished(argv.first().map_or(path, String::as_str), result, stdin, stdout, stderr);
        self.finish_child_extra(extra, stdout, stderr);
        Ok(rc)
    }

    /// Ask what became of the jobs.
    pub(super) fn poll_jobs(&mut self) {
        if self.ctl.forked.get() { return; }
        for job in &mut self.ctl.jobs.borrow_mut().list { job.poll(); }
    }

    /// The processes of the jobs that have not ended, as `ps` shows them.
    pub(super) fn listed_processes(&self) -> Vec<(i32, &'static str, String)> {
        let jobs = self.ctl.jobs.borrow();
        jobs.list.iter().flat_map(|job| job.members.iter().filter_map(|member| {
            let state = match member.state { State::Running => "R", State::Stopped(_) => "T", State::Done(_) => return None };
            Some((member.pid, state, job.text.clone()))
        })).collect()
    }

    /// Before a prompt: the jobs that ended or were stopped since it was last said.
    pub(super) fn report_jobs(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        self.poll_jobs();
        let mut ended = Vec::new();
        {
            let mut jobs = self.ctl.jobs.borrow_mut();
            let mut said = Vec::new();
            for job in &jobs.list {
                let state = job.state();
                if state != job.told && state != State::Running {
                    said.push((job.number, job_line(job.number, jobs.mark(job.number), None, state, &job.text, self.ctl.interactive.get()), state));
                }
            }
            for (number, line, state) in said {
                let _ = writeln!(stderr, "{line}");
                let Some(index) = jobs.list.iter().position(|job| job.number == number) else { continue };
                jobs.list[index].told = state;
                if matches!(state, State::Done(_)) { ended.push(jobs.remove(index)); }
            }
        }
        for mut job in ended { self.deliver_job(&mut job, stdout, stderr); }
        self.settle_ended_left(stdout, stderr);
    }

    pub(super) fn has_stopped_jobs(&mut self) -> bool {
        self.poll_jobs();
        self.ctl.jobs.borrow().list.iter().any(|job| matches!(job.state(), State::Stopped(_)))
    }

    /// Whether a shell that ends waits for the jobs of `set -m`: a script does.
    fn waits_for_jobs(&self) -> bool { !(self.ctl.interactive.get() || self.ctl.seen.get() || self.ctl.forked.get()) }

    /// Take the jobs that this shell added off the list, which the shell around it has, and leave their programs
    /// to the process.
    pub(super) fn leave_jobs(&mut self) {
        let awaited = self.waits_for_jobs();
        loop {
            let job = {
                let mut jobs = self.ctl.jobs.borrow_mut();
                let Some(index) = jobs.list.iter().position(|job| job.owner == self.part && !matches!(job.state(), State::Stopped(_))) else { return };
                jobs.remove(index)
            };
            for member in job.members {
                let Some(running) = member.running else { continue };
                self.leave_behind(Rc::new(super::beside::Beside::of(running, &job.text, job.to.clone())), awaited);
            }
        }
    }

    /// A shell that is a script waits at its end for what it started, whose output is in files of the run.
    pub(super) fn settle_controlled(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if !self.waits_for_jobs() { return; }
        loop {
            let job = {
                let mut jobs = self.ctl.jobs.borrow_mut();
                let Some(index) = jobs.list.iter().position(|job| !matches!(job.state(), State::Stopped(_))) else { return };
                jobs.remove(index)
            };
            let mut job = job;
            while job.state() == State::Running { job.step(); }
            self.deliver_job(&mut job, stdout, stderr);
        }
    }

    /// `jobs [-lprs] [%job...]`
    pub(super) fn list_jobs(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut long, mut pids, mut running, mut stopped) = (false, false, false, false);
        let mut words = Vec::new();
        for arg in args {
            match arg.strip_prefix('-').filter(|f| !f.is_empty()) {
                Some(flags) => for flag in flags.chars() {
                    match flag {
                        'l' => long = true,
                        'p' => pids = true,
                        'r' => running = true,
                        's' => stopped = true,
                        'n' => {}
                        _ => {
                            let _ = writeln!(stderr, "sh: jobs: -{flag}: invalid option");
                            return 2;
                        }
                    }
                },
                None => words.push(arg.clone()),
            }
        }
        self.poll_jobs();
        let mut rc = 0;
        let mut ended = Vec::new();
        {
            let mut jobs = self.ctl.jobs.borrow_mut();
            let chosen: Vec<usize> = if words.is_empty() {
                jobs.list.iter().map(|job| job.number).collect()
            } else {
                words.iter().filter_map(|word| {
                    let found = jobs.find(word).map(|index| jobs.list[index].number);
                    if found.is_none() {
                        let _ = writeln!(stderr, "sh: jobs: {word}: no such job");
                        rc = 1;
                    }
                    found
                }).collect()
            };
            for number in chosen {
                let Some(index) = jobs.list.iter().position(|job| job.number == number) else { continue };
                let state = jobs.list[index].state();
                if running && state != State::Running || stopped && !matches!(state, State::Stopped(_)) { continue; }
                let (mark, job) = (jobs.mark(number), &jobs.list[index]);
                let _ = if pids {
                    writeln!(stdout, "{}", job.group)
                } else if long && job.members.len() > 1 {
                    write!(stdout, "{}", job.every_process(number, mark, self.ctl.interactive.get()))
                } else {
                    writeln!(stdout, "{}", job_line(number, mark, long.then_some(job.group), state, &job.text, self.ctl.interactive.get()))
                };
                jobs.list[index].told = state;
                if matches!(state, State::Done(_)) { ended.push(jobs.remove(index)); }
            }
        }
        for mut job in ended { self.deliver_job(&mut job, stdout, stderr); }
        rc
    }

    /// `fg [job]` and `bg [job...]`
    pub(super) fn bring_job(&mut self, cmd: &str, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        self.poll_jobs();
        let words: Vec<String> = if args.is_empty() { vec!["%+".into()] } else { args.to_vec() };
        let mut status = 0;
        for word in words {
            let spec = if word.starts_with('%') { word.clone() } else { format!("%{word}") };
            let found = self.ctl.jobs.borrow().find(&spec);
            let Some(index) = found else {
                let _ = writeln!(stderr, "sh: {cmd}: {}: no such job", if args.is_empty() { "current" } else { &word });
                return 1;
            };
            let state = self.ctl.jobs.borrow().list[index].state();
            if let State::Done(_) = state {
                let _ = writeln!(stderr, "sh: {cmd}: job has terminated");
                return 1;
            }
            if cmd == "bg" {
                let mut jobs = self.ctl.jobs.borrow_mut();
                let number = jobs.list[index].number;
                if state == State::Running {
                    let _ = writeln!(stderr, "sh: bg: job {number} already in background");
                    continue;
                }
                let mark = jobs.mark(number);
                let job = &mut jobs.list[index];
                let _ = writeln!(stdout, "[{number}]{mark} {} &", job.text);
                job.kill(SIGCONT);
                let pid = job.pid();
                self.last_job = Some(pid);
                continue;
            }
            let mut job = self.ctl.jobs.borrow_mut().remove(index);
            let _ = writeln!(stdout, "{}", job.text);
            self.write_out(stdout, stderr);
            if let Some(tty) = self.ctl.terminal.get() {
                sdk::tty_set_group(tty, job.group);
                if let Some(mode) = job.mode { sdk::tty_set(tty, &mode, false); }
            }
            job.kill(SIGCONT);
            if self.foreground_jobs() {
                status = self.foreground(job, stdout, stderr);
            } else {
                while job.state() == State::Running { job.step(); }
                status = job.statuses().last().copied().unwrap_or(0);
                self.deliver_job(&mut job, stdout, stderr);
                if matches!(job.state(), State::Stopped(_)) { self.ctl.jobs.borrow_mut().add(job); }
            }
        }
        status
    }

    /// Wait until the job numbered `number` does not run: its status.
    fn wait_job(&mut self, number: usize, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        loop {
            let index = self.ctl.jobs.borrow().list.iter().position(|job| job.number == number);
            let Some(index) = index else { return 127 };
            let mut job = self.ctl.jobs.borrow_mut().remove(index);
            job.poll();
            let mut signal = false;
            while job.state() == State::Running && !signal { signal = !job.step(); }
            match job.state() {
                State::Running => {
                    self.ctl.jobs.borrow_mut().add(job);
                    let taken = self.take_signals(stdin, stdout, stderr);
                    if self.ctl.interrupted.get() { return 128 + SIGINT; }
                    if let Some(number) = taken { return 128 + number; }
                }
                State::Stopped(signal) => {
                    self.ctl.jobs.borrow_mut().add(job);
                    return 128 + signal;
                }
                State::Done(status) => {
                    self.deliver_job(&mut job, stdout, stderr);
                    return code(status);
                }
            }
        }
    }

    /// `wait [-n] [-f] [pid | %job...]`
    pub(super) fn wait_jobs(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let next = args.iter().any(|a| a == "-n");
        let words: Vec<&String> = args.iter().filter(|a| !matches!(a.as_str(), "-n" | "-f" | "--")).collect();
        self.write_out(stdout, stderr);
        if next {
            let mut step = 0.001;
            loop {
                self.poll_jobs();
                let (ended, runs) = {
                    let jobs = self.ctl.jobs.borrow();
                    let asked = |job: &Job| words.is_empty() || words.iter().any(|w| jobs.find(w).is_some_and(|i| jobs.list[i].number == job.number));
                    (jobs.list.iter().find(|job| asked(job) && matches!(job.state(), State::Done(_))).map(|job| job.number),
                        jobs.list.iter().any(|job| asked(job) && job.state() == State::Running))
                };
                if let Some(number) = ended { return self.wait_job(number, stdin, stdout, stderr); }
                if !runs { return 127; }
                let slept = sdk::sleep(step, true);
                // As `wait_job`: the trap runs, and the status says which signal it was
                let taken = self.take_signals(stdin, stdout, stderr);
                if self.ctl.interrupted.get() || sdk::pending(SIGINT) { return 128 + SIGINT; }
                if let Some(number) = taken { return 128 + number; }
                if !slept { return 128 + SIGINT; }
                step = f64::min(step * 1.5, 0.1);
            }
        }
        if words.is_empty() {
            self.poll_jobs();
            let numbers: Vec<usize> = self.ctl.jobs.borrow().list.iter().filter(|job| !matches!(job.state(), State::Stopped(_))).map(|job| job.number).collect();
            for number in numbers {
                let status = self.wait_job(number, stdin, stdout, stderr);
                if self.ctl.interrupted.get() { return status; }
            }
            return 0;
        }
        let mut status = 0;
        for word in words {
            let found = {
                let jobs = self.ctl.jobs.borrow();
                jobs.find(word).map(|index| jobs.list[index].number)
            };
            status = match found {
                Some(number) => self.wait_job(number, stdin, stdout, stderr),
                None => match word.parse::<i32>().ok().and_then(|pid| self.ctl.jobs.borrow().gone.get(&pid).copied()) {
                    Some(status) => status,
                    None => {
                        let _ = writeln!(stderr, "sh: wait: {word} is not a child of this shell");
                        127
                    }
                },
            };
        }
        status
    }

    /// `kill` of the job that `word` names; None where it names none.
    pub(super) fn kill_job(&mut self, word: &str, signal: i32) -> Option<bool> {
        if !word.starts_with('%') { return None; }
        self.poll_jobs();
        let mut jobs = self.ctl.jobs.borrow_mut();
        let index = jobs.find(word)?;
        let job = &mut jobs.list[index];
        if matches!(job.state(), State::Done(_)) { return Some(false); }
        let stopped = matches!(job.state(), State::Stopped(_));
        let sent = job.kill(signal);
        // A stopped one takes these only once it goes on
        if stopped && matches!(signal, SIGTERM | SIGHUP) { job.kill(SIGCONT); }
        let number = job.number;
        if matches!(signal, SIGSTOP | 20) { jobs.touch(number); }
        Some(sent)
    }

    /// `disown [-ahr] [%job | pid...]`
    pub(super) fn disown_jobs(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        if args.iter().any(|a| a == "-h") { return 0; }
        let all = args.iter().any(|a| a == "-a" || a == "-r");
        let words: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
        let mut jobs = self.ctl.jobs.borrow_mut();
        if all && words.is_empty() {
            let only_running = args.iter().any(|a| a == "-r");
            jobs.list.retain(|job| only_running && job.state() != State::Running);
            return 0;
        }
        let words: Vec<String> = if words.is_empty() { vec!["%+".into()] } else { words.into_iter().cloned().collect() };
        for word in words {
            let Some(index) = jobs.find(&word) else {
                let _ = writeln!(stderr, "sh: disown: {word}: no such job");
                return 1;
            };
            jobs.remove(index);
        }
        0
    }

    /// `history [-c] [count]`
    pub(super) fn history(&self, args: &[String], stdout: &mut Vec<u8>) -> i32 {
        if args.first().is_some_and(|a| a == "-c") {
            self.ctl.history.borrow_mut().clear();
            return 0;
        }
        let history = self.ctl.history.borrow();
        let count = args.first().and_then(|a| a.parse::<usize>().ok()).unwrap_or(history.len());
        for (at, line) in history.iter().enumerate().skip(history.len().saturating_sub(count)) {
            let _ = writeln!(stdout, "{:5}  {line}", at + 1);
        }
        0
    }
}

pub(super) fn raw(file: &fs::File) -> i32 {
    use std::os::fd::AsRawFd;
    file.as_raw_fd()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn who_may_go_on_and_who_may_stop_early() {
        let words = |line: &str| line.split(' ').map(|w| Token::Word(w.into())).collect::<Vec<_>>();
        let named = |word: &str| word == "log";
        assert!(["yes", "tail -f log", "while read x", "A=1 timeout 5 cat"].iter().all(|line| may_not_end(&words(line), false, &named)));
        assert!(!["tail -n 3 log", "echo yes", "cat"].iter().any(|line| may_not_end(&words(line), false, &named)));
        assert!(may_not_end(&words("grep x"), true, &named));
        assert!(!["grep x log", "seq 9", "sort"].iter().any(|line| may_not_end(&words(line), true, &named)));
        assert!(["head -1", "grep -m1 x", "rg -q x", "sed 3q"].iter().all(|line| ends_early(&words(line))));
        assert!(!["grep x", "sort -u", "sed s/a/b/"].iter().any(|line| ends_early(&words(line))));
    }

    #[test]
    fn a_program_is_one_by_name_by_path_and_through_a_variable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("chronolog-shell-program-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for (name, mode) in [("tool", 0o755), ("notes", 0o644)] {
            fs::write(dir.join(name), "x").unwrap();
            fs::set_permissions(dir.join(name), fs::Permissions::from_mode(mode)).unwrap();
        }
        let at = dir.to_str().unwrap();
        let env = [("PATH", at.to_string()), ("TOOL", format!("{at}/tool")), ("WITH", format!("{at}/tool -q")), ("NOTES", format!("{at}/notes"))];
        let shell = Shell::new(at.into(), env.map(|(name, value)| (name.to_string(), value)).into(), vec![]);
        let starts = |line: &str| shell.starts_program(&line.split(' ').map(|w| Token::Word(w.into())).collect::<Vec<_>>());
        for line in ["tool a", "./tool a", "$TOOL a", "\"$TOOL\" a", "$WITH a", "A=1 $TOOL a", "env ./tool"] { assert!(starts(line), "{line}"); }
        for line in ["cat tool", "$NOTES", "$NONE a", "\"$WITH\" a", "/bin/cat a", "echo $TOOL"] { assert!(!starts(line), "{line}"); }
        fs::remove_dir_all(&dir).unwrap();
    }

    fn job(members: &[State], text: &str) -> Job {
        Job {
            number: 0,
            group: 0,
            members: members.iter().enumerate().map(|(pid, &state)| Member { running: None, pid: pid as i32, state, text: String::new() }).collect(),
            text: text.into(),
            mode: None,
            told: State::Running,
            to: [fds::OpenFile::stream(), fds::OpenFile::stream()],
            extra: None,
            owner: 0,
        }
    }

    #[test]
    fn a_job_is_running_stopped_or_ended_as_its_processes_are() {
        assert_eq!(job(&[State::Done(0), State::Running], "a | b").state(), State::Running);
        assert_eq!(job(&[State::Stopped(20), State::Done(0)], "a | b").state(), State::Stopped(20));
        assert_eq!(job(&[State::Done(0), State::Done(3 << 8)], "a | b").state(), State::Done(3 << 8));
        assert_eq!(job(&[State::Done(15), State::Done(0)], "a | b").statuses(), [143, 0]);
    }

    #[test]
    fn current_is_the_stopped_one_else_the_last_and_numbers_come_back() {
        let mut jobs = Jobs::default();
        for text in ["sleep 1", "cat", "vim x"] { jobs.add(job(&[State::Running], text)); }
        assert_eq!([jobs.mark(1), jobs.mark(2), jobs.mark(3)], [' ', '-', '+']);
        jobs.list[0].members[0].state = State::Stopped(20);
        assert_eq!([jobs.mark(1), jobs.mark(2), jobs.mark(3)], ['+', ' ', '-']);
        for (word, number) in [("%%", 1), ("%-", 3), ("%2", 2), ("%vim", 3), ("%?at", 2)] {
            assert_eq!(jobs.find(word).map(|i| jobs.list[i].number), Some(number), "{word}");
        }
        assert_eq!(jobs.find("%9"), None);
        jobs.list[2].members[0].state = State::Done(0);
        jobs.remove(2);
        assert_eq!(jobs.add(job(&[State::Running], "next")), 3);
    }

    #[test]
    fn lines_as_bash_writes_them() {
        assert_eq!(job_line(1, '+', None, State::Stopped(20), "sleep 100", true), "[1]+  Stopped                    sleep 100");
        assert_eq!(job_line(1, '+', None, State::Stopped(20), "sleep 100", false), "[1]+  Stopped                 sleep 100");
        assert_eq!(job_line(2, '-', None, State::Running, "cat", false), "[2]-  Running                    cat &");
        assert_eq!(job_line(1, ' ', Some(7), State::Stopped(19), "x", false), "[1]      7 Stopped (signal)        x");
        assert_eq!(state_word(State::Done(3 << 8)), "Exit 3");
        assert_eq!(state_word(State::Done(15)), "Terminated");
    }
}
