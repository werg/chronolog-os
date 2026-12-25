//! Programs that run beside the shell: the one of `program ... &`, and those of `xargs -P`. The shell
//! goes on at once, and the programs compute at the same time where the run has workers. What one
//! wrote is passed on when the shell waits for it, so a script's output does not depend on their speed.
use super::{fds, finished, sdk, syntax, Shell, Token};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::io::Write;
use std::rc::Rc;

/// The most that run at a time. Each holds its memory, and a run's is limited.
pub(super) const AT_ONCE: usize = 8;

/// The shell's own commands that start one other command and end as it does.
pub(super) const PASSES_ON: [&str; 3] = ["nice", "nohup", "setsid"];

/// Where a command leaves the program it started.
#[derive(Clone, Default)]
pub(super) struct Slot(Rc<RefCell<Option<Rc<Beside>>>>);

impl Slot {
    pub(super) fn take(&self) -> Option<Rc<Beside>> {
        self.0.borrow_mut().take()
    }
}

/// A program that was started beside the shell.
pub(super) struct Beside {
    /// None once it was waited for.
    running: RefCell<Option<sdk::Running>>,
    status: Cell<i32>,
    name: String,
    /// Its command line.
    pub(super) text: String,
    /// Where its output and its errors go.
    to: [Rc<fds::OpenFile>; 2],
}

impl Beside {
    pub(super) fn runs(&self) -> bool {
        self.running.borrow_mut().as_mut().is_some_and(|running| !running.ended())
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
    /// Start the program at `path` and leave it in `slot`. It has no terminal to ask anything of.
    pub(super) fn go_beside(&self, slot: &Slot, name: &str, path: &str, argv: &[String], mut env: BTreeMap<String, String>, stdin: sdk::Stdin) -> Result<(), String> {
        env.remove("CHRONOLOG_TERMINAL");
        let running = sdk::start_path(path, argv, &env, &self.cwd, stdin)?;
        *slot.0.borrow_mut() = Some(Rc::new(Beside {
            running: RefCell::new(Some(running)),
            status: Cell::new(0),
            name: name.into(),
            text: argv.join(" "),
            to: self.to.clone(),
        }));
        Ok(())
    }

    /// Wait for the program's end: its status, once what it wrote is where it goes.
    pub(super) fn ended(&mut self, beside: &Beside, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let Some(running) = beside.running.take() else { return beside.status.get() };
        self.write_out(stdout, stderr);
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let status = match running.wait() {
            Ok(result) => finished(&beside.name, result, &mut out, &mut err),
            Err(why) => {
                let _ = writeln!(err, "sh: {}: {why}", beside.name);
                126
            }
        };
        let written = self.deliver(&beside.to[0], &out, stdout, stderr).and(self.deliver(&beside.to[1], &err, stdout, stderr));
        let status = self.said(status, written, stderr);
        if self.merged() { stdout.append(stderr); }
        beside.status.set(status);
        status
    }
}
