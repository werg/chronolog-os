//! Clean POSIX/bash-subset shell interpreter for Chronolog `wasi-proc-v3`.
//!
//! Features:
//! - Expansion as POSIX has it (`shell/expand.rs`): quotes, parameters with their operators, `$(...)`,
//!   arithmetic, field splitting by IFS, pathnames; and bash's braces, substrings and replacements
//! - Sequences `;` / `&` / newlines, boolean lists `&&` / `||`, pipelines `|`
//! - Redirections `>`, `>>`, `<`, `2>`, `2>>`, `2>&1`, `>&2`, `&>`, `<<`, `<<<`
//! - Compound statements: `if`, `for`, `while`, `until`, `case`, `[[ ]]`, `(( ))`, `{ }`, functions
//! - Isolated groups and pipelines, scratch-backed `<(...)`, indexed arrays,
//!   `set -euxo pipefail`, `read -r`, and EXIT/INT traps
//! - Zero-overhead in-process dispatch for `coreutils`, `chronolog`, and `git`, plus
//!   `chronolog_proc::spawn_package` for any `/pkg/<name>` Wasm tool!

mod arith;
mod builtins;
mod cond;
mod beside;
mod expand;
mod fds;
mod process;
use process::PROCESS_COMMANDS;
mod find;
mod jobs;
mod lines;
mod lookup;
mod own;
mod session;
mod syntax;
mod vars;

use crate::input::Input;
use crate::support::{take_unsupported, unsupported, take_endless, take_left};
use crate::{chronolog_cli, coreutils, git};
use chronolog_proc_sdk as sdk;
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::rc::Rc;

/// The name a program file was started by, in that program's environment. Such a program may be a
/// copy of this shell, which would otherwise take its own name for the command to run.
pub const STARTED_AS: &str = "CHRONOLOG_STARTED_AS";
/// The mask of modes (octal) that a program begins with where a script has set one (`umask`; packages/wasi-posix/src/open.c).
const UMASK: &str = "CHRONOLOG_UMASK";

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
    pub functions: Rc<BTreeMap<String, Function>>,
    /// `export -f`
    exported_functions: Rc<std::collections::BTreeSet<String>>,
    pub local_scopes: Vec<vars::Scope>,
    /// The functions and sourced files that run, the innermost last, and first the script itself.
    frames: Rc<Vec<Frame>>,
    pub last_status: i32,
    pub errexit: bool,
    pub pipefail: bool,
    pub arg0: String,
    /// The command a copy of this program was started as: found on PATH, it is this one.
    pub stands_for: Option<String>,
    nounset: bool,
    /// The shell `-c` started, outside its subshells: without -e an unset parameter ends it with 127.
    command_string: bool,
    xtrace: bool,
    ignore_errexit: bool,
    input_offset: usize,
    /// Whether what this shell writes goes into a pipe, whose reader ends what writes to it.
    piped: bool,
    substitution_status: Option<i32>,
    noglob: bool,
    shopts: session::Shopts,
    /// Loops around the command that runs, and the jump out of them a `break` or `continue` made:
    /// how many levels, and whether the last one goes on.
    loops: usize,
    jump: Option<(usize, bool)>,
    /// Where output goes, and the numbers (fds.rs) of the places the two buffers a command gets
    /// belong to: others after an `exec > file`.
    to: [Rc<fds::OpenFile>; 2],
    streams: [u32; 2],
    /// The `streams` around these, which are written to again later, and what is held for them.
    around: Vec<u32>,
    held: fds::Held,
    /// The input's number, and what `exec < file` put in its place.
    input_id: u32,
    own_input: Option<Rc<Vec<u8>>>,
    /// The file that is the input of the one command that runs, for a program to seek in.
    input_file: Option<fds::InputFile>,
    background: Vec<jobs::Job>,
    /// How many of those are the jobs of the shell this one began as a part of.
    jobs_before: usize,
    /// Where the one command that runs leaves its program, if it may go on beside the shell.
    beside: Option<beside::Slot>,
    /// The name the next program is started with in the place of the word that named it: `env -a`.
    argv0: Option<String>,
    /// The seconds slept that were not waited for, but only counted: what runs in turn here and side by side on
    /// Linux sleeps at the same time (`apart`), and tests do not wait.
    clock: f64,
    apart: bool,
    /// The seconds that this shell and those it began have waited in a sleep.
    slept: Rc<Cell<f64>>,
    /// When the `timeout` this runs under ends it.
    deadline: Option<std::time::Instant>,
    /// When this shell began, and what `SECONDS=` added to the time since.
    began: std::time::Instant,
    seconds_from: f64,
    random: Rc<lines::Random>,
    /// The commands that run, with their lines, and where the one that runs now is.
    code: Vec<lines::Code>,
    at: usize,
    /// `getopts`: characters read of the argument OPTIND names.
    option_at: usize,
    exit_trap: Option<String>,
    own: own::Output,
    /// `trap ... ERR`, which functions and subshells have only with `set -E`.
    error_trap: Option<String>,
    errtrace: bool,
    /// The files of `exec > >(...)`, whose commands run at the shell's end, with where output went before.
    late: Rc<std::cell::RefCell<Vec<(syntax::ProcessFiles, [Rc<fds::OpenFile>; 2])>>>,
    /// By signal number; an empty one ignores it.
    traps: Rc<BTreeMap<i32, String>>,
    arrays: Rc<BTreeMap<String, BTreeMap<usize, String>>>,
    /// `declare -A`
    assocs: Rc<BTreeMap<String, BTreeMap<String, String>>>,
    attributes: Rc<vars::Attributes>,
    allexport: bool,
    descriptors: Rc<fds::Descriptors>,
    dir_stack: Rc<Vec<String>>,
    aliases: Rc<BTreeMap<String, String>>,
    umask: Option<u32>,
    /// `${PIPESTATUS[@]}`: the statuses of the last pipeline's commands.
    pipe_status: Vec<i32>,
    dynamic_packages: Rc<BTreeMap<String, String>>,
    dynamic_packages_raw: Option<Rc<str>>,
    pub exit_requested: Option<i32>,
    pub return_requested: Option<i32>,
}

#[derive(Clone)]
pub struct Function {
    body: Rc<[Token]>,
    lines: Rc<[u32]>,
    /// The file that defines it, for `BASH_SOURCE`.
    source: Rc<str>,
}

/// What `FUNCNAME` and `BASH_SOURCE` say of a function or a file that runs.
#[derive(Clone)]
struct Frame {
    name: Rc<str>,
    source: Rc<str>,
    /// The line it was called from.
    line: u32,
}

/// A word as `set -x` shows it: quoted when the shell would otherwise read it differently.
pub fn quoted(word: &str) -> Cow<'_, str> {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"_-./:=,+@%^".contains(&b) || b >= 0x80;
    if !word.is_empty() && word.bytes().all(plain) {
        return Cow::Borrowed(word);
    }
    Cow::Owned(format!("'{}'", word.replace('\'', "'\\''")))
}

impl Shell {
    pub fn new(cwd: String, mut env: BTreeMap<String, String>, pos_args: Vec<String>) -> Self {
        let umask = env.remove(UMASK).and_then(|mask| u32::from_str_radix(&mask, 8).ok()).filter(|mask| *mask <= 0o777);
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
        let (env, attributes) = vars::first(Rc::new(env));
        let to = [fds::OpenFile::stream(), fds::OpenFile::stream()];
        Self {
            cwd,
            env,
            identity,
            pos_args,
            functions: Rc::new(BTreeMap::new()),
            exported_functions: Rc::default(),
            local_scopes: Vec::new(),
            frames: Rc::default(),
            last_status: 0,
            errexit: false,
            pipefail: false,
            arg0: "sh".into(),
            stands_for: None,
            nounset: false,
            command_string: false,
            xtrace: false,
            ignore_errexit: false,
            input_offset: 0,
            piped: false,
            substitution_status: None,
            noglob: false,
            shopts: session::Shopts::default(),
            loops: 0,
            jump: None,
            streams: [to[0].id, to[1].id],
            to,
            around: Vec::new(),
            held: Rc::default(),
            input_id: fds::new_id(),
            own_input: None,
            input_file: None,
            background: Vec::new(),
            jobs_before: 0,
            beside: None,
            argv0: None,
            clock: 0.0,
            apart: false,
            slept: Rc::default(),
            deadline: None,
            began: std::time::Instant::now(),
            seconds_from: 0.0,
            random: Rc::default(),
            code: Vec::new(),
            at: 0,
            option_at: 0,
            exit_trap: None,
            own: own::Output::default(),
            error_trap: None,
            errtrace: false,
            late: Rc::default(),
            traps: Rc::default(),
            arrays: Rc::new(vars::version()),
            assocs: Rc::default(),
            attributes,
            allexport: false,
            descriptors: Rc::default(),
            dir_stack: Rc::default(),
            aliases: Rc::default(),
            umask,
            pipe_status: Vec::new(),
            dynamic_packages,
            dynamic_packages_raw,
            exit_requested: None,
            return_requested: None,
        }
    }

    fn subshell(&self, pos_args: Vec<String>, arg0: String) -> Self {
        let (env, attributes) = vars::first(self.exported());
        Self {
            cwd: self.cwd.clone(),
            env,
            identity: Rc::clone(&self.identity),
            pos_args,
            functions: Rc::new(self.functions.iter().filter(|(name, _)| self.exported_functions.contains(*name)).map(|(name, function)| (name.clone(), function.clone())).collect()),
            exported_functions: Rc::clone(&self.exported_functions),
            local_scopes: Vec::new(),
            frames: Rc::default(),
            last_status: 0,
            errexit: false,
            pipefail: false,
            arg0,
            stands_for: self.stands_for.clone(),
            nounset: false,
            command_string: false,
            xtrace: false,
            ignore_errexit: false,
            input_offset: 0,
            piped: self.piped,
            substitution_status: None,
            noglob: false,
            shopts: session::Shopts::default(),
            loops: 0,
            jump: None,
            streams: self.streams,
            to: self.to.clone(),
            around: self.around.clone(),
            held: Rc::clone(&self.held),
            input_id: fds::new_id(),
            own_input: None,
            input_file: None,
            background: Vec::new(),
            jobs_before: 0,
            beside: None,
            argv0: None,
            clock: 0.0,
            apart: self.apart,
            slept: Rc::clone(&self.slept),
            deadline: self.deadline,
            began: std::time::Instant::now(),
            seconds_from: 0.0,
            random: Rc::default(),
            code: Vec::new(),
            at: 0,
            option_at: 0,
            exit_trap: None,
            own: self.own,
            error_trap: None,
            errtrace: false,
            late: Rc::default(),
            traps: Rc::default(),
            arrays: Rc::new(vars::version()),
            assocs: Rc::default(),
            attributes,
            allexport: false,
            descriptors: Rc::clone(&self.descriptors),
            dir_stack: Rc::default(),
            aliases: Rc::default(),
            umask: self.umask,
            pipe_status: Vec::new(),
            dynamic_packages: Rc::clone(&self.dynamic_packages),
            dynamic_packages_raw: self.dynamic_packages_raw.clone(),
            exit_requested: None,
            return_requested: None,
        }
    }

    /// `sh args...`: a shell of its own, which this one waits for.
    fn run_shell(&mut self, name: &str, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        // Beside this one it is a process of its own, which has only what a process is given
        if let Some(slot) = self.beside.take().filter(|_| self.exported_functions.is_empty() && self.descriptors.is_empty()) {
            let argv: Vec<String> = std::iter::once(name.to_string()).chain(args.iter().cloned()).collect();
            if self.go_beside(&slot, name, "/pkg/sh", &argv, self.spawn_env(), sdk::Stdin::Bytes(stdin)).is_ok() { return 0; }
        }
        let mut shell = self.subshell(Vec::new(), name.into());
        let status = shell.invoke(args, stdin, stdout, stderr);
        self.clock += shell.clock;
        status
    }

    /// Child environment for `/pkg/*` invocations: keeps user shell exports while restoring
    /// immutable OS-assigned Chronolog provenance and package-map variables from startup.
    pub fn spawn_env(&self) -> BTreeMap<String, String> {
        let mut child = Rc::unwrap_or_clone(self.exported());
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
        match self.umask {
            Some(mask) => { child.insert(UMASK.into(), format!("{mask:03o}")); }
            None => { child.remove(UMASK); }
        }
        child
    }

    pub fn eval(&mut self, script: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        // Its lines count on from the command it is a part of
        self.eval_after(self.line().saturating_sub(1), script, stdin, stdout, stderr)
    }

    /// `eval` for a script that begins after `before` lines.
    fn eval_after(&mut self, before: u32, script: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (tokens, lines) = tokenize_lines(script, before);
        if tokens.contains(&Token::Invalid) {
            let _ = writeln!(stderr, "sh: invalid syntax");
            self.exit_requested = Some(2);
            return 2;
        }
        let at = self.at;
        self.code.push(lines::Code::new(&tokens, lines));
        let rc = self.exec_list(&tokens, &mut 0, &[], stdin, stdout, stderr);
        self.code.pop();
        self.at = at;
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
        while *pos < tokens.len() && !self.stopped() {
            while *pos < tokens.len() && matches!(tokens[*pos], Token::Semi | Token::Newline) {
                *pos += 1;
            }
            if *pos >= tokens.len() {
                break;
            }
            if matches!(tokens[*pos], Token::ArmEnd(_)) {
                break;
            }
            if let Token::Word(w) = &tokens[*pos] {
                if stop_words.contains(&w.as_str()) {
                    break;
                }
            }
            let start = *pos;
            if let Some(end) = background_end(tokens, start) {
                let slot = beside::lone_command(&tokens[start..end]).then(beside::Slot::default);
                if slot.is_some() { self.make_room(stdout, stderr); }
                let status = {
                    let mut child = self.child();
                    child.beside = slot.clone();
                    child.apart = true;
                    let status = child.exec_list(&tokens[start..end], &mut 0, &[], stdin, stdout, stderr);
                    child.finish(status, stdin, stdout, stderr)
                };
                let started = slot.and_then(|slot| slot.take());
                self.started(&tokens[start..end], status, started, stdin, stderr);
                *pos = end + 1;
                self.last_status = 0;
                continue;
            }
            status = self.exec_and_or(tokens, pos, stdin, stdout, stderr);
            self.last_status = status;
            self.statement_done(stdout, stderr);
        }
        status
    }

    /// Something ends the list of commands that runs: `exit`, `return`, `break` or `continue`.
    fn stopped(&mut self) -> bool {
        self.out_of_time() || self.return_requested.is_some() || self.jump.is_some()
    }

    /// Run a loop's body once; false when the loop ends there.
    fn run_body(&mut self, body: &[Token], rc: &mut i32, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> bool {
        self.loops += 1;
        *rc = self.exec_list(body, &mut 0, &[], stdin, stdout, stderr);
        self.loops -= 1;
        match self.jump.take() {
            Some((levels, goes_on)) if levels > 1 => {
                self.jump = Some((levels - 1, goes_on));
                false
            }
            Some((_, goes_on)) => goes_on,
            None => !self.stopped(),
        }
    }

    fn exec_and_or(
        &mut self,
        tokens: &[Token],
        pos: &mut usize,
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        if let Some((name, body)) = function_definition(tokens, pos) {
            let source = self.frames.last().map_or_else(|| "environment".into(), |frame| Rc::clone(&frame.source));
            let lines = self.lines_of(body);
            Rc::make_mut(&mut self.functions).insert(name, Function { body: Rc::from(body), lines, source });
            return 0;
        }

        let mut status = self.last_status;
        let mut run = true;
        loop {
            let (negate, timed) = syntax::before_pipeline(tokens, pos);
            let stages = syntax::stages(tokens, pos);
            // `time` alone is a command
            let nothing = timed.is_some() && matches!(stages[..], [[]]);
            if !nothing && stages.iter().any(|s| s.is_empty()) {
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
                let began = self.started_at();
                status = if nothing { 0 } else { self.exec_pipeline(&stages, stdin, stdout, stderr) };
                if let Some(plain) = timed { self.say_time(began, plain, stdout, stderr); }
                self.ignore_errexit = outer;
                if negate { status = i32::from(status == 0); }
                self.last_status = status;
                // What failed in a block was already seen there
                if !tested && !outer && status != 0 && (stages.len() > 1 || syntax::compound_len(stages[0]) == 0) {
                    self.failed(status, stdin, stdout, stderr);
                }
                if !tested && !outer && self.errexit && status != 0 {
                    self.exit_requested.get_or_insert(status);
                }
            }
            if self.stopped() { break; }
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
            let rc = self.exec_simple(stages[0], stdin, stdout, stderr);
            self.pipe_status.clear();
            self.pipe_status.push(rc);
            return rc;
        }
        self.at = stages[stages.len() - 1].as_ptr() as usize;
        // They run side by side: the one that sleeps longest is waited for
        let (before, mut longest) = (self.napped(), 0.0);
        let mut statuses = Vec::with_capacity(stages.len());
        let (mut input, mut output): (Vec<u8>, Vec<u8>) = (Vec::new(), Vec::new());
        // Of each stage: whether a `yes` in it ran out, and whether it left some of its input unread
        let (mut endless, mut left) = (Vec::with_capacity(stages.len()), Vec::with_capacity(stages.len()));
        let outer = take_endless();
        for (idx, stage) in stages.iter().enumerate() {
            let mut child = if idx == 0 { self.child() } else { self.child_of_rest() };
            let last = idx + 1 == stages.len();
            child.ignore_errexit |= !last;
            child.piped |= !last;
            if !last { child.capture(); }
            child.apart |= !last;
            if last && self.merged() { stdout.append(stderr); }
            let read: &[u8] = if idx == 0 { stdin } else { &input };
            let end = read.as_ptr_range().end as usize;
            take_left();
            let rc = if last {
                let rc = child.exec_simple(stage, read, stdout, stderr);
                child.finish(rc, read, stdout, stderr)
            } else {
                output.clear();
                let rc = child.exec_simple(stage, read, &mut output, stderr);
                child.finish(rc, read, &mut output, stderr)
            };
            // These stop without reading, or with lines still to read
            let stopped = match stage.first() {
                Some(Token::Word(w)) if matches!(w.as_str(), "true" | "false" | ":") => true,
                Some(Token::Word(w)) if matches!(w.as_str(), "read" | "while" | "until") => child.input_offset > 0 && child.input_offset < read.len(),
                _ => false,
            };
            left.push(idx > 0 && (stopped || take_left() == end));
            // The last stage's `yes` is for the pipeline around this one to judge
            endless.push(!last && take_endless());
            if idx == 0 && child.input_id == self.input_id { self.input_offset = child.input_offset; }
            statuses.push(rc);
            if last { self.clock = child.clock; } else { longest = f64::max(longest, child.clock - self.clock); }
            std::mem::swap(&mut input, &mut output);
        }
        if outer { crate::support::endless(); }
        self.nap(longest - (self.napped() - before));
        // A filter whose own reader closed on it closes on what feeds it
        let mut closed = false;
        for idx in (1..stages.len()).rev() {
            let filters = matches!(stages[idx].first(), Some(Token::Word(w)) if ["cat", "tr", "cut", "sed", "grep", "awk", "paste", "nl", "rev"].contains(&w.as_str()));
            closed = left[idx] || (filters && closed);
            if !endless[idx - 1] { continue; }
            if !closed {
                let _ = writeln!(stderr, "yes: stopped after 1 MiB: its reader may want more, and an endless writer cannot run here");
            } else if statuses[idx - 1] == 1 {
                // SIGPIPE
                statuses[idx - 1] = 141;
            }
        }
        let mut result = 0;
        for &rc in &statuses {
            if !self.pipefail || rc != 0 { result = rc; }
        }
        self.pipe_status = statuses;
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
                *pos = syntax::skip_until(tokens, *pos, &["then"]);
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
                *pos = syntax::skip_until(tokens, *pos, &["elif", "else", "fi"]);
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
                        *pos = syntax::skip_until(tokens, *pos, &["fi"]);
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

    /// `for name [in words]; do ... done` and `for ((first; test; next)); do ... done`.
    fn exec_for(
        &mut self,
        tokens: &[Token],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let mut pos = 2;
        let mut rc = 0;
        if let Some(Token::Arithmetic(header)) = tokens.get(1) {
            let parts: Vec<&str> = header.split(';').collect();
            let [first, test, next] = parts[..] else {
                self.fail(2, "for ((: expected three expressions", stderr);
                return 2;
            };
            let body = loop_body(tokens, pos);
            self.arithmetic(first, stdin, stderr);
            while !self.stopped() {
                let goes_on = test.trim().is_empty() || self.arithmetic(test, stdin, stderr).is_some_and(|v| v != 0);
                if !goes_on || !self.run_body(body, &mut rc, stdin, stdout, stderr) { break; }
                self.arithmetic(next, stdin, stderr);
            }
            return self.exit_requested.unwrap_or(rc);
        }
        let Some(Token::Word(name)) = tokens.get(1).filter(|t| matches!(t, Token::Word(w) if builtins::identifier(w))) else {
            self.fail(2, "for: expected a variable's name", stderr);
            return 2;
        };
        let items = self.loop_words(tokens, &mut pos, stdin, stderr);
        if let Some(code) = self.exit_requested { return code; }
        let body = loop_body(tokens, pos);
        for item in items {
            if !self.assign_or_say(name, item, stderr) { return 1; }
            if !self.run_body(body, &mut rc, stdin, stdout, stderr) { break; }
        }
        rc
    }

    /// The words of `for name [in words]`; without `in` they are the script's arguments.
    fn loop_words(&mut self, tokens: &[Token], pos: &mut usize, stdin: &[u8], stderr: &mut Vec<u8>) -> Vec<String> {
        skip_newlines(tokens, pos);
        if !matches!(tokens.get(*pos), Some(Token::Word(w)) if w == "in") { return self.pos_args.clone(); }
        *pos += 1;
        let mut items = Vec::new();
        while let Some(Token::Word(w)) = tokens.get(*pos) {
            self.expand_word_into(w, stdin, stderr, &mut items);
            *pos += 1;
        }
        items
    }

    /// `select name [in words]; do ... done`: a menu, and the body for each line read as an answer.
    fn exec_select(&mut self, tokens: &[Token], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let Some(Token::Word(name)) = tokens.get(1).filter(|t| matches!(t, Token::Word(w) if builtins::identifier(w))) else {
            self.fail(2, "select: expected a variable's name", stderr);
            return 2;
        };
        let mut pos = 2;
        let items = self.loop_words(tokens, &mut pos, stdin, stderr);
        if let Some(code) = self.exit_requested { return code; }
        if items.is_empty() { return 0; }
        let body = loop_body(tokens, pos);
        let (mut rc, mut menu) = (0, true);
        loop {
            if menu {
                let width = items.len().to_string().len();
                for (i, item) in items.iter().enumerate() { let _ = writeln!(stderr, "{:width$}) {item}", i + 1); }
            }
            let prompt = if self.has_value("PS3") { self.value_of("PS3").into_owned() } else { "#? ".into() };
            let _ = write!(stderr, "{prompt}");
            if self.read_line(&["-r".into(), "REPLY".into()], stdin, stderr) != 0 {
                let _ = writeln!(stdout);
                return 1;
            }
            let reply = self.value_of("REPLY").into_owned();
            // An empty line shows the menu again
            menu = reply.is_empty();
            if menu { continue; }
            let item = reply.trim().parse::<usize>().ok().and_then(|n| items.get(n.checked_sub(1)?)).cloned().unwrap_or_default();
            if !self.assign_or_say(name, item, stderr) { return 1; }
            if !self.run_body(body, &mut rc, stdin, stdout, stderr) { return rc; }
        }
    }

    /// `while` and `until`. Only the run's fuel bounds how often they go round.
    fn exec_while(
        &mut self,
        tokens: &[Token],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let until = matches!(&tokens[0], Token::Word(w) if w == "until");
        let test_end = syntax::skip_until(tokens, 1, &["do"]);
        let test = &tokens[1..test_end];
        let body = loop_body(tokens, test_end);
        let mut rc = 0;
        while !self.stopped() {
            let saved_ignore = std::mem::replace(&mut self.ignore_errexit, true);
            let mut status = 0;
            // `break` in the test leaves this loop too
            let goes_on = self.run_body(test, &mut status, stdin, stdout, stderr);
            self.ignore_errexit = saved_ignore;
            if !goes_on || (status != 0) != until { break; }
            if !self.run_body(body, &mut rc, stdin, stdout, stderr) { break; }
        }
        rc
    }

    fn exec_case(
        &mut self,
        tokens: &[Token],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        let Some(Token::Word(subject)) = tokens.get(1) else { return 2 };
        let subject = self.expand_single(subject, stdin, stderr);
        let mut pos = 2;
        skip_newlines(tokens, &mut pos);
        if matches!(tokens.get(pos), Some(Token::Word(w)) if w == "in") {
            pos += 1;
        }
        let mut rc = 0;
        // The arm before ended with `;&`
        let mut runs_on = false;
        while pos < tokens.len() {
            skip_newlines(tokens, &mut pos);
            if matches!(tokens.get(pos), Some(Token::Word(w)) if w == "esac") { break; }
            // The patterns of an arm: `a|b)` or `(a|b)`
            let mut matched = std::mem::take(&mut runs_on);
            while let Some(token) = tokens.get(pos) {
                pos += 1;
                let (text, last) = match token {
                    Token::Word(w) => syntax::last_pattern(w).map_or((w.as_str(), false), |pattern| (pattern, true)),
                    Token::Group(patterns) => (patterns.as_str(), true),
                    _ => continue,
                };
                let mut rest = text;
                while !matched && !text.is_empty() {
                    let end = syntax::find_unquoted(rest, b'|').unwrap_or(rest.len());
                    let pattern = self.expand_pattern(rest[..end].trim(), stdin, stderr);
                    matched = self.pattern(&pattern).matches(&subject);
                    match rest.get(end + 1..) {
                        Some(more) => rest = more,
                        None => break,
                    }
                }
                if last { break; }
            }
            if let Some(code) = self.exit_requested { return code; }
            let end = syntax::skip_until(tokens, pos, &[";;", "esac"]);
            if matched {
                let arm = &tokens[pos..end];
                rc = if arm.iter().all(|t| *t == Token::Newline) { 0 } else { self.exec_list(arm, &mut 0, &[], stdin, stdout, stderr) };
            }
            pos = end;
            if let Some(Token::ArmEnd(then)) = tokens.get(pos) {
                if matched && *then == ArmEnd::Leave { break; }
                runs_on = matched && *then == ArmEnd::Run;
                pos += 1;
            }
            if self.stopped() { break; }
        }
        rc
    }

    fn exec_simple(
        &mut self,
        stage: &[Token],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        self.at = stage.as_ptr() as usize;
        match self.unaliased(stage) {
            Ok(None) => self.exec_command(stage, stdin, stdout, stderr),
            Ok(Some(stage)) => self.exec_command(&stage, stdin, stdout, stderr),
            Err(why) => {
                self.fail(2, &why, stderr);
                2
            }
        }
    }

    fn exec_command(&mut self, stage: &[Token], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let compound = syntax::compound_len(stage);
        let (block, tail) = stage.split_at(compound);
        let descriptors = tail.iter().any(fds::redirects_descriptors).then(|| Rc::clone(&self.descriptors));
        let ids = [self.to[0].id, self.to[1].id];
        let rc = if ids == self.streams && self.own_input.is_none() {
            self.exec_one(block, tail, stdin, stdout, stderr)
        } else {
            // An `exec` has put the shell's input or output elsewhere
            let input = self.own_input.take();
            let (to, outside) = (self.to.clone(), self.streams);
            self.around.extend(outside);
            self.streams = ids;
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let rc = self.exec_one(block, tail, input.as_ref().map_or(stdin, |bytes| bytes), &mut out, &mut err);
            self.streams = outside;
            self.around.truncate(self.around.len() - 2);
            if self.own_input.is_none() { self.own_input = input; }
            let written = self.deliver(&to[0], &out, stdout, stderr).and(self.deliver(&to[1], &err, stdout, stderr));
            self.said(rc, written, stderr)
        };
        self.release(stdout, stderr);
        if let Some(descriptors) = descriptors {
            if rc != 0 || !fds::lone_exec(stage) { self.descriptors = descriptors; }
        }
        rc
    }

    /// A command's status, or that what it wrote could not be kept.
    fn said(&self, rc: i32, written: Result<(), String>, stderr: &mut Vec<u8>) -> i32 {
        let Err(why) = written else { return rc };
        let _ = writeln!(stderr, "sh: {why}");
        1
    }

    /// `exec_simple` for a command that is `block` or the words of `tail`, whose output goes to the buffers.
    fn exec_one(&mut self, block: &[Token], tail: &[Token], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if tail.iter().any(|t| matches!(t, Token::Process(_) | Token::Sink(_))) {
            let mut files = syntax::ProcessFiles::default();
            let mut named = tail.to_vec();
            if let Err(e) = files.prepare(self, &mut named, stdin, stderr) {
                let _ = writeln!(stderr, "sh: process substitution: {e}");
                return 1;
            }
            let to = self.to.clone();
            let rc = self.exec_one(block, &named, stdin, stdout, stderr);
            // After `exec` they are read and written until the shell ends
            if block.is_empty() && fds::lone_exec(&named) { self.late.borrow_mut().push((files, to)); }
            else { files.finish(self, stdout, stderr); }
            return rc;
        }
        let stage = tail;
        let mut group = None;
        self.substitution_status = None;
        // Parse redirections and words
        let mut raw_words: Vec<&str> = Vec::new();
        let mut io = fds::Redirected { input: None, to: self.to.clone() };

        let mut i = 0;
        while i < stage.len() {
            match self.redirect(stage, &mut i, &mut io, stdin, stderr) {
                Ok(true) => continue,
                Ok(false) => {}
                Err((status, why)) => {
                    let _ = writeln!(stderr, "sh: {why}");
                    return status;
                }
            }
            match &stage[i] {
                Token::Word(w) => raw_words.push(w.as_str()),
                Token::Group(_) | Token::Condition(_) | Token::Arithmetic(_) if group.is_none() => group = Some(&stage[i]),
                _ => {
                    let _ = writeln!(stderr, "sh: invalid syntax");
                    return 2;
                }
            }
            i += 1;
        }

        if let Some(end) = syntax::missing_end(block) {
            self.fail(2, &format!("syntax error: expected {end}"), stderr);
            return 2;
        }
        let grouped = group.is_some() || !block.is_empty();
        if grouped && !raw_words.is_empty() { return 2; }
        if !grouped && raw_words == ["exec"] && tail.len() > 1 {
            // They are the shell's from here on
            if let Some(input) = io.input {
                let copied = input.copied();
                match self.input(input) {
                    Ok(bytes) => self.own_input = Some(Rc::new(bytes.into_owned())),
                    Err(why) => {
                        let _ = writeln!(stderr, "sh: {why}");
                        return 1;
                    }
                }
                self.begin(copied.as_deref());
            }
            self.to = io.to;
            return 0;
        }
        let mut cmd_start = 0;
        while let Some(rc) = raw_words.get(cmd_start).and_then(|w| self.array_assign(w, stdin, stderr)) {
            if rc != 0 { return rc; }
            cmd_start += 1;
        }

        // Split leading VAR=VAL assignments; without a command each counts for the next one
        let pure = !grouped && raw_words[cmd_start..].iter().all(|w| assignment(w).is_some());
        let mut assigns: Vec<(String, String)> = Vec::new();
        while let Some((name, append, value)) = raw_words.get(cmd_start).and_then(|w| assignment(w)) {
            let mut value = self.expand_single(value, stdin, stderr);
            if let Some(code) = self.exit_requested { return code; }
            if append { value = self.added(name, &value); }
            cmd_start += 1;
            if !pure {
                assigns.push((name.to_string(), value));
                continue;
            }
            if self.xtrace { let _ = writeln!(stderr, "+ {name}={}", quoted(&value)); }
            if let Err(e) = self.assign(name, value) {
                self.fail(1, &e, stderr);
                return 1;
            }
        }
        if pure { return self.substitution_status.take().unwrap_or(0); }

        // Expand command & arguments
        let mut argv: Vec<String> = Vec::with_capacity(raw_words.len() - cmd_start);
        // The assignments these take are not split
        let declares = raw_words.get(cmd_start).is_some_and(|w| matches!(*w, "export" | "local" | "readonly" | "declare" | "typeset"));
        for &w in &raw_words[cmd_start..] {
            match declares.then(|| assignment(w)).flatten() {
                Some((name, _, value)) if value.starts_with('(') => {
                    if self.prepare_array(raw_words[cmd_start], argv.get(1..).unwrap_or_default(), name, stderr) {
                        self.array_assign(w, stdin, stderr);
                    }
                    // The builtin gives the name its attributes
                    argv.push(name.into());
                }
                Some((name, append, value)) => {
                    let value = self.expand_single(value, stdin, stderr);
                    argv.push(format!("{name}={}", if append { self.added(name, &value) } else { value }));
                }
                None => self.expand_word_into(w, stdin, stderr, &mut argv),
            }
        }
        if let Some(code) = self.exit_requested { return code; }
        if argv.is_empty() && !grouped {
            return self.substitution_status.take().unwrap_or(0);
        }
        if self.xtrace && !argv.is_empty() {
            let words = assigns.iter().map(|(k, v)| format!("{k}={}", quoted(v)));
            let line: Vec<String> = words.chain(argv.iter().map(|a| quoted(a).into_owned())).collect();
            let _ = writeln!(stderr, "+ {}", line.join(" "));
        }

        // Prepare input/output buffers according to redirections
        let redirected = io.input.is_some();
        let copied = io.input.as_ref().and_then(fds::Input::copied);
        // What a group or a function runs may put another file in its place
        let path = io.input.as_ref().filter(|_| !grouped && !self.functions.contains_key(&argv[0])).and_then(|input| self.file_of(input));
        let effective_in = match io.input.map_or(Ok(Cow::Borrowed(stdin)), |input| self.input(input)) {
            Ok(bytes) => bytes,
            Err(why) => {
                let _ = writeln!(stderr, "sh: {why}");
                return 1;
            }
        };

        let input_file = std::mem::replace(&mut self.input_file, path.map(|path| fds::InputFile::new(path, &effective_in)));

        let mut local_out = Vec::new();
        let mut local_err = Vec::new();

        // Variables set for this command only
        let saved_env = if assigns.is_empty() { Vec::new() } else { self.lend(&assigns, stderr) };

        // Most commands can append directly to the next pipeline buffer.
        // Only isolate outputs that will be redirected or combined.
        let ids = [io.to[0].id, io.to[1].id];
        let direct = ids == self.streams;
        self.release(stdout, stderr);
        let (offset, input_id) = (self.input_offset, self.input_id);
        let own_input = if redirected {
            self.begin(copied.as_deref());
            self.own_input.take()
        } else {
            None
        };
        let (outside, to) = (self.streams, self.to.clone());
        if !direct {
            self.around.extend(outside);
            self.streams = ids;
            self.to = io.to.clone();
        }
        let out = if direct { &mut *stdout } else { &mut local_out };
        let err = if direct { &mut *stderr } else { &mut local_err };
        let rc = if let Some(code) = self.exit_requested {
            code
        } else if let Some(Token::Group(script)) = group {
            let mut child = self.child();
            let rc = child.run_script(script, &effective_in, out, err);
            if child.input_id == self.input_id { self.input_offset = child.input_offset; }
            self.clock = child.clock;
            rc
        } else if let Some(Token::Condition(test)) = group {
            self.condition(test, &effective_in, err)
        } else if let Some(Token::Arithmetic(expr)) = group {
            i32::from(self.arithmetic(expr, &effective_in, err).is_none_or(|v| v == 0))
        } else if let Some(Token::Word(w)) = block.first() {
            match w.as_str() {
                "if" => self.exec_if(block, &mut 0, &effective_in, out, err),
                "for" => self.exec_for(block, &effective_in, out, err),
                "select" => self.exec_select(block, &effective_in, out, err),
                "while" | "until" => self.exec_while(block, &effective_in, out, err),
                "case" => self.exec_case(block, &effective_in, out, err),
                "{" => self.exec_list(&block[1..block.len() - 1], &mut 0, &[], &effective_in, out, err),
                _ => 2,
            }
        } else {
            self.dispatch(&argv[0], &argv[1..], &effective_in, out, err)
        };
        if redirected {
            let read = self.input_offset;
            self.input_offset = offset;
            self.input_id = input_id;
            self.own_input = own_input;
            self.find_place();
            if let Some(file) = copied {
                // These leave what they did not read to the next command
                let partly = grouped || self.functions.contains_key(&argv[0]) || lookup::is_builtin(&argv[0]);
                self.read_to(&file, if partly { read } else { effective_in.len() });
            }
        }
        if !direct {
            self.around.truncate(self.around.len() - 2);
            self.streams = outside;
            self.to = to;
        }

        self.input_file = input_file;
        self.give_back(saved_env);

        if direct {
            if self.merged() { stdout.append(stderr); }
            return rc;
        }

        let written = self.deliver(&io.to[0], &local_out, stdout, stderr).and(self.deliver(&io.to[1], &local_err, stdout, stderr));
        let rc = self.said(rc, written, stderr);
        if self.merged() { stdout.append(stderr); }
        rc
    }

    /// Whether a package has a program for `name`; the image's names for this shell's commands are none.
    fn has_program(&self, name: &str) -> bool {
        self.dynamic_packages.contains_key(name)
            || std::path::Path::new("/pkg").join(name).exists() && !crate::support::is_shell_name(name)
    }

    /// The command this program was started as (`["ls", "-l"]`): as `dispatch`, but its input is
    /// read only where the command wants it.
    pub fn start(&mut self, cmd: &str, args: &[String], stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let cmd = package_command(cmd).filter(|name| !self.has_program(name)).unwrap_or(cmd);
        if cmd == "cat" && args.iter().all(|a| matches!(a.as_str(), "-" | "-u")) && args.iter().filter(|a| *a == "-").count() < 2 && !self.has_program(cmd) {
            if let Some(done) = stdin.pass_on(&mut std::io::stdout().lock()) {
                let Err(e) = done else { return 0 };
                if e.kind() == std::io::ErrorKind::BrokenPipe { sdk::die(own::SIGPIPE); }
                let _ = writeln!(stderr, "cat: {}", coreutils::reason(&e));
                return 1;
            }
        }
        if cmd == "sleep" && !self.has_program(cmd) { return self.sleep(args, stdout, stderr); }
        // These start commands, which may want it, or are the language itself
        let starts = match cmd {
            "find" => args.iter().any(|a| matches!(a.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir")),
            "env" => !args.is_empty(),
            _ => false,
        };
        if !starts && !(crate::support::program_first(cmd, args) && self.has_program(cmd)) {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            take_unsupported();
            let rc = match cmd {
                "find" => Some(self.find(args, &[], &mut out, &mut err)),
                "git" if !git_goes_out(args) && !git_runs_commands(args) => Some(git::run(args, &self.cwd, &self.env, stdin, &mut out, &mut err)),
                _ => coreutils::try_run(cmd, args, &self.cwd, &self.env, &self.identity, stdin, &mut out, &mut err),
            };
            if let Some(rc) = rc.filter(|_| !take_unsupported()) {
                stdout.append(&mut out);
                stderr.append(&mut err);
                return rc;
            }
        }
        self.dispatch(cmd, args, stdin, stdout, stderr)
    }

    /// Run a command by its name or path. A builtin that does not support what it is asked leaves
    /// the command to the installed program of its name.
    pub fn dispatch(&mut self, cmd: &str, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let is_function = self.functions.contains_key(cmd);
        let unread = self.input_offset;
        // A directory of the script's own on PATH comes before the system's commands
        if !is_function && !cmd.contains('/') && !lookup::is_builtin(cmd) {
            if let Some((file, true)) = self.on_path(cmd).filter(|(file, _)| self.stands_for.as_deref() != Some(cmd) && own_command(file).as_deref() != Some(cmd)) {
                return self.run_file(cmd, &file, args, stdin.get(unread..).unwrap_or_default(), stdout, stderr);
            }
        }
        if !is_function && crate::support::program_first(cmd, args) {
            if let Some(rc) = self.run_package(cmd, args, stdin.get(unread..).unwrap_or_default(), stdout, stderr) { return rc; }
        }
        let (out, err) = (stdout.len(), stderr.len());
        take_unsupported();
        let rc = self.builtin(cmd, args, stdin, stdout, stderr);
        if !take_unsupported() || is_function { return rc; }
        let message = stderr.split_off(err.min(stderr.len()));
        stdout.truncate(out);
        if let Some(rc) = self.run_package(cmd, args, stdin.get(unread..).unwrap_or_default(), stdout, stderr) { return rc; }
        stderr.extend(message);
        if let Some(package) = fs::read_to_string(crate::pkg::LIST).ok().and_then(|list| crate::pkg::provider(cmd, &list)) {
            let _ = writeln!(stderr, "{cmd}: the shell's own {cmd} is a short one; for the full one: pkg add {package}");
        }
        rc
    }

    /// Start the program that a package has for `name`; None without one. `stdin` is what it reads.
    fn run_package(&mut self, name: &str, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Option<i32> {
        if name.contains('/') { return None; }
        let installed = self.dynamic_packages.get(name).cloned();
        if !self.has_program(name) { return None; }
        let argv: Vec<String> = std::iter::once(name.to_string()).chain(args.iter().cloned()).collect();
        self.write_out(stdout, stderr);
        if installed.is_none() {
            if let Some(slot) = self.beside.take() {
                match self.go_beside(&slot, name, &format!("/pkg/{name}"), &argv, self.spawn_env(), sdk::Stdin::Bytes(stdin)) {
                    Ok(()) => return Some(0),
                    Err(code) if code == format!("errno:{}", sdk::ERRNO_NOENT) => return None,
                    // Run as any other, which says what is wrong
                    Err(_) => {}
                }
            }
        }
        let ran = match installed {
            Some(program) => sdk::spawn_program(&program, &argv, &self.spawn_env(), &self.cwd, stdin),
            // Started in a terminal, it may end with a code that asks for a job (src/os-topic.mjs, NEEDS_TERMINAL)
            None if self.env.contains_key("CHRONOLOG_TERMINAL") => sdk::spawn_package_answering(name, &argv, &self.spawn_env(), &self.cwd, stdin),
            None => sdk::spawn_package(name, &argv, &self.spawn_env(), &self.cwd, stdin),
        };
        match ran {
            Ok(res) => Some(finished(name, res, stdout, stderr)),
            Err(code) if code == "proc:unknown_package" => None,
            Err(code) if code == "proc:output_too_large" => {
                let _ = writeln!(stderr, "sh: {name}: it printed more than 4 MiB, which is not shown; send its output to a file: {name} ... > file");
                Some(126)
            }
            Err(code) => {
                let _ = writeln!(stderr, "sh: {name}: {code}");
                Some(126)
            }
        }
    }

    fn builtin(
        &mut self,
        cmd: &str,
        args: &[String],
        stdin: &[u8],
        stdout: &mut Vec<u8>,
        stderr: &mut Vec<u8>,
    ) -> i32 {
        // What runs a command more than once, or acts on its status, waits for it
        if self.functions.contains_key(cmd) || !beside::PASSES_ON.contains(&cmd) && !self.is_own_shell(cmd) && (lookup::is_builtin(cmd) || crate::support::is_shell_name(cmd)) {
            self.beside = None;
        }
        // A function comes before a builtin of its name, which it may itself call with `builtin`
        if let Some(function) = self.functions.get(cmd).cloned() {
            let saved_args = std::mem::replace(&mut self.pos_args, args.to_vec());
            let saved_ret = self.return_requested.take();
            let saved_loops = std::mem::take(&mut self.loops);
            self.local_scopes.push(vars::Scope::default());
            let (line, at) = (self.line(), self.at);
            Rc::make_mut(&mut self.frames).push(Frame { name: cmd.into(), source: function.source, line });
            self.code.push(lines::Code::new(&function.body, function.lines));
            let rc = self.exec_list(&function.body, &mut 0, &[], stdin, stdout, stderr);
            self.code.pop();
            self.at = at;
            Rc::make_mut(&mut self.frames).pop();
            let final_rc = self.return_requested.take().unwrap_or(rc);
            let scope = self.local_scopes.pop().unwrap_or_default();
            self.restore(scope);
            self.pos_args = saved_args;
            self.loops = saved_loops;
            self.return_requested = saved_ret;
            return final_rc;
        }

        match cmd {
            "cd" => {
                let args = &args[usize::from(args.first().is_some_and(|a| a == "--"))..];
                let back = args.first().is_some_and(|a| a == "-").then(|| self.value_of("OLDPWD").into_owned());
                let explicit = back.as_deref().or(args.first().map(String::as_str));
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
                    if back.is_some() { let _ = writeln!(stdout, "{abs}"); }
                    let from = std::mem::replace(&mut self.cwd, abs.clone());
                    Rc::make_mut(&mut self.env).insert("PWD".to_string(), abs);
                    let _ = self.assign("OLDPWD", from);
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
                let found = (!file.contains('/')).then(|| self.value_of("PATH").split(':').map(|dir| format!("{dir}/{file}"))
                    .find(|path| fs::metadata(coreutils::resolve_path(&self.cwd, path)).is_ok_and(|m| m.is_file()))).flatten();
                let file = found.as_ref().unwrap_or(file);
                let abs = coreutils::resolve_path(&self.cwd, file);
                let script = if matches!(abs.as_str(), "/dev/stdin" | "/dev/fd/0" | "/proc/self/fd/0") {
                    let rest = stdin.get(self.input_offset..).unwrap_or_default();
                    self.input_offset = stdin.len();
                    String::from_utf8_lossy(rest).into_owned()
                } else if let Some(text) = coreutils::system_text(&abs) {
                    text.into()
                } else {
                    let Ok(script) = read_script(file, &abs, stderr) else {
                        let _ = writeln!(stderr, "sh: {file}: No such file or directory");
                        return 1;
                    };
                    script
                };
                let saved_args = if args.len() > 1 {
                    Some(std::mem::replace(&mut self.pos_args, args[1..].to_vec()))
                } else {
                    None
                };
                let saved_return = self.return_requested.take();
                let line = self.line();
                Rc::make_mut(&mut self.frames).push(Frame { name: "source".into(), source: file.as_str().into(), line });
                let rc = self.eval_after(0, &script, stdin, stdout, stderr);
                Rc::make_mut(&mut self.frames).pop();
                // `return` ends the file, not what it is read from
                let rc = self.return_requested.take().unwrap_or(rc);
                self.return_requested = saved_return;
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
            "export" | "readonly" | "declare" | "typeset" | "local" => return self.declare(cmd, args, stdout, stderr),
            "unset" => return self.unset(args, stderr),
            "set" => return self.options(args, stdout, stderr),
            "read" => return self.read_line(args, stdin, stderr),
            "trap" => return self.trap(args, stdout, stderr),
            "kill" => return self.kill(args, stdin, stdout, stderr),
            // A function of the script's own comes before these
            _ if !self.functions.contains_key(cmd) && PROCESS_COMMANDS.contains(&cmd) => return match cmd {
                "pgrep" | "pkill" => self.pgrep(cmd, args, stdin, stdout, stderr),
                "ps" => self.ps(args, stdout, stderr),
                "nohup" | "setsid" | "nice" => self.run_as(cmd, args, stdin.get(self.input_offset..).unwrap_or_default(), stdout, stderr),
                "flock" => self.flock(args, stdin.get(self.input_offset..).unwrap_or_default(), stdout, stderr),
                "yes" => self.yes(args, stdout, stderr),
                _ => unreachable!(),
            },
            "disown" => return self.disown(args, stderr),
            "ulimit" => return self.ulimit(args, stdout, stderr),
            // As in a bash that runs a script
            "bg" | "fg" => {
                let _ = writeln!(stderr, "sh: {cmd}: no job control");
                return 1;
            }
            "jobs" => return self.jobs(args, stdout),
            "sleep" => return self.sleep(args, stdout, stderr),
            "timeout" => return self.timeout(args, stdin.get(self.input_offset..).unwrap_or_default(), stdout, stderr),
            "eval" => {
                let code_str = args.join(" ");
                return self.eval(&code_str, stdin, stdout, stderr);
            }
            "break" | "continue" => return self.jump_out(cmd == "continue", args, stderr),
            "getopts" => return self.getopts(args, stderr),
            "command" => return self.command(args, stdin, stdout, stderr),
            "type" => return self.type_words(args, stdout, stderr),
            "builtin" => {
                let Some(name) = args.first() else { return 0 };
                if !lookup::is_builtin(name) {
                    let _ = writeln!(stderr, "sh: builtin: {name}: not a shell builtin");
                    return 1;
                }
                return self.command(args, stdin, stdout, stderr);
            }
            // A run has no processor time of its own to tell
            "times" => {
                stdout.extend_from_slice(b"0m0.000s 0m0.000s\n0m0.000s 0m0.000s\n");
                return 0;
            }
            "which" if args.iter().any(|a| self.on_path(a).is_some()) => {
                let mut rc = 0;
                for name in args.iter().filter(|a| *a != "-a") {
                    match self.find_program(name) {
                        Some(at) => { let _ = writeln!(stdout, "{at}"); }
                        None => rc = 1,
                    }
                }
                return rc;
            }
            "expr" => return crate::expr::run(args, stdout, stderr),
            "printenv" => {
                let Some(name) = args.first() else { return self.env(args, stdin, stdout, stderr) };
                let Some(value) = self.env.get(name).filter(|_| self.is_exported(name)) else { return 1 };
                let _ = writeln!(stdout, "{value}");
                return 0;
            }
            "let" => {
                let mut value = 0;
                for expr in args { value = self.arithmetic(expr, stdin, stderr).unwrap_or(0); }
                return i32::from(value == 0);
            }
            "wait" => return self.wait(args, stdout, stderr),
            "mapfile" | "readarray" => return self.mapfile(args, stdin, stderr),
            "shopt" => return self.shopt(args, stdout, stderr),
            "pushd" | "popd" | "dirs" => return self.directories(cmd, args, stdout, stderr),
            "alias" | "unalias" => return self.alias(cmd, args, stdout, stderr),
            "umask" => return self.umask(args, stdout, stderr),
            "exec" => {
                let Some(program) = args.first() else {
                    return 0;
                };
                let code = self.dispatch(program, &args[1..], stdin, stdout, stderr);
                self.exit_requested = Some(code);
                return code;
            }
            "hash" => return 0,
            "caller" => return self.caller(args, stdout),
            "compgen" => return self.compgen(args, stdout, stderr),
            "test" | "[" if args.iter().any(|a| a == "-v") => {
                let args = self.without_set_tests(args);
                return coreutils::dispatch_test(cmd, &args, &self.cwd, stderr);
            }
            "printf" if args.first().is_some_and(|a| a == "-v") && args.len() > 2 => {
                let mut text = Vec::new();
                let rc = crate::format::printf(&args[2..], &self.env, &mut text, stderr);
                return if self.assign_or_say(&args[1], String::from_utf8_lossy(&text).into_owned(), stderr) { rc } else { 1 };
            }
            "return" => {
                let code = self.status_operand(cmd, args, stderr);
                self.return_requested = Some(code);
                return code;
            }
            "xargs" => {
                return self.builtin_xargs(args, stdin, stdout, stderr);
            }
            "exit" => {
                let code = self.status_operand(cmd, args, stderr);
                self.exit_requested = Some(code);
                return code;
            }
            "env" if !args.is_empty() => return self.env(args, stdin, stdout, stderr),
            _ if self.is_own_shell(cmd) => {
                return self.run_shell(cmd, args, stdin.get(self.input_offset..).unwrap_or_default(), stdout, stderr);
            }
            _ => {}
        }

        let stdin = stdin.get(self.input_offset..).unwrap_or_default();
        // 2. Native Chronolog CLI & CAS-native Git
        if cmd == "chronolog" {
            return chronolog_cli::run(args, &self.cwd, &self.exported(), &self.identity, stdin, stdout, stderr);
        }
        if cmd == "sudo" || cmd == "pkg" {
            let mut argv = Vec::with_capacity(args.len() + 1);
            argv.push(cmd.to_string());
            argv.extend_from_slice(args);
            return chronolog_cli::run(&argv, &self.cwd, &self.exported(), &self.identity, stdin, stdout, stderr);
        }
        if cmd == "git" {
            // External HTTPS `git clone/fetch/push/ls-remote https://...` runs directly via the
            // native Rust WASI `chronolog-tools` binary over `/dev/chronolog` HTTP receipts.
            if git_goes_out(args) {
                let mut tool_args = Vec::with_capacity(args.len() + 2);
                tool_args.push("chronolog-tools".to_string());
                tool_args.push("git-https".to_string());
                tool_args.extend_from_slice(args);
                let tool_env = self.spawn_env();
                self.write_out(stdout, stderr);
                if let Ok(res) = sdk::spawn_package("chronolog-tools", &tool_args, &tool_env, &self.cwd, stdin) {
                    return finished(cmd, res, stdout, stderr);
                }
            }
            // `git bisect run` runs its command in this shell
            let (cwd, env) = (self.cwd.clone(), self.exported());
            let mut exec = |command: &[String], out: &mut Vec<u8>, err: &mut Vec<u8>| self.dispatch(&command[0], &command[1..], &[], out, err);
            return git::run_with(args, &cwd, &env, &Input::Given(stdin), stdout, stderr, Some(&mut exec));
        }

        if cmd == "tar" {
            let (cwd, env) = (self.cwd.clone(), Rc::clone(&self.env));
            let mut through = |name: &str, options: &[&str], bytes: &[u8]| {
                let (mut out, mut err) = (Vec::new(), Vec::new());
                let options: Vec<String> = options.iter().map(|option| option.to_string()).collect();
                match self.child_of_rest().dispatch(name, &options, bytes, &mut out, &mut err) {
                    0 => Ok(out),
                    // As when tar cannot start it, for a tar that has it built in
                    127 => Err(unsupported(format!("{name}: Cannot exec: No such file or directory"))),
                    code => Err(format!("{}{name} ended with status {code}", String::from_utf8_lossy(&err))),
                }
            };
            return crate::archive::tar(args, &cwd, &env, &Input::Given(stdin), stdout, stderr, &mut through);
        }

        // 2a. A path names a Wasm program file (`./hello` after `cc hello.c -o hello`,
        // `/mnt/shared/bin/tool`): run that file, as POSIX shells do for a command with a slash.
        // `/pkg/<name>` stays the package's command.
        if cmd.contains('/') && package_command(cmd).is_none() {
            let path = coreutils::resolve_path(&self.cwd, cmd);
            // `/bin/diff` is the program where a package has it, and else this shell's own
            if let Some(name) = system_command(&path).filter(|_| !std::path::Path::new(&path).exists()) {
                if !self.is_own_shell(name) {
                    if let Some(rc) = self.run_package(name, args, stdin, stdout, stderr) { return rc; }
                }
                return self.dispatch(name, args, stdin, stdout, stderr);
            }
            return self.run_file(cmd, &path, args, stdin, stdout, stderr);
        }

        // 2b. `/pkg/<name>` is the package's program, or this shell's own command of that name
        if let Some(name) = package_command(cmd) {
            if !self.dynamic_packages.contains_key(name) && crate::support::is_shell_name(name) {
                return self.dispatch(name, args, stdin, stdout, stderr);
            }
            return self.run_package(name, args, stdin, stdout, stderr).unwrap_or_else(|| {
                let _ = writeln!(stderr, "sh: {cmd}: command not found");
                127
            });
        }

        // 3. In-process POSIX coreutils
        if cmd == "find" { return self.find(args, stdin, stdout, stderr); }
        // Those that read the environment get the exported variables
        let env = if matches!(cmd, "env" | "printenv" | "awk" | "jq" | "date" | "ls" | "ll" | "la" | "stat" | "diff" | "cal" | "pr" | "envsubst") { self.exported() } else { Rc::clone(&self.env) };
        let makes = self.to_be_made(cmd, args);
        if let Some(rc) = coreutils::try_run(cmd, args, &self.cwd, &env, &self.identity, &Input::Given(stdin), stdout, stderr) {
            for path in makes {
                if let Ok(meta) = fs::metadata(&path) { self.made(&path, meta.is_dir()); }
            }
            return rc;
        }

        // 4. The program of a package
        if let Some(rc) = self.run_package(cmd, args, stdin, stdout, stderr) { return rc; }
        // Directly-compiled Rust WASI multicall binary (/pkg/chronolog-tools)
        if matches!(cmd, "npm" | "npx" | "curl" | "wget" | "unzip" | "zip") {
            let mut tool_args = Vec::with_capacity(args.len() + 1);
            tool_args.push(cmd.to_string());
            tool_args.extend_from_slice(args);
            let tool_env = self.spawn_env();
            self.write_out(stdout, stderr);
            if let Ok(res) = sdk::spawn_package("chronolog-tools", &tool_args, &tool_env, &self.cwd, stdin) {
                return finished(cmd, res, stdout, stderr);
            }
        }
        // Python-hosted drivers that must execute inside CPython (pip, pytest)
        let py_driver: Option<&str> = match cmd {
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
            self.write_out(stdout, stderr);
            if let Ok(res) = sdk::spawn_package("python3", &py_args, &py_env, &self.cwd, stdin) {
                return finished(cmd, res, stdout, stderr);
            }
        }
        if let Some((file, _)) = self.on_path(cmd) {
            return self.run_file(cmd, &file, args, stdin, stdout, stderr);
        }
        let _ = writeln!(stderr, "sh: {cmd}: command not found");
        if let Some(say) = fs::read_to_string(crate::pkg::LIST).ok().and_then(|list| crate::pkg::absent(cmd, &list)) {
            let _ = writeln!(stderr, "{cmd}: {say}");
        }
        127
    }

    /// Whether `cmd` names a shell that this program stands in for. A package of that name comes
    /// first; `/pkg/sh` in the image is this program itself, so only an installed `sh` counts.
    pub fn is_own_shell(&self, cmd: &str) -> bool {
        let name = package_command(cmd).unwrap_or(cmd);
        matches!(name, "sh" | "bash" | "dash" | "ash") && !self.dynamic_packages.contains_key(name)
            && (cmd == "sh" || !std::path::Path::new("/pkg").join(name).exists() || crate::support::is_shell_name(name))
    }

    /// Run the file at `path`, which `cmd` names: a Wasm program, or an executable script through
    /// its `#!` line, or by this shell without one. A program is told the name it was called by, a
    /// script the file that PATH led to.
    fn run_file(&mut self, cmd: &str, path: &str, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let file = if cmd.contains('/') { cmd } else { path };
        let mut refuse = |code: i32, why: &str| {
            let _ = writeln!(stderr, "sh: {file}: {why}");
            code
        };
        let mut head = Vec::new();
        match fs::metadata(path) {
            Err(_) => return refuse(127, "No such file or directory"),
            Ok(meta) if meta.is_dir() => return refuse(126, "Is a directory"),
            Ok(_) => {}
        }
        if let Err(e) = fs::File::open(path).and_then(|f| f.take(512).read_to_end(&mut head)) { return refuse(126, &e.to_string()); }
        if head.starts_with(b"\0asm") { return self.run_program(cmd, path, args, stdin, stdout, stderr); }
        if crate::access::access(path) & crate::access::EXECUTE == 0 { return refuse(126, "Permission denied (chmod +x makes it executable)"); }
        let line = head.strip_prefix(b"#!").map(|rest| String::from_utf8_lossy(rest.split(|b| *b == b'\n').next().unwrap_or(rest)).trim().to_string());
        if line.is_none() && head.contains(&0) { return refuse(126, "cannot execute binary file"); }
        let line = line.filter(|l| !l.is_empty()).unwrap_or_else(|| "/bin/sh".into());
        let (interpreter, option) = line.split_once(char::is_whitespace).unwrap_or((&line, ""));
        // The rest of the line is one argument, but `env -S` splits it
        let mut argv: Vec<String> = Vec::new();
        let mut name = system_command(interpreter).unwrap_or(interpreter).to_string();
        let option = option.trim();
        if name == "env" {
            let mut words = option.split_whitespace().skip_while(|w| *w == "-S").map(str::to_string);
            name = words.next().unwrap_or_default();
            argv.extend(words);
        } else if !option.is_empty() {
            argv.push(option.into());
        }
        argv.push(file.to_string());
        argv.extend_from_slice(args);
        if self.is_own_shell(&name) {
            return self.run_shell(&name, &argv, stdin, stdout, stderr);
        }
        let program = coreutils::resolve_path(&self.cwd, &name);
        let package = package_command(&name).is_some();
        if name.contains('/') && !package && fs::metadata(&program).is_ok() {
            // An interpreter is a program, not another script
            return self.run_program(&name, &program, &argv, stdin, stdout, stderr);
        }
        if name.is_empty() || (name.contains('/') && !package) || coreutils::locate(&name, &self.env).is_none() {
            return refuse(127, &format!("{line}: bad interpreter: No such file or directory"));
        }
        self.dispatch(&name, &argv, stdin, stdout, stderr)
    }

    /// Run the Wasm program at `path`, or this shell's own command it is a link to.
    fn run_program(&mut self, cmd: &str, path: &str, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        match own_command(path) {
            Some(name) if self.is_own_shell(&name) => self.run_shell(cmd, args, stdin, stdout, stderr),
            Some(name) => self.dispatch(&name, args, stdin, stdout, stderr),
            None => self.run_wasm(cmd, path, args, stdin, stdout, stderr),
        }
    }

    fn run_wasm(&mut self, cmd: &str, path: &str, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let started_as = self.argv0.take().unwrap_or_else(|| cmd.into());
        let argv: Vec<String> = std::iter::once(started_as.clone()).chain(args.iter().cloned()).collect();
        self.write_out(stdout, stderr);
        let mut env = self.spawn_env();
        env.insert(STARTED_AS.into(), started_as);
        let slot = self.beside.take();
        let input = || self.input_file.as_ref().and_then(|file| file.open(stdin)).map_or(sdk::Stdin::Bytes(stdin), sdk::Stdin::File);
        if slot.is_some_and(|slot| self.go_beside(&slot, cmd, path, &argv, env.clone(), input()).is_ok()) { return 0; }
        let (code, why) = match sdk::spawn_path(path, &argv, &env, &self.cwd, input()) {
            Ok(res) => return finished(cmd, res, stdout, stderr),
            Err(code) if code == format!("errno:{}", sdk::ERRNO_NOENT) => (127, "No such file or directory".into()),
            Err(code) if code == format!("errno:{}", sdk::ERRNO_NOEXEC) || code == format!("errno:{}", sdk::ERRNO_ACCES) =>
                (126, "cannot execute: not a Wasm program".into()),
            Err(code) if code == format!("errno:{}", sdk::ERRNO_AGAIN) => (126, "this command has started too many programs".into()),
            Err(code) => (126, code),
        };
        let _ = writeln!(stderr, "sh: {cmd}: {why}");
        code
    }

    /// The status `exit` and `return` take: their operand modulo 256.
    fn status_operand(&self, cmd: &str, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let Some(arg) = args.first() else { return self.last_status };
        arg.trim().parse::<i64>().map_or_else(|_| {
            let _ = writeln!(stderr, "sh: {cmd}: {arg}: numeric argument required");
            2
        }, |n| n.rem_euclid(256) as i32)
    }

    /// `env [-i] [-0] [-a name] [-u name] [-C directory] [-S words] [NAME=value...] [command [args...]]`
    fn env(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let mut child = self.child();
        child.env = self.exported();
        child.attributes = Rc::default();
        let mut refuse = |why: String| {
            let _ = writeln!(stderr, "env: {why}");
            125
        };
        let mut args = args.to_vec();
        let (mut i, mut end, mut directory) = (0, "\n", None);
        // Options end where the first assignment or the command is
        while let Some(arg) = args.get(i).filter(|a| a.starts_with('-')).cloned() {
            i += 1;
            let env = Rc::make_mut(&mut child.env);
            match arg.as_str() {
                "--" => break,
                "-" | "-i" | "--ignore-environment" => { env.clear(); continue; }
                "-0" | "--null" => { end = "\0"; continue; }
                _ => {}
            }
            let taken = [("-u", "--unset"), ("-C", "--chdir"), ("-S", "--split-string"), ("-a", "--argv0")].into_iter().find_map(|(short, long)| {
                if arg == short || arg == long { return Some((short, None)); }
                let joined = arg.strip_prefix(long).and_then(|rest| rest.strip_prefix('=')).or_else(|| arg.strip_prefix(short));
                joined.map(|value| (short, Some(value.to_string())))
            });
            let Some((option, value)) = taken else { return refuse(unsupported(format!("unsupported option {arg}"))); };
            let value = match value {
                Some(value) => value,
                None => {
                    i += 1;
                    let Some(value) = args.get(i - 1) else { return refuse(format!("option requires an argument -- '{}'", &option[1..])); };
                    value.clone()
                }
            };
            match option {
                "-u" => { env.remove(&value); }
                "-C" => directory = Some(value),
                "-a" => child.argv0 = Some(value),
                _ => {
                    let Some(words) = split_words(&value) else { return refuse(format!("no terminating quote in -S string: {value}")); };
                    args.splice(..i, words);
                    i = 0;
                }
            }
        }
        while let Some((name, value)) = args.get(i).and_then(|arg| arg.split_once('=')) {
            Rc::make_mut(&mut child.env).insert(name.into(), value.into());
            i += 1;
        }
        let Some(command) = args.get(i) else {
            if directory.is_some() { return refuse("must specify command with --chdir (-C)".into()); }
            for (name, value) in child.env.iter() { let _ = write!(stdout, "{name}={value}{end}"); }
            return 0;
        };
        if end == "\0" { return refuse("cannot specify --null (-0) with command".into()); }
        if let Some(directory) = directory {
            let path = coreutils::resolve_path(&self.cwd, &directory);
            let why = match fs::metadata(&path) {
                Ok(meta) if meta.is_dir() => None,
                Ok(_) => Some("Not a directory"),
                Err(_) => Some("No such file or directory"),
            };
            if let Some(why) = why { return refuse(format!("cannot change directory to '{directory}': {why}")); }
            // A shell that starts there finds that `PWD` is not where it is, and corrects it
            if child.env.contains_key("PWD") { Rc::make_mut(&mut child.env).insert("PWD".into(), path.clone()); }
            child.cwd = path;
        }
        child.dispatch(command, &args[i + 1..], stdin, stdout, stderr)
    }

    fn builtin_xargs(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut max_args, mut at_once) = (usize::MAX, 1);
        let mut replace: Option<String> = None;
        let mut delimiter: Option<u8> = None;
        let (mut lines, mut skip_empty) = (false, false);
        let mut i = 0;
        let mut args = Cow::Borrowed(args);
        while let Some(arg) = args.get(i).filter(|a| a.len() > 1 && a.starts_with('-')).cloned() {
            if arg.starts_with("--") && arg.len() > 2 {
                // Only its own options: the command's may have the same names
                let short = crate::support::short_options("xargs", std::slice::from_ref(&arg));
                if short.first() != Some(&arg) {
                    args.to_mut().splice(i..=i, short.into_owned());
                    continue;
                }
            }
            i += 1;
            if arg == "--" { break; }
            let mut flags = arg[1..].char_indices();
            while let Some((at, flag)) = flags.next() {
                match flag {
                    '0' => delimiter = Some(0),
                    'r' => skip_empty = true,
                    'n' | 'I' | 'd' | 'P' | 'L' => {
                        let mut value = arg[at + 2..].to_string();
                        if value.is_empty() {
                            value = args.get(i).cloned().unwrap_or_default();
                            i += 1;
                        }
                        let count = value.parse::<usize>().ok().filter(|&n| n > 0 || flag == 'P');
                        match (flag, count) {
                            ('I', _) if !value.is_empty() => replace = Some(value),
                            ('d', _) => delimiter = Some(coreutils::escapes(&value, coreutils::Escapes::Quotes).0.first().copied().unwrap_or(0)),
                            // 0 is as many as there may be
                            ('P', Some(n)) => at_once = if n == 0 { beside::AT_ONCE } else { n.min(beside::AT_ONCE) },
                            ('n', Some(n)) => max_args = n,
                            ('L', Some(n)) => (max_args, lines) = (n, true),
                            _ => {
                                let _ = writeln!(stderr, "xargs: -{flag} {value}: invalid value");
                                return 1;
                            }
                        }
                        break;
                    }
                    _ => {
                        let _ = writeln!(stderr, "xargs: {}", unsupported(format!("unsupported option {arg}")));
                        return 1;
                    }
                }
            }
        }
        let command = match args.get(i..) {
            Some(command) if !command.is_empty() => command.to_vec(),
            _ => vec!["echo".to_string()],
        };
        let stdin = stdin.get(self.input_offset..).unwrap_or_default();
        let text = String::from_utf8_lossy(stdin);
        let items: Vec<String> = if let Some(delimiter) = delimiter {
            let mut items: Vec<String> = stdin.split(|&b| b == delimiter).map(|s| String::from_utf8_lossy(s).into_owned()).collect();
            if items.last().is_some_and(String::is_empty) { items.pop(); }
            items
        } else if replace.is_some() || lines {
            text.lines().map(str::trim_start).filter(|l| !l.is_empty()).map(str::to_string).collect()
        } else {
            match xargs_words(&text) {
                Some(words) => words,
                None => {
                    let _ = writeln!(stderr, "xargs: unmatched quote");
                    return 1;
                }
            }
        };
        let commands: Vec<Vec<String>> = if let Some(replace) = &replace {
            items.iter().map(|item| command.iter().map(|part| part.replace(replace, item)).collect()).collect()
        } else if items.is_empty() {
            if skip_empty { Vec::new() } else { vec![command] }
        } else {
            items.chunks(max_args).map(|group| {
                let words = group.iter().flat_map(|item| if lines { item.split_whitespace().map(str::to_string).collect() } else { vec![item.clone()] });
                command.iter().cloned().chain(words).collect()
            }).collect()
        };
        let mut rc = 0;
        let mut running: std::collections::VecDeque<Rc<beside::Beside>> = std::collections::VecDeque::new();
        for argv in commands {
            // The one that was started first ends first, so the output is the same however many run
            if running.len() >= at_once {
                if let Some(first) = running.pop_front() { rc = xargs_status(rc, self.ended(&first, stdout, stderr)); }
            }
            let slot = (at_once > 1).then(beside::Slot::default);
            self.beside = slot.clone();
            rc = xargs_status(rc, self.dispatch(&argv[0], &argv[1..], &[], stdout, stderr));
            self.beside = None;
            running.extend(slot.and_then(|slot| slot.take()));
            if matches!(rc, 126 | 127) || self.exit_requested.is_some() { break; }
        }
        for started in running { rc = xargs_status(rc, self.ended(&started, stdout, stderr)); }
        rc
    }
}

/// The status of `xargs` after `before`, once a command ended with `code`.
fn xargs_status(before: i32, code: i32) -> i32 {
    match code {
        _ if matches!(before, 126 | 127) => before,
        0 => before,
        126 | 127 => code,
        _ => 123,
    }
}

/// Whether git talks to another host here, which `chronolog-tools` does.
fn git_runs_commands(args: &[String]) -> bool {
    args.windows(2).any(|w| w[0] == "bisect" && w[1] == "run")
}

fn git_goes_out(args: &[String]) -> bool {
    args.first().is_some_and(|sub| matches!(sub.as_str(), "clone" | "fetch" | "push" | "ls-remote"))
        && args.iter().skip(1).any(|a| a.starts_with("https://") || a.starts_with("http://"))
}

/// The package a path names as a command: `/pkg/jq`, but no file inside a package.
fn package_command(path: &str) -> Option<&str> {
    path.strip_prefix("/pkg/").filter(|name| !name.is_empty() && !name.contains('/'))
}

/// The command of this shell's own that `path`, a file elsewhere, is a link to: `ls` for a link to
/// `/bin/ls`. The file behind it is this program, which goes by the name it is started by.
fn own_command(path: &str) -> Option<String> {
    let real = crate::access::real_path(path).filter(|real| real != path)?;
    system_command(&real).filter(|name| crate::support::is_shell_name(name)).map(str::to_string)
}

/// The command's name in a path of the system's own directories, which this shell stands for.
fn system_command(path: &str) -> Option<&str> {
    let (dir, name) = path.rsplit_once('/')?;
    (matches!(dir, "/bin" | "/usr/bin" | "/usr/local/bin") && !name.is_empty()).then_some(name)
}

/// What xargs reads as arguments: words, where quotes and a backslash keep blanks. None for a quote left open.
fn xargs_words(text: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' | '"' => {
                let word = word.get_or_insert_default();
                loop {
                    match chars.next()? {
                        end if end == c => break,
                        inner => word.push(inner),
                    }
                }
            }
            '\\' => word.get_or_insert_default().extend(chars.next()),
            c if c.is_ascii_whitespace() => words.extend(word.take()),
            c => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    Some(words)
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

/// Where a list that runs in the background (`a && b &`) ends, at its `&`.
fn background_end(tokens: &[Token], start: usize) -> Option<usize> {
    let mut pos = start;
    // `name () {` is a definition, not a command with a list
    function_definition(tokens, &mut pos);
    loop {
        syntax::before_pipeline(tokens, &mut pos);
        syntax::stages(tokens, &mut pos);
        match tokens.get(pos) {
            Some(Token::AndIf | Token::OrIf) => pos += 1,
            Some(Token::Background) => return Some(pos),
            _ => return None,
        }
        skip_newlines(tokens, &mut pos);
    }
}

/// `name() body`, `name () body` or `function name body` at `pos`, which then is after it.
fn function_definition<'a>(tokens: &'a [Token], pos: &mut usize) -> Option<(String, &'a [Token])> {
    let word = |at: usize| match tokens.get(at) {
        Some(Token::Word(w)) => Some(w.as_str()),
        _ => None,
    };
    let empty_group = |at: usize| matches!(tokens.get(at), Some(Token::Group(g)) if g.trim().is_empty());
    let first = word(*pos)?;
    let (name, mut at) = if first == "function" {
        let name = word(*pos + 1)?;
        (name.trim_end_matches("()"), *pos + 2 + usize::from(empty_group(*pos + 2)))
    } else if let Some(name) = first.strip_suffix("()") {
        (name, *pos + 1)
    } else if empty_group(*pos + 1) {
        (first, *pos + 2)
    } else {
        return None;
    };
    if name.is_empty() || name.contains(['$', '\'', '"', '`', '=']) { return None; }
    skip_newlines(tokens, &mut at);
    let len = syntax::compound_len(&tokens[at..]);
    let body = match tokens.get(at)? {
        Token::Word(w) if w == "{" && len > 1 => &tokens[at + 1..at + len - 1],
        Token::Group(_) => &tokens[at..=at],
        _ if len > 0 => &tokens[at..at + len],
        _ => return None,
    };
    *pos = at + len.max(1);
    Some((name.to_string(), body))
}

/// The commands between `do` and `done` of a loop whose header ends at `pos`.
fn loop_body(tokens: &[Token], pos: usize) -> &[Token] {
    let start = syntax::skip_until(tokens, pos, &["do"]) + 1;
    tokens.get(start..tokens.len().saturating_sub(1)).unwrap_or_default()
}

/// `name=value` or `name+=value`: the name, whether it adds to what the variable has, and the value.
fn assignment(word: &str) -> Option<(&str, bool, &str)> {
    let (name, value) = word.split_once('=')?;
    let (name, append) = name.strip_suffix('+').map_or((name, false), |name| (name, true));
    builtins::identifier(name).then_some((name, append, value))
}

// --- Lexer ---------------------------------------------------------------------------------------

/// What follows an arm of `case` that ran.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmEnd {
    /// `;;`: nothing.
    Leave,
    /// `;&`: the next arm, whatever its pattern.
    Run,
    /// `;;&`: the next arm whose pattern matches.
    Test,
}

/// The descriptor a redirection is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Fd {
    Number(u8),
    /// `{name}>`: the variable has its number, or gets a free one.
    Named(String),
}

impl std::fmt::Display for Fd {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Fd::Number(number) => write!(f, "{number}"),
            Fd::Named(name) => write!(f, "{{{name}}}"),
        }
    }
}

/// What `>&` and `<&` name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dup {
    /// `-`
    Close,
    Number(u8),
    /// The word that follows: `>&"$fd"`
    Word,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Token {
    Word(String),
    Group(String),
    /// `[[ ... ]]` and `(( ... ))`
    Condition(String),
    Arithmetic(String),
    /// `<(...)` and `>(...)`
    Process(String),
    Sink(String),
    Invalid,
    Pipe,
    AndIf,
    OrIf,
    Semi,
    ArmEnd(ArmEnd),
    Background,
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
    /// `3> file`, `3>> file` and `{name}< file`; `<> file` both reads and appends.
    OpenFd { fd: Fd, reads: bool, append: bool },
    /// `>&3`, `2>&3`, `<&"$fd"` and `3>&-`
    DupFd { fd: Fd, from: Dup },
    Heredoc { body: String, expand: bool },
    HereString,
}

/// The words of an `env -S` string: apart by blanks, but for those in quotes or after a backslash. None: a quote is open at its end.
fn split_words(text: &str) -> Option<Vec<String>> {
    let (mut words, mut word, mut quote) = (Vec::new(), None::<String>, None);
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (None, '\'' | '"') => { quote = Some(c); word.get_or_insert_default(); }
            (None, _) if c.is_ascii_whitespace() => words.extend(word.take()),
            (None | Some('"'), '\\') => word.get_or_insert_default().push(chars.next()?),
            _ => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    quote.is_none().then_some(words)
}

/// The script in the file at `path`. The shell holds text: bytes that are not UTF-8 are read as U+FFFD, and one is told of any outside a comment line.
fn read_script(name: &str, path: &str, stderr: &mut Vec<u8>) -> std::io::Result<String> {
    let bytes = match String::from_utf8(fs::read(path)?) {
        Ok(text) => return Ok(text),
        Err(e) => e.into_bytes(),
    };
    let odd = |line: &[u8]| !line.trim_ascii_start().starts_with(b"#") && std::str::from_utf8(line).is_err();
    if let Some(at) = bytes.split(|b| *b == b'\n').position(odd) {
        let _ = writeln!(stderr, "sh: {name}: line {}: warning: bytes that are not UTF-8 are read as U+FFFD", at + 1);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn tokenize(input: &str) -> Vec<Token> {
    lex(input, &mut Vec::new())
}

/// The tokens, and the line each begins on when `before` lines come first.
fn tokenize_lines(input: &str, before: u32) -> (Vec<Token>, Rc<[u32]>) {
    let mut starts = Vec::new();
    let tokens = lex(input, &mut starts);
    let (mut line, mut at) = (before + 1, 0);
    let lines = starts.into_iter().map(|start| {
        line += input.as_bytes()[at..start].iter().filter(|b| **b == b'\n').count() as u32;
        at = start;
        line
    }).collect();
    (tokens, lines)
}

/// Whether a word at the end of `tokens` would begin a command.
fn begins_command(tokens: &[Token]) -> bool {
    match tokens.last() {
        None | Some(Token::Semi | Token::Newline | Token::Pipe | Token::AndIf | Token::OrIf | Token::Background) => true,
        Some(Token::Word(w)) => matches!(w.as_str(), "if" | "elif" | "while" | "until" | "then" | "else" | "do" | "{" | "!" | "time"),
        _ => false,
    }
}

/// `starts` gets where each token begins.
fn lex(input: &str, starts: &mut Vec<usize>) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut begin = 0;
    let bytes = input.as_bytes();
    let mut pending_heredocs: Vec<(usize, String, bool, bool)> = Vec::new(); // (tok_idx, delim, expand, strip_tabs)
    let mut i = 0;
    while i < bytes.len() {
        starts.resize(tokens.len(), begin);
        begin = i;
        let b = bytes[i];
        if b == b' ' || b == b'\t' || b == b'\r' {
            i += 1;
            continue;
        }
        if input[i..].starts_with("\\\n") {
            i += 2;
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
            if let Some((end, text)) = [(ArmEnd::Test, ";;&"), (ArmEnd::Leave, ";;"), (ArmEnd::Run, ";&")].into_iter().find(|(_, text)| input[i..].starts_with(text)) {
                tokens.push(Token::ArmEnd(end));
                i += text.len();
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
                // `|&` is `2>&1 |`
                let both = bytes.get(i + 1) == Some(&b'&');
                if both { tokens.push(Token::ErrToOut); }
                tokens.push(Token::Pipe);
                i += 1 + usize::from(both);
            }
            continue;
        }
        if let Some((token, len)) = descriptor_redirection(&bytes[i..]) {
            tokens.push(token);
            i += len;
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
        if b == b'&' {
            tokens.push(Token::Background);
            i += 1;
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
        if input[i..].starts_with("1>") || input[i..].starts_with("0<") { i += 1; }
        if bytes[i] == b'>' && bytes.get(i + 1) != Some(&b'(') {
            if input[i..].starts_with(">|") {
                tokens.push(Token::RedirOut);
                i += 2;
            } else if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                tokens.push(Token::RedirAppend);
                i += 2;
            } else {
                tokens.push(Token::RedirOut);
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'(' || matches!(bytes[i], b'<' | b'>') && bytes.get(i + 1) == Some(&b'(') {
            let open = i + usize::from(bytes[i] != b'(');
            let Some(close) = syntax::close_paren(bytes, open) else {
                return vec![Token::Invalid];
            };
            let script = input[open + 1..close].to_string();
            tokens.push(match syntax::arithmetic(input, open, close) {
                _ if bytes[i] == b'<' => Token::Process(script),
                _ if bytes[i] == b'>' => Token::Sink(script),
                Some(expr) => Token::Arithmetic(expr.to_string()),
                None => Token::Group(script),
            });
            i = close + 1;
            continue;
        }
        if input[i..].starts_with("<<<") {
            tokens.push(Token::HereString);
            i += 3;
            continue;
        }
        if bytes[i] == b'<' {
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

        // `!(` is a pattern but where a command begins; there one of an arm of `case` has a `)` after it
        if input[i..].starts_with("!(") && begins_command(&tokens) && syntax::list_end(bytes, i).is_none_or(|end| bytes.get(end + 1) != Some(&b')')) {
            tokens.push(Token::Word("!".into()));
            i += 1;
            continue;
        }

        // Read a word, with its quotes and expansions as they are
        let start = i;
        while i < bytes.len() {
            if bytes.get(i + 2) != Some(&b')') {
                if let Some(end) = syntax::list_end(bytes, i) {
                    i = end + 1;
                    continue;
                }
            }
            match bytes[i] {
                b'\\' | b'\'' | b'"' | b'`' | b'$' => match syntax::skip_quoted(bytes, i, false) {
                    Some(next) => i = next,
                    None => return vec![Token::Invalid],
                },
                // `name=(...)`, an array
                b'(' if i > start && bytes[i - 1] == b'=' => match syntax::close_paren(bytes, i) {
                    Some(close) => i = close + 1,
                    None => return vec![Token::Invalid],
                },
                // `name[a key]=`
                b'[' if builtins::identifier(&input[start..i]) => match expand::close_bracket(&input[i..]).map(|end| i + end + 1) {
                    Some(end) if !input[i..end].contains('\n') && (input[end..].starts_with('=') || input[end..].starts_with("+=")) => i = end,
                    _ => i += 1,
                },
                b'(' if bytes.get(i + 1) == Some(&b')') => {
                    i += 2;
                    break;
                }
                b' ' | b'\t' | b'\r' | b'\n' | b';' | b'|' | b'&' | b'>' | b'<' => break,
                _ => i += 1,
            }
        }
        if start == i { return vec![Token::Invalid]; }
        if &input[start..i] == "[[" {
            if let Some(end) = condition_end(bytes, i) {
                tokens.push(Token::Condition(input[i..end].to_string()));
                i = end + 2;
                continue;
            }
        }
        tokens.push(Token::Word(input[start..i].to_string()));
    }
    starts.resize(tokens.len(), begin);
    tokens
}

/// A redirection of a descriptor from 3 on, or of one a variable names, that `bytes` begins with, and its length.
fn descriptor_redirection(bytes: &[u8]) -> Option<(Token, usize)> {
    let name = bytes.strip_prefix(b"{").and_then(|rest| rest.iter().position(|b| *b == b'}').map(|end| String::from_utf8_lossy(&rest[..end]).into_owned()))
        .filter(|name| builtins::identifier(name));
    let number = bytes.first().filter(|b| b.is_ascii_digit()).map(|b| b - b'0');
    let at = name.as_ref().map_or(usize::from(number.is_some()), |name| name.len() + 2);
    let reads = match bytes.get(at)? {
        b'<' => true,
        b'>' => false,
        _ => return None,
    };
    let number = number.unwrap_or(u8::from(!reads));
    let own = name.is_some() || number > 2;
    let fd = name.map_or(Fd::Number(number), Fd::Named);
    if bytes.get(at + 1) == Some(&b'&') {
        return match bytes.get(at + 2)? {
            b'-' => Some((Token::DupFd { fd, from: Dup::Close }, at + 3)),
            b'$' | b'"' => Some((Token::DupFd { fd, from: Dup::Word }, at + 2)),
            // These two have tokens of their own
            b'1' if !own && number == 2 => None,
            b'2' if !own && number == 1 => None,
            from if from.is_ascii_digit() => Some((Token::DupFd { fd, from: Dup::Number(from - b'0') }, at + 3)),
            _ => None,
        };
    }
    if reads && bytes.get(at + 1) == Some(&b'>') { return Some((Token::OpenFd { fd, reads, append: true }, at + 2)); }
    let append = !reads && bytes.get(at + 1) == Some(&b'>');
    if !own || matches!(bytes.get(at + 1), Some(b'<' | b'(')) { return None; }
    Some((Token::OpenFd { fd, reads, append }, at + 1 + usize::from(append)))
}

/// The `]]` that ends the test that begins at `i`.
fn condition_end(bytes: &[u8], mut i: usize) -> Option<usize> {
    while i < bytes.len() {
        match bytes[i] {
            b'\\' | b'\'' | b'"' | b'`' | b'$' => i = syntax::skip_quoted(bytes, i, false)?,
            b']' if bytes[i..].starts_with(b"]]") && bytes[i - 1].is_ascii_whitespace() => return Some(i),
            _ => i += 1,
        }
    }
    None
}

fn skip_newlines(tokens: &[Token], pos: &mut usize) {
    while *pos < tokens.len() && matches!(tokens[*pos], Token::Newline) {
        *pos += 1;
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_commands;
