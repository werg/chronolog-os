//! Programs that run beside the shell: the one of `program ... &`, and those of `xargs -P`. The shell
//! goes on at once, and the programs compute at the same time where the run has workers. What one
//! wrote is passed on when the shell waits for it, so a script's output does not depend on their speed.
use super::{fds, finished, sdk, syntax, Shell, Token};
use crate::coreutils::resolve_path;
use crate::input::Input;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::io::Write;
use std::rc::Rc;

/// The most that run at a time. Each holds its memory, and a run's is limited.
pub(super) const AT_ONCE: usize = 8;
/// The most jobs of a script that run at a time; one more waits until one of them has ended.
pub(super) const JOBS_AT_ONCE: usize = 32;

/// The shell's own commands that start one other command and end as it does.
pub(super) const PASSES_ON: [&str; 3] = ["nice", "nohup", "setsid"];

/// A program that the part of the shell which started it has left running.
pub(super) struct Left {
    beside: Rc<Beside>,
    /// The process waits for it at its end.
    awaited: bool,
}

/// Those of one process, in the order they were left.
pub(super) type LeftBehind = Rc<RefCell<Vec<Left>>>;

/// Where a command leaves the program it started.
#[derive(Clone, Default)]
pub(super) struct Slot {
    left: Rc<RefCell<Option<Rc<Beside>>>>,
    /// The shell waits for it, so what it reads is the shell's own input.
    waited: bool,
    /// It is a job: the shell goes on first, and what it says comes before what the job writes.
    behind: bool,
}

impl Slot {
    pub(super) fn waited() -> Self { Self { waited: true, ..Self::default() } }

    pub(super) fn job() -> Self { Self { behind: true, ..Self::default() } }

    pub(super) fn take(&self) -> Option<Rc<Beside>> {
        self.left.borrow_mut().take()
    }
}

/// A program that was started beside the shell.
pub(super) struct Beside {
    /// None once it was waited for.
    running: RefCell<Option<sdk::Running>>,
    pub(super) pid: i32,
    status: Cell<i32>,
    name: String,
    /// Its command line.
    pub(super) text: String,
    /// The input that it goes on in, where the shell waits for it.
    reads: Option<Rc<Input>>,
    /// Where its output and its errors go.
    to: [Rc<fds::OpenFile>; 2],
    /// Extra descriptor spools/copied inputs held until the child completes.
    extra: RefCell<Option<super::control::ChildExtra>>,
    /// The shell that started it has ended, so nobody says how it ends.
    orphan: Cell<bool>,
}

impl Beside {
    /// The program `running`, of the command `text`.
    pub(super) fn of(running: sdk::Running, text: &str, to: [Rc<fds::OpenFile>; 2]) -> Self {
        Self {
            pid: running.pid(),
            running: RefCell::new(Some(running)),
            status: Cell::new(0),
            name: text.split(' ').next().unwrap_or("sh").into(),
            text: text.into(),
            reads: None,
            to,
            extra: RefCell::new(None),
            orphan: Cell::new(false),
        }
    }

    pub(super) fn runs(&self) -> bool {
        self.running.borrow_mut().as_mut().is_some_and(|running| !running.ended())
    }

    /// Wait for its end, or for a signal that the shell takes: whether it has ended.
    pub(super) fn wait_end(&self) -> bool {
        self.running.borrow_mut().as_mut().is_none_or(|running| running.wait_end(true).unwrap_or(true))
    }

    /// Its program and where its output goes, for another to keep.
    pub(super) fn leave(&self) -> Option<(sdk::Running, [Rc<fds::OpenFile>; 2], Option<super::control::ChildExtra>)> {
        self.running.take().map(|running| (running, self.to.clone(), self.extra.take()))
    }

    pub(super) fn kill(&self, signal: i32) -> bool {
        self.running.borrow().as_ref().is_some_and(|running| running.kill(signal))
    }
}

/// Whether the list `tokens` is one command, after which nothing is left to do. The files of
/// `<(...)` go when the command has returned.
pub(super) fn lone_command(tokens: &[Token]) -> bool {
    matches!(tokens.first(), Some(Token::Word(w)) if !matches!(w.as_str(), "!" | "time"))
        && syntax::compound_len(tokens) == 0
        && !tokens.iter().any(|token| matches!(token, Token::Pipe | Token::AndIf | Token::OrIf | Token::Group(_) | Token::Process(_) | Token::Sink(_)))
}

impl Shell {
    /// Whether the list `tokens` may wait at a FIFO, whose other end is a later command's to open: this shell has made
    /// one, or a word names one. What it does in turn with the shell would then wait for ever.
    pub(super) fn meets_fifo(&self, tokens: &[Token], stdin: &Rc<Input>) -> bool {
        if self.fifos.get() { return true; }
        let mut look = self.child();
        tokens.iter().any(|token| matches!(token, Token::Word(word) if !word.contains(['(', '`']) && {
            let path = resolve_path(&self.cwd, &look.expand_single(word, stdin, &mut Vec::new()));
            std::fs::symlink_metadata(&path).is_ok_and(|meta| crate::access::is_fifo(&meta, &path))
        }))
    }

    /// Whether the background list `tokens` is for a process of its own: it does more than start one program or do one
    /// thing that ends at once.
    pub(super) fn goes_apart(&self, tokens: &[Token]) -> bool {
        if !lone_command(tokens) { return true; }
        let Some(Token::Word(name)) = tokens.first() else { return true };
        self.functions.contains_key(name) || matches!(name.as_str(), "eval" | "." | "source" | "wait" | "timeout" | "yes")
            || super::control::follows(tokens.iter().filter_map(|token| if let Token::Word(word) = token { Some(word.as_str()) } else { None }))
    }

    /// Run the list `tokens` as a process of its own, beside this one. None where there can be none.
    pub(super) fn split(&self, tokens: &[Token], shares: [Option<i32>; 2], stdin: &Rc<Input>) -> Option<Rc<Beside>> {
        let words: Vec<&str> = tokens.iter().filter_map(|token| if let Token::Word(word) = token { Some(word.as_str()) } else { None }).collect();
        let sole = matches!(tokens.first(), Some(Token::Group(_))) && !tokens.iter().any(|token| matches!(token, Token::Pipe | Token::AndIf | Token::OrIf));
        self.as_process(&words, shares, stdin, |child, out, err| {
            child.sole = sole;
            // The shell goes on first
            std::thread::yield_now();
            child.exec_list(tokens, &mut 0, &[], stdin, out, err)
        })
    }

    /// The same for what `run` does, which `words` tell of.
    pub(super) fn as_process(&self, words: &[&str], shares: [Option<i32>; 2], stdin: &Rc<Input>, run: impl FnOnce(&mut Self, &mut Vec<u8>, &mut Vec<u8>) -> i32) -> Option<Rc<Beside>> {
        let ids = self.ids();
        let Some(running) = sdk::fork(shares).ok()? else {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let mut child = self.child();
            child.own_process();
            child.apart = false;
            child.of = Some(ids);
            child.owns(&out, &err);
            let status = run(&mut child, &mut out, &mut err);
            let status = child.finish(status, stdin, &mut out, &mut err);
            child.write_out(&mut out, &mut err);
            std::process::exit(status);
        };
        let name = words.first().copied().unwrap_or("sh").into();
        Some(Rc::new(Beside { name, ..Beside::of(running, &words.join(" "), self.to.clone()) }))
    }

    /// Start the program at `path` and leave it in `slot`. It has no terminal to ask anything of.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn go_beside(&self, slot: &Slot, name: &str, path: &str, argv: &[String], mut env: BTreeMap<String, String>, stdin: &Rc<Input>, out: [&Vec<u8>; 2]) -> Result<(), String> {
        let (mut io, files, extra) = if self.ctl.direct.get() { self.descriptors_of(out) } else { Default::default() };
        io.behind = slot.behind;
        if self.controls() && !slot.waited { io.group = Some(0); }
        if io.out.is_none() { env.remove("CHRONOLOG_TERMINAL"); }
        let running = sdk::start_with(path, argv, &env, &self.cwd, stdin.for_program(), io)?;
        drop(files);
        *slot.left.borrow_mut() = Some(Rc::new(Beside {
            pid: running.pid(),
            running: RefCell::new(Some(running)),
            status: Cell::new(0),
            name: name.into(),
            text: argv.join(" "),
            reads: slot.waited.then(|| Rc::clone(stdin)),
            to: self.to.clone(),
            extra: RefCell::new(Some(extra)),
            orphan: Cell::new(false),
        }));
        Ok(())
    }

    /// Wait for the program's end: its status, once what it wrote is where it goes.
    pub(super) fn ended(&mut self, beside: &Beside, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let Some(running) = beside.running.take() else { return beside.status.get() };
        self.write_out(stdout, stderr);
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let status = match running.wait() {
            Ok(mut result) => {
                // Of a job that was ended this way nothing is said
                if beside.reads.is_none() { result.signal = result.signal.filter(|signal| ![2, 13, 15].contains(signal)); }
                if beside.orphan.get() { result.signal = None; }
                finished(&beside.name, result, beside.reads.as_deref().unwrap_or(&Input::none()), &mut out, &mut err)
            }
            Err(why) => {
                let _ = writeln!(err, "sh: {}: {why}", beside.name);
                126
            }
        };
        let written = self.deliver(&beside.to[0], &out, stdout, stderr).and(self.deliver(&beside.to[1], &err, stdout, stderr));
        let status = self.said(status, written, stderr);
        if let Some(extra) = beside.extra.take() {
            self.finish_child_extra(extra, stdout, stderr);
        } else {
            self.sync_descriptor_positions();
        }
        self.sync_cwd();
        if self.merged() { stdout.append(stderr); }
        beside.status.set(status);
        status
    }

    /// This shell is a copy of the one it was made from, in a process of its own: what was left in that one is
    /// not its to wait for.
    pub(super) fn own_process(&mut self) {
        self.inside = false;
        self.collects = None;
        self.left = Rc::default();
    }

    /// Leave `beside` to the process, as the shell that started it ends.
    pub(super) fn leave_behind(&mut self, beside: Rc<Beside>, awaited: bool) {
        beside.orphan.set(true);
        self.left.borrow_mut().push(Left { beside, awaited });
    }

    pub(super) fn running_left(&self) -> usize {
        self.left.borrow().iter().filter(|left| left.beside.runs()).count()
    }

    /// Wait for those of the programs left behind that `which` picks, and pass on what they wrote.
    fn settle_left(&mut self, which: impl Fn(&Left) -> bool, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        loop {
            let Some(at) = self.left.borrow().iter().position(&which) else { return };
            let left = self.left.borrow_mut().remove(at);
            self.ended(&left.beside, stdout, stderr);
        }
    }

    /// At the process's end.
    pub(super) fn settle_awaited_left(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if self.left.borrow().is_empty() { return; }
        self.settle_left(|left| left.awaited, stdout, stderr);
        // One may have written to a place that is held for later
        self.release(stdout, stderr);
    }

    pub(super) fn settle_ended_left(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        self.settle_left(|left| !left.beside.runs(), stdout, stderr);
    }

    /// Those that write into the buffer that ends with this shell: `$(cmd &)` has what `cmd` writes.
    pub(super) fn settle_collected(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let Some(buffer) = self.collects else { return };
        self.settle_left(|left| left.beside.to.iter().any(|to| to.id == buffer), stdout, stderr);
    }

    /// Those that write into the file of a `>(...)`, which is read now.
    pub(super) fn settle_sinks(&mut self, files: &syntax::ProcessFiles, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        self.settle_left(|left| left.beside.to.iter().any(|to| files.sinks.iter().any(|(path, _)| to.plain_file() == Some(path))), stdout, stderr);
    }
}
