//! What a shell knows of the run itself: the line a command stands on (`$LINENO`, `caller`), the
//! time (`time`, `$SECONDS`) and random numbers (`$RANDOM`).
use crate::input::Input;
use super::{Shell, Token};
use std::cell::Cell;
use std::hash::{BuildHasher, Hasher};
use std::io::Write;
use std::rc::Rc;
use std::time::{SystemTime, UNIX_EPOCH};

/// The lines of tokens that run, found by where they are in memory: blocks are slices of them.
#[derive(Clone)]
pub(super) struct Code {
    first: usize,
    lines: Rc<[u32]>,
}

impl Code {
    pub(super) fn new(tokens: &[Token], lines: Rc<[u32]>) -> Self {
        Self { first: tokens.as_ptr() as usize, lines }
    }

    fn line(&self, at: usize) -> Option<u32> {
        self.lines.get(at.checked_sub(self.first)? / std::mem::size_of::<Token>()).copied()
    }
}

/// The numbers `$RANDOM` gives, which the shell and its subshells take from one row.
#[derive(Default)]
pub(super) struct Random {
    state: Cell<Option<u32>>,
    last: Cell<u32>,
}

impl Random {
    fn next(&self) -> u32 {
        let mut state = self.state.get().unwrap_or_else(|| std::collections::hash_map::RandomState::new().build_hasher().finish() as u32);
        loop {
            // As bash has it, so that a script which sets it gets the same numbers
            let from = i64::from(if state == 0 { 123_459_876 } else { state });
            let next = 16_807 * (from % 127_773) - 2_836 * (from / 127_773);
            state = (if next < 0 { next + 0x7fff_ffff } else { next }) as u32;
            let number = ((state >> 16) ^ (state & 0xffff)) & 0x7fff;
            if number != self.last.get() {
                self.state.set(Some(state));
                self.last.set(number);
                return number;
            }
        }
    }
}

/// `real 0m1.234s`, or with `-p` in seconds alone.
fn duration(name: &str, seconds: f64, plain: bool) -> String {
    if plain { return format!("{name} {seconds:.2}\n"); }
    let minutes = (seconds / 60.0).floor();
    format!("{name}\t{minutes}m{:.3}s\n", seconds - minutes * 60.0)
}

impl Shell {
    /// The line of the command that runs; 0 before the first.
    pub(super) fn line(&self) -> u32 {
        self.code.iter().rev().find_map(|code| code.line(self.at)).unwrap_or(0)
    }

    /// The lines of `tokens`, a part of what runs.
    pub(super) fn lines_of(&self, tokens: &[Token]) -> Rc<[u32]> {
        let size = std::mem::size_of::<Token>();
        let first = tokens.as_ptr() as usize;
        (0..tokens.len()).map(|i| self.code.iter().rev().find_map(|code| code.line(first + i * size)).unwrap_or(0)).collect()
    }

    /// The seconds worked and slept since the shell began.
    pub(super) fn now(&self) -> f64 {
        self.began.elapsed().as_secs_f64() + self.clock
    }

    /// A variable whose value the shell finds when it is asked for.
    pub(super) fn dynamic(&self, name: &str) -> Option<String> {
        let now = || SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        Some(match name {
            "LINENO" => self.line().max(1).to_string(),
            "BASHPID" => super::jobs::own_ids()[0].to_string(),
            "BASH_COMMAND" => self.trapped.clone(),
            "RANDOM" => self.random.next().to_string(),
            "SECONDS" => ((self.now() + self.seconds_from).floor() as i64).to_string(),
            "EPOCHSECONDS" => now().as_secs().to_string(),
            "EPOCHREALTIME" => format!("{}.{:06}", now().as_secs(), now().subsec_micros()),
            _ => return None,
        })
    }

    /// What a variable that nobody set has in every shell. The system is the one `uname` names.
    pub(super) fn standard(&self, name: &str) -> Option<String> {
        Some(match name {
            "EUID" => self.env.get("UID").map_or("1001", String::as_str).into(),
            "HOSTNAME" => crate::unix::HOSTNAME.into(),
            "HOSTTYPE" => "wasm32".into(),
            "MACHTYPE" => "wasm32-unknown-wasi".into(),
            "OSTYPE" => "linux-gnu".into(),
            "OPTIND" | "SHLVL" => "1".into(),
            "PS4" => "+ ".into(),
            _ => return None,
        })
    }

    /// What `RANDOM=1` and `SECONDS=0` do; false for any other variable.
    pub(super) fn set_dynamic(&mut self, name: &str, value: &str) -> bool {
        let number = || value.trim().parse::<i64>().unwrap_or(0);
        match name {
            "RANDOM" => {
                self.random.state.set(Some(number() as u32));
                self.random.last.set(0);
            }
            "SECONDS" => self.seconds_from = number() as f64 - self.now(),
            "LINENO" | "EPOCHSECONDS" | "EPOCHREALTIME" | "BASHPID" => {}
            _ => return false,
        }
        true
    }

    /// When a command that `time` is about begins.
    pub(super) fn started_at(&self) -> [f64; 2] {
        [self.now(), self.napped()]
    }

    /// What `time` says of it at its end. All its work is the processor's.
    pub(super) fn say_time(&self, [began, napped]: [f64; 2], plain: bool, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let real = self.now() - began;
        let mut text = String::from(if plain { "" } else { "\n" });
        for (name, seconds) in [("real", real), ("user", real - (self.napped() - napped)), ("sys", 0.0)] { text += &duration(name, seconds, plain); }
        let _ = self.deliver(&self.to[1], text.as_bytes(), stdout, stderr);
    }

    /// `caller [n]`: the line and the file a function was called from.
    pub(super) fn caller(&self, args: &[String], stdout: &mut Vec<u8>) -> i32 {
        let up = args.first().and_then(|n| n.parse::<usize>().ok());
        let Some(at) = self.frames.len().checked_sub(1 + up.unwrap_or(0)).filter(|at| up.is_none() || *at > 0) else { return 1 };
        if self.local_scopes.is_empty() && &*self.frames[at].name == "main" { return 1; }
        let from = at.checked_sub(1).map(|at| &self.frames[at]);
        let _ = write!(stdout, "{}", self.frames[at].line);
        if let (Some(_), Some(from)) = (up, from) { let _ = write!(stdout, " {}", from.name); }
        let _ = writeln!(stdout, " {}", from.map_or("NULL", |from| &*from.source));
        0
    }

    /// A command failed that nothing tests: the trap for it runs, in a function only with `set -E`.
    pub(super) fn failed(&mut self, status: i32, command: &[Token], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if !self.errtrace && !self.local_scopes.is_empty() || self.stopped() { return; }
        // Not again while it runs
        let Some(action) = self.error_trap.take() else { return };
        self.trapped = command.iter().map(|token| super::syntax::text_of(token, &mut String::new())).collect::<Vec<_>>().join(" ");
        self.eval(&action, stdin, stdout, stderr);
        self.trapped.clear();
        self.last_status = status;
        self.error_trap.get_or_insert(action);
    }
}
